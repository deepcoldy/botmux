import { describe, expect, it, vi } from 'vitest';
import { traexCapacityQueueVisible, traexCapacityQueuePosition, traexModelProgressVisible } from '../src/adapters/cli/traex.js';
import {
  normalizeTraexAutoModelConfig,
  TraexAutoModelController,
  TRAEX_AUTO_MODEL_DEFAULT_QUEUE_TIMEOUT_MS,
  resolveTraexAutoModelSettings,
  validTraexAutoModelRuntime,
  traexAutoModelPolicyKey,
  strongestTraexPreflightReasoningEffort,
  traexContextVariantSupported,
  TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT,
  TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS,
} from '../src/services/traex-auto-model.js';

describe('structured capacity refusal recovery', () => {
  it('tries each configured model once, preserves settings, and stops after the final refusal', () => {
    const models = ['gpt-6.1-sol', 'gpt-5.6-sol', 'gpt-5.6-luna'];
    const config = { enabled: true as const, models, queueTimeoutMs: 30000,
      modelSettings: Object.fromEntries(models.map(model => [model, { reasoningEffort: 'high' as const }])) };
    let controller = new TraexAutoModelController(config);
    controller.beginTurn('turn');
    for (const model of models.slice(1)) {
      const action = controller.observeCapacityFailure('turn', null);
      // No load evidence: the ordered candidate keeps the conservative
      // model_access_restricted scheduling reason; the 3004 class is the marker.
      expect(action).toMatchObject({ kind: 'switch', reason: 'model_access_restricted', capacityFailure: true, toModel: model });
      if (action.kind !== 'switch') throw new Error('missing switch');
      expect(controller.commitSwitch(action)).toBe(true);
      expect(resolveTraexAutoModelSettings(config, model).reasoningEffort).toBe('high');
      controller = new TraexAutoModelController(config, controller.runtimeState('native'));
    }
    expect(controller.observeCapacityFailure('turn', null).kind).toBe('exhausted');
    expect(controller.observeCapacityFailure('turn', null).kind).toBe('exhausted');
    expect(controller.currentModel()).toBe(models[2]);
  });

  it('rejects stale or cancelled capacity recovery', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['a', 'b'], queueTimeoutMs: 30000 });
    controller.beginTurn('turn');
    expect(controller.observeCapacityFailure('other', null).kind).toBe('none');
    controller.requestRecoveryStop('turn');
    expect(controller.observeCapacityFailure('turn', null).kind).toBe('none');
  });

  // Review R2 blocker: the 3004 wrapper must not rewrite the scheduling reason
  // away from shortest_queue/lowest_load. commitSwitch derives the final-wait
  // latch (waitingOnFinalModel) and the reselectPerTurn preferred-reset hold
  // from that reason; rewriting it to a notification-only reason dropped both
  // for the branch where the only remaining candidate is a previously queued
  // model.
  it('preserves the final-wait latch when a 3004 recovery returns to a queued candidate', () => {
    vi.useFakeTimers();
    try {
      const models = ['A', 'B', 'C', 'D'];
      const config = { enabled: true as const, models, queueTimeoutMs: 5000, reselectPerTurn: true };
      const controller = new TraexAutoModelController(config);
      controller.beginTurn('turn');

      // A and B return 3004 in turn; the ordered walk advances to B then C.
      for (const expectedModel of ['B', 'C']) {
        const action = controller.observeCapacityFailure('turn', null);
        expect(action.kind).toBe('switch');
        if (action.kind !== 'switch') throw new Error('expected ordered switch');
        expect(action.toModel).toBe(expectedModel);
        expect(controller.commitSwitch(action)).toBe(true);
      }
      expect(controller.currentModel()).toBe('C');

      // C paints a real queue observation (position 30). After the backup
      // confirmation window the load-check resolution walks to the untried D;
      // C stays in the persisted queued-candidate set across the C -> D switch.
      const queuedAt = Date.now();
      expect(controller.observeCapacityQueue({
        turnId: 'turn', queued: true, nowMs: queuedAt, queuePosition: 30,
      }).kind).toBe('none');
      vi.advanceTimersByTime(5_000);
      const loadCheck = controller.observeCapacityQueue({
        turnId: 'turn', queued: true, nowMs: Date.now(), queuePosition: 30,
      });
      expect(loadCheck.kind).toBe('load_check');
      const toD = controller.resolveModelLoads('turn', null);
      expect(toD.kind).toBe('switch');
      if (toD.kind !== 'switch') throw new Error('expected queued recovery to advance to D');
      expect(toD.toModel).toBe('D');
      expect(controller.commitSwitch(toD)).toBe(true);
      expect(controller.currentModel()).toBe('D');

      // D also returns 3004: the only selectable candidate is the queued C, so
      // the scheduling decision is queued_wait -> C (a final wait).
      const finalAction = controller.observeCapacityFailure('turn', null);
      expect(finalAction.kind).toBe('switch');
      if (finalAction.kind !== 'switch') throw new Error('expected queued-final switch');
      expect(finalAction.toModel).toBe('C');
      expect(finalAction.reason).toBe('queued_wait');
      expect(finalAction.capacityFailure).toBe(true);
      expect(controller.commitSwitch(finalAction)).toBe(true);

      expect(controller.runtimeState('native').waitingOnFinalModel).toBe(true);
      expect(controller.awaitingPreferredModelReset()).toBe(true);

      // The final-wait latch and the hold survive worker/controller restoration.
      const restored = new TraexAutoModelController(
        config, JSON.parse(JSON.stringify(controller.runtimeState('native'))),
      );
      expect(restored.runtimeState('native').waitingOnFinalModel).toBe(true);
      expect(restored.awaitingPreferredModelReset()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('normalizeTraexAutoModelConfig', () => {
  it('keeps an ordered five-model allowlist and supplies the default timeout', () => {
    expect(normalizeTraexAutoModelConfig({
      enabled: true,
      models: ['m-core', 'm-fast', 'm-3', 'm-4', 'm-last'],
    })).toEqual({
      config: {
        enabled: true,
        models: ['m-core', 'm-fast', 'm-3', 'm-4', 'm-last'],
        queueTimeoutMs: TRAEX_AUTO_MODEL_DEFAULT_QUEUE_TIMEOUT_MS,
      },
    });
  });

  it('treats missing or disabled config as feature-off', () => {
    expect(normalizeTraexAutoModelConfig(undefined)).toEqual({});
    expect(normalizeTraexAutoModelConfig({ enabled: false, models: ['m1'] })).toEqual({});
  });

  it('rejects duplicate, virtual-auto, empty and out-of-range pools', () => {
    expect(normalizeTraexAutoModelConfig({
      enabled: true,
      models: ['M1', 'm1'],
    }).error).toContain('duplicate');
    expect(normalizeTraexAutoModelConfig({
      enabled: true,
      models: ['auto'],
    }).error).toContain('virtual auto');
    expect(normalizeTraexAutoModelConfig({
      enabled: true,
      models: [],
    }).error).toContain('at least one');
    expect(normalizeTraexAutoModelConfig({
      enabled: true,
      models: ['m1'],
      queueTimeoutMs: 4_999,
    }).error).toContain('between');
    expect(normalizeTraexAutoModelConfig({ enabled: true, models: ['m1'], reselectPerTurn: 'false' }).error).toContain('boolean');
  });
  it('accepts the full catalog and preserves per-model settings independently', () => {
    const models = Array.from({ length: 50 }, (_, index) => `model-${index}`);
    const settings = { 'model-0': { reasoningEffort: 'xhigh', modelBackendVariant: 'max' }, 'model-49': {} };
    const parsed = normalizeTraexAutoModelConfig({ enabled: true, models, modelSettings: settings });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.models).toHaveLength(50);
    expect(resolveTraexAutoModelSettings(parsed.config!, 'MODEL-0')).toEqual(settings['model-0']);
    expect(resolveTraexAutoModelSettings(parsed.config!, 'model-49', { reasoningEffort: 'high', modelBackendVariant: 'max' })).toEqual({});
    expect(normalizeTraexAutoModelConfig({ enabled: true, models, modelSettings: { outside: {} } }).error).toContain('invalid model entry');
  });
  it('keeps preflight off for legacy configs and strictly normalizes its enabled contract', () => {
    const legacy = normalizeTraexAutoModelConfig({ enabled: true, models: ['m1'] }).config!;
    expect(legacy.preflightLoadCheck).toBeUndefined();
    const enabled = normalizeTraexAutoModelConfig({
      enabled: true, models: ['m1'], preflightLoadCheck: true,
    }).config!;
    expect(enabled).toMatchObject({
      preflightLoadCheck: true,
      overloadThresholdPercent: TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT,
      preflightTimeoutMs: TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS,
      unknownLoadPolicy: 'skip',
      allOverloadedPolicy: 'lowest_load',
    });
    expect(traexAutoModelPolicyKey(legacy)).toBe(traexAutoModelPolicyKey({ ...legacy, preflightLoadCheck: false }));
    expect(traexAutoModelPolicyKey(legacy)).not.toBe(traexAutoModelPolicyKey(enabled));
  });
  it.each([
    [{ preflightLoadCheck: 'yes' }, 'boolean'],
    [{ preflightLoadCheck: true, overloadThresholdPercent: -1 }, 'overloadThresholdPercent'],
    [{ preflightLoadCheck: true, preflightTimeoutMs: 99 }, 'preflightTimeoutMs'],
    [{ preflightLoadCheck: true, unknownLoadPolicy: 'try' }, 'unknownLoadPolicy'],
    [{ preflightLoadCheck: true, allOverloadedPolicy: 'first' }, 'allOverloadedPolicy'],
    [{ preflightLoadCheck: true, trigger: 'quota' }, 'capacity mode'],
  ])('rejects invalid preflight config %j', (extra, fragment) => {
    expect(normalizeTraexAutoModelConfig({ enabled: true, models: ['m1'], ...extra }).error).toContain(fragment);
  });
  it('round-trips a normal settings snapshot outside the pool without changing runtime policy', () => {
    const config = { enabled: true as const, models: ['pool-model'], queueTimeoutMs: 30_000 };
    const previousSettings = { model: 'normal-model', reasoningEffort: 'xhigh', modelBackendVariant: 'standard' };
    const parsed = normalizeTraexAutoModelConfig({ ...config, previousSettings: { ...previousSettings, model: ' normal-model ' } });
    expect(parsed.config?.previousSettings).toEqual(previousSettings);
    expect(traexAutoModelPolicyKey(parsed.config!)).toBe(traexAutoModelPolicyKey(config));
    const controller = new TraexAutoModelController(config);
    expect(validTraexAutoModelRuntime(parsed.config!, controller.runtimeState('native'), 'native')).toBe(true);
    expect(normalizeTraexAutoModelConfig({ ...config, previousSettings: {} }).config?.previousSettings).toEqual({});
    expect(normalizeTraexAutoModelConfig({ ...config, previousSettings: { model: ' ' } }).config?.previousSettings).toEqual({});
  });
  it.each([[null], [[]], ['model'], [{ model: 1 }], [{ model: ' AUTO ' }], [{ model: 'x'.repeat(257) }],
    [{ reasoningEffort: 'typo' }], [{ modelBackendVariant: 'giant' }],
  ])('rejects invalid normal settings snapshots (%j)', previousSettings => {
    expect(normalizeTraexAutoModelConfig({ enabled: true, models: ['m1'], previousSettings }).error).toContain('previousSettings');
  });
});

describe('traexContextVariantSupported shared catalog rule', () => {
  it.each([
    // Catalog probe failed / model unknown: fail open, matching the save path.
    [undefined, 'standard', true],
    [null, 'max', true],
    // No declared variant windows (custom endpoint with only context_window).
    [{ contextVariants: [] }, 'standard', true],
    [{ contextVariants: [] }, 'max', false],
    [{}, 'standard', true],
    [{}, 'max', false],
    // Explicitly declared variants stay strict: only listed ids are allowed.
    [{ contextVariants: [{ id: 'standard' }] }, 'standard', true],
    [{ contextVariants: [{ id: 'standard' }] }, 'max', false],
    [{ contextVariants: [{ id: 'max' }] }, 'standard', false],
    [{ contextVariants: [{ id: 'max' }] }, 'max', true],
    [{ contextVariants: [{ id: 'standard' }, { id: 'max' }] }, 'standard', true],
    [{ contextVariants: [{ id: 'standard' }, { id: 'max' }] }, 'max', true],
  ] as const)('capability=%j variant=%s -> %s', (capability, variant, expected) => {
    expect(traexContextVariantSupported(capability, variant)).toBe(expected);
  });
});

describe('TraexAutoModelController', () => {
  const config = {
    enabled: true as const,
    models: ['core', 'backup-1', 'backup-2'],
    queueTimeoutMs: 10_000,
    switchCooldownMs: 5_000,
    reselectPerTurn: true,
  };
  function withoutLoads(controller: TraexAutoModelController) {
    controller.beginTurn('turn-1');
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: -20_000 });
    const check = controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: -10_000 });
    expect(check.kind).toBe('load_check');
    controller.resolveModelLoads('turn-1', null);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, nowMs: -1 });
  }
  function observeWithoutLoads(controller: TraexAutoModelController, input: {
    turnId: string; queued: boolean; nowMs: number; queuePosition?: number;
  }) {
    const action = controller.observeCapacityQueue(input);
    if (action.kind !== 'load_check') return action;
    controller.resolveModelLoads(input.turnId, null);
    return controller.observeCapacityQueue(input);
  }
  function checkLoads(controller: TraexAutoModelController, nowMs: number, loads: ReadonlyMap<string, number> | null) {
    const turnId = controller.currentTurnId()!;
    controller.observeCapacityQueue({ turnId, queued: true, nowMs });
    expect(controller.observeCapacityQueue({ turnId, queued: true, nowMs: nowMs + 10_000 }).kind).toBe('load_check');
    return controller.resolveModelLoads(turnId, loads);
  }

  describe('independent-turn load preflight', () => {
    const preflight = { ...config, preflightLoadCheck: true as const,
      overloadThresholdPercent: 100, preflightTimeoutMs: 8_000,
      unknownLoadPolicy: 'skip' as const, allOverloadedPolicy: 'lowest_load' as const };

    it('keeps 100%, switches at 101%, and preserves pool order over a lighter later model', () => {
      const atBoundary = new TraexAutoModelController(preflight);
      expect(atBoundary.preflightDecision('turn', new Map([
        ['core', 100], ['backup-1', 1], ['backup-2', 0],
      ]))).toMatchObject({ kind: 'keep', reason: 'within_threshold', model: 'core', loadPercent: 100 });

      const overloaded = new TraexAutoModelController(preflight);
      const decision = overloaded.preflightDecision('turn', new Map([
        ['core', 101], ['backup-1', 100], ['backup-2', 20],
      ]));
      expect(decision).toMatchObject({ kind: 'switch', reason: 'preflight_available',
        fromModel: 'core', toModel: 'backup-1', toIndex: 1, loadPercent: 100 });
      expect(overloaded.currentModel()).toBe('core');
      if (decision.kind === 'switch') expect(overloaded.commitSwitch(decision)).toBe(true);
      expect(overloaded.currentModel()).toBe('backup-1');
    });

    it('skips unknown candidates, fails open for an unknown checked model, and honors a custom threshold', () => {
      const controller = new TraexAutoModelController({ ...preflight, overloadThresholdPercent: 120 });
      expect(controller.preflightDecision('turn', new Map([
        ['core', 121], ['backup-2', 120],
      ]))).toMatchObject({ kind: 'switch', toModel: 'backup-2', loadPercent: 120 });
      expect(new TraexAutoModelController(preflight).preflightDecision('turn', new Map([
        ['backup-1', 10],
      ]))).toMatchObject({ kind: 'keep', reason: 'load_unavailable', model: 'core' });
    });

    it('chooses the lowest known overload with stable pool-order ties and holds when already there', () => {
      const controller = new TraexAutoModelController(preflight);
      expect(controller.preflightDecision('turn', new Map([
        ['core', 180], ['backup-1', 120], ['backup-2', 120],
      ]))).toMatchObject({ kind: 'switch', reason: 'preflight_lowest_load',
        toModel: 'backup-1', toIndex: 1, loadPercent: 120 });
      controller.observeRunningModel('backup-1');
      expect(controller.preflightDecision('turn', new Map([
        ['core', 180], ['backup-1', 120], ['backup-2', 120],
      ]))).toMatchObject({ kind: 'hold', reason: 'lowest_load', model: 'backup-1', loadPercent: 120 });

      controller.observeRunningModel('backup-2');
      expect(controller.preflightDecision('turn', new Map([
        ['core', 130], ['backup-1', 120], ['backup-2', 120],
      ]))).toMatchObject({ kind: 'switch', reason: 'preflight_lowest_load',
        toModel: 'backup-1', toIndex: 1, loadPercent: 120 });
    });

    it('uses the preferred first model only for independent-turn reselection', () => {
      const controller = new TraexAutoModelController(preflight);
      controller.observeRunningModel('backup-1');
      expect(controller.preflightDecision('turn', new Map([
        ['core', 100], ['backup-1', 20], ['backup-2', 0],
      ]), { preferFirstModel: true })).toMatchObject({ kind: 'switch',
        checkedModel: 'core', fromModel: 'backup-1', toModel: 'core' });
    });
  });

  it('switches downward only after the configured queue duration', () => {
    const controller = new TraexAutoModelController(config);
    withoutLoads(controller);
    expect(controller.observeCapacityQueue({
      turnId: 'turn-1', queued: true, nowMs: 1_000,
    })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({
      turnId: 'turn-1', queued: true, nowMs: 10_999,
    })).toEqual({ kind: 'none' });
    expect(observeWithoutLoads(controller, {
      turnId: 'turn-1', queued: true, nowMs: 11_000,
    })).toEqual({
      kind: 'switch',
      reason: 'capacity_timeout',
      turnId: 'turn-1',
      fromModel: 'core',
      toModel: 'backup-1',
      toIndex: 1,
    });
  });

  it('stops on the final allowlisted model and reports exhaustion only once', () => {
    const controller = new TraexAutoModelController({
      ...config,
      models: ['core', 'last'],
      queueTimeoutMs: 5_000,
    });
    withoutLoads(controller);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0 });
    const firstSwitch = controller.observeCapacityQueue({
      turnId: 'turn-1', queued: true, nowMs: 5_000,
    });
    expect(firstSwitch.kind).toBe('switch');
    if (firstSwitch.kind === 'switch') controller.commitSwitch(firstSwitch, 5_000);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 6_000 });
    expect(observeWithoutLoads(controller, {
      turnId: 'turn-1', queued: true, nowMs: 11_000,
    })).toEqual({
      kind: 'exhausted',
      turnId: 'turn-1',
      model: 'last',
      modelCount: 2,
    });
    expect(controller.observeCapacityQueue({
      turnId: 'turn-1', queued: true, nowMs: 30_000,
    })).toEqual({ kind: 'none' });
    expect(controller.currentModel()).toBe('last');
  });

  it('returns to the core model when a new turn starts after fallback', () => {
    const controller = new TraexAutoModelController({
      ...config,
      queueTimeoutMs: 5_000,
    });
    withoutLoads(controller);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0 });
    const action = controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 5_000 });
    if (action.kind === 'switch') controller.commitSwitch(action);
    expect(controller.currentModel()).toBe('backup-1');
    const reset = controller.beginTurn('turn-2');
    expect(reset).toEqual({
      kind: 'switch',
      reason: 'new_turn',
      turnId: 'turn-2',
      fromModel: 'backup-1',
      toModel: 'core',
      toIndex: 0,
    });
    expect(controller.currentModel()).toBe('backup-1');
    if (reset.kind === 'switch') controller.commitSwitch(reset);
    expect(controller.currentModel()).toBe('core');
  });

  it('does not change the model for a refused proposal or stale turn', () => {
    const controller = new TraexAutoModelController(config);
    withoutLoads(controller);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0 });
    const action = controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 10_000 });
    expect(action.kind).toBe('switch');
    expect(controller.currentModel()).toBe('core');
    controller.endTurn('turn-1');
    if (action.kind === 'switch') expect(controller.commitSwitch(action)).toBe(false);
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 90_000 })).toEqual({ kind: 'none' });
  });

  it('requires a sustained queue and ignores evidence belonging to a different turn', () => {
    const controller = new TraexAutoModelController(config);
    withoutLoads(controller);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, nowMs: 9_000 });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 10_000 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'other', queued: true, nowMs: 50_000 })).toEqual({ kind: 'none' });
  });

  it('tries every candidate in order even when all loads exceed 100%, then stays on the last model without cycling', () => {
    const controller = new TraexAutoModelController({
      enabled: true,
      models: ['6.1-sol', '5.6-sol', '5.6-luna'],
      queueTimeoutMs: 10_000,
      switchCooldownMs: 5_000,
      reselectPerTurn: true,
    });
    const highLoads = new Map([
      ['6.1-sol', 114], ['5.6-sol', 140], ['5.6-luna', 180], ['outside', 0],
    ]);
    controller.beginTurn('turn-1');
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0, queuePosition: 1629 });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 10_000, queuePosition: 1629 }).kind).toBe('load_check');
    const firstSwitch = controller.resolveModelLoads('turn-1', highLoads);
    expect(firstSwitch).toMatchObject({
      kind: 'switch', reason: 'capacity_timeout', fromModel: '6.1-sol', toModel: '5.6-sol', toIndex: 1, loadPercent: 140,
    });
    if (firstSwitch.kind === 'switch') expect(controller.commitSwitch(firstSwitch, 10_000)).toBe(true);

    // Backup confirms queueing after 1s and moves to the final model even at 180% load.
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 11_000, queuePosition: 500 });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 12_000, queuePosition: 500 }).kind).toBe('load_check');
    const secondSwitch = controller.resolveModelLoads('turn-1', highLoads);
    expect(secondSwitch).toMatchObject({
      kind: 'switch', reason: 'queued_backup', fromModel: '5.6-sol', toModel: '5.6-luna', toIndex: 2, loadPercent: 180,
    });
    if (secondSwitch.kind === 'switch') expect(controller.commitSwitch(secondSwitch, 12_000)).toBe(true);

    // Final model also queues: hold on 5.6-luna without backtracking to lower-load 6.1-sol or cycling.
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 13_000, queuePosition: 9999 });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 14_000, queuePosition: 9999 }).kind).toBe('load_check');
    expect(controller.resolveModelLoads('turn-1', highLoads)).toMatchObject({
      kind: 'exhausted', model: '5.6-luna', modelCount: 3, loadPercent: 180,
    });
    expect(controller.currentModel()).toBe('5.6-luna');
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 100_000 })).toEqual({ kind: 'none' });
    expect(controller.beginTurn('turn-2')).toMatchObject({ kind: 'switch', toModel: '6.1-sol' });
  });

  it.each([100, 50, 150])('always picks the next ordered model regardless of a later model load (%s%%)', thirdLoad => {
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');
    const action = checkLoads(controller, 0, new Map([
      ['core', 300], ['backup-1', 120], ['backup-2', thirdLoad], ['outside', 0],
    ]));
    expect(action).toMatchObject({ kind: 'switch', reason: 'capacity_timeout',
      toModel: 'backup-1', loadPercent: 120 });
  });

  it('does not skip a high-load second model even when the third reports <=100% load', () => {
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');
    expect(checkLoads(controller, 0, new Map([
      ['core', 300], ['backup-1', 101], ['backup-2', 100],
    ]))).toMatchObject({ kind: 'switch', reason: 'capacity_timeout', toModel: 'backup-1', loadPercent: 101 });
  });

  it('continues to a later backup if the earlier backup actually queues, then holds on the last model', () => {
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');
    const loads = new Map([['core', 300], ['backup-1', 100], ['backup-2', 100]]);
    const second = checkLoads(controller, 0, loads);
    if (second.kind === 'switch') expect(controller.commitSwitch(second, 10_000)).toBe(true);
    expect(controller.currentModel()).toBe('backup-1');
    const third = checkLoads(controller, 11_000, loads);
    expect(third).toMatchObject({ kind: 'switch', reason: 'queued_backup', toModel: 'backup-2', loadPercent: 100 });
    if (third.kind === 'switch') controller.commitSwitch(third, 21_000);
    // End-of-pool: stay on backup-2 without backtracking to backup-1 or cycling.
    const hold = checkLoads(controller, 22_000, loads);
    expect(hold).toMatchObject({ kind: 'exhausted', model: 'backup-2', modelCount: 3, loadPercent: 100 });
    expect(controller.currentModel()).toBe('backup-2');
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 100_000 })).toEqual({ kind: 'none' });
    controller.endTurn('turn-1');
    const reset = controller.beginTurn('turn-2');
    expect(reset).toMatchObject({ kind: 'switch', reason: 'new_turn', toModel: 'core' });
    if (reset.kind === 'switch') controller.commitSwitch(reset, 110_000);
    expect(checkLoads(controller, 120_000, loads)).toMatchObject({ kind: 'switch', toModel: 'backup-1' });
  });

  it('tries an earlier unknown load before a later available model without inventing zero load', () => {
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');
    expect(checkLoads(controller, 0, new Map([
      ['core', 300], ['backup-2', 20],
    ]))).toEqual({ kind: 'switch', reason: 'capacity_timeout', turnId: 'turn-1',
      fromModel: 'core', toModel: 'backup-1', toIndex: 1 });
  });

  it('ignores a load response after queueing ends or a different turn starts', () => {
    const controller = new TraexAutoModelController(config);
    controller.beginTurn('turn-1');
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 10_000 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, nowMs: 11_000 });
    const loads = new Map([['core', 300], ['backup-1', 100], ['backup-2', 10]]);
    expect(controller.resolveModelLoads('turn-1', loads)).toEqual({ kind: 'none' });
    controller.beginTurn('turn-2');
    expect(controller.resolveModelLoads('turn-1', loads)).toEqual({ kind: 'none' });
    expect(checkLoads(controller, 12_000, loads)).toMatchObject({ kind: 'switch', toModel: 'backup-1' });
  });

  it('skips the cooldown within a fallback search and holds the last model without backtracking by queue rank', () => {
    const controller = new TraexAutoModelController({ ...config, models: ['core', 'backup-1'], switchCooldownMs: 60_000 });
    withoutLoads(controller);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0, queuePosition: 1590 });
    const action = controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 10_000, queuePosition: 1590 });
    if (action.kind === 'switch') controller.commitSwitch(action, 10_000);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 11_000, queuePosition: 2000 });
    expect(observeWithoutLoads(controller, { turnId: 'turn-1', queued: true, nowMs: 12_000, queuePosition: 2000 }))
      .toEqual({ kind: 'exhausted', turnId: 'turn-1', model: 'backup-1', modelCount: 2 });
    expect(controller.currentModel()).toBe('backup-1');
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 120_000, queuePosition: 2000 }))
      .toEqual({ kind: 'none' });
  });

  it('keeps the final model wait across turns by default, and restores only matching sessions/policies', () => {
    const policy = { ...config, reselectPerTurn: false };
    const controller = new TraexAutoModelController(policy);
    controller.beginTurn('turn-1');
    const loads = new Map([['core', 200], ['backup-1', 120], ['backup-2', 140]]);
    const first = checkLoads(controller, 0, loads);
    if (first.kind === 'switch') controller.commitSwitch(first, 10_000);
    const second = checkLoads(controller, 11_000, loads);
    if (second.kind === 'switch') controller.commitSwitch(second, 21_000);
    expect(checkLoads(controller, 22_000, loads)).toMatchObject({ kind: 'exhausted', model: 'backup-2' });
    expect(controller.currentModel()).toBe('backup-2');
    controller.endTurn('turn-1');
    expect(controller.beginTurn('turn-2')).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 100_000 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 200_000 })).toEqual({ kind: 'none' });
    const state = controller.runtimeState('native');
    expect(state.waitingOnFinalModel).toBe(true);
    expect(validTraexAutoModelRuntime(policy, state, 'native')).toBe(true);
    expect(validTraexAutoModelRuntime(policy, state, 'other')).toBe(false);
    expect(validTraexAutoModelRuntime({ ...policy, models: [...policy.models].reverse() }, state, 'native')).toBe(false);
    const restored = new TraexAutoModelController(policy, state);
    expect(restored.currentModel()).toBe('backup-2');
    expect(restored.runtimeState('native').waitingOnFinalModel).toBe(true);
    restored.beginTurn('after-restart');
    expect(restored.observeCapacityQueue({ turnId: 'after-restart', queued: true, nowMs: 999_000 })).toEqual({ kind: 'none' });
    expect(new TraexAutoModelController(policy).currentModel()).toBe('core');
  });

  it('clears legacy premature waitingOnFinalModel states on upgrade so untouched backups are still tried', () => {
    const policy = {
      enabled: true as const,
      models: ['6.1-sol', '5.6-sol', '5.6-luna'],
      queueTimeoutMs: 10_000,
      reselectPerTurn: false,
    };
    const policyKey = traexAutoModelPolicyKey(policy);
    // Legacy lowest_load_hold persisted waitingOnFinalModel=true on model[0].
    const legacyFirst = new TraexAutoModelController(policy, {
      model: '6.1-sol', waitingOnFinalModel: true, policyKey, nativeSessionId: 'native',
    });
    expect(legacyFirst.currentModel()).toBe('6.1-sol');
    expect(legacyFirst.runtimeState('native').waitingOnFinalModel).toBe(false);
    legacyFirst.beginTurn('after-upgrade');
    const loads = new Map([['6.1-sol', 114], ['5.6-sol', 140], ['5.6-luna', 180]]);
    expect(checkLoads(legacyFirst, 0, loads)).toMatchObject({
      kind: 'switch', reason: 'capacity_timeout', fromModel: '6.1-sol', toModel: '5.6-sol', loadPercent: 140,
    });

    // Legacy lowest_load persisted waitingOnFinalModel=true on middle model[1].
    const legacyMiddle = new TraexAutoModelController(policy, {
      model: '5.6-sol', waitingOnFinalModel: true, policyKey, nativeSessionId: 'native',
    });
    expect(legacyMiddle.currentModel()).toBe('5.6-sol');
    expect(legacyMiddle.runtimeState('native').waitingOnFinalModel).toBe(false);
    legacyMiddle.beginTurn('after-upgrade-2');
    expect(checkLoads(legacyMiddle, 0, loads)).toMatchObject({
      kind: 'switch', reason: 'capacity_timeout', fromModel: '5.6-sol', toModel: '5.6-luna', loadPercent: 180,
    });

    // When the trailing candidate was pruned from the catalog, model[1] IS the final model.
    const prunedLast = new TraexAutoModelController(policy, {
      model: '5.6-sol', waitingOnFinalModel: true, policyKey, nativeSessionId: 'native',
      catalogRemovedModels: ['5.6-luna'],
    });
    expect(prunedLast.runtimeState('native').waitingOnFinalModel).toBe(true);
    prunedLast.beginTurn('after-upgrade-3');
    expect(prunedLast.observeCapacityQueue({ turnId: 'after-upgrade-3', queued: true, nowMs: 60_000 })).toEqual({ kind: 'none' });
  });

  it('stops switching once a backup starts normal processing, and obeys user stop intervention', () => {
    const policy = {
      enabled: true as const,
      models: ['6.1-sol', '5.6-sol', '5.6-luna'],
      queueTimeoutMs: 10_000,
      switchCooldownMs: 60_000,
      reselectPerTurn: false,
    };
    const controller = new TraexAutoModelController(policy);
    controller.beginTurn('turn-1');
    const first = checkLoads(controller, 0, new Map([['6.1-sol', 114], ['5.6-sol', 140], ['5.6-luna', 180]]));
    expect(first).toMatchObject({ kind: 'switch', toModel: '5.6-sol' });
    if (first.kind === 'switch') expect(controller.commitSwitch(first, 10_000)).toBe(true);

    // Backup starts progressing normally: stops further switching.
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 11_000 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 13_000 })).toEqual({ kind: 'none' });
    expect(controller.currentModel()).toBe('5.6-sol');
    expect(controller.runtimeState('native').waitingOnFinalModel).toBe(false);

    // User stops recovery: subsequent queueing must never trigger load_check or switch.
    expect(controller.requestRecoveryStop('turn-1')).toBe(true);
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 100_000 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 200_000 })).toEqual({ kind: 'none' });
    expect(controller.currentModel()).toBe('5.6-sol');
  });

  it('keeps a working backup across inputs, but a new sustained queue starts another search', () => {
    const controller = new TraexAutoModelController({ ...config, reselectPerTurn: false, switchCooldownMs: 60_000 });
    controller.beginTurn('turn-1');
    const loads = new Map([['core', 200], ['backup-1', 100], ['backup-2', 50]]);
    const action = checkLoads(controller, 0, loads);
    if (action.kind === 'switch') controller.commitSwitch(action, 10_000);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 11_000 });
    controller.endTurn('turn-1');
    expect(controller.beginTurn('turn-2')).toEqual({ kind: 'none' });
    controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 60_000 });
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 60_999 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-2', queued: true, nowMs: 70_000 }).kind).toBe('load_check');
    expect(controller.resolveModelLoads('turn-2', loads)).toMatchObject({ kind: 'switch', toModel: 'backup-2' });
  });

  it('uses a one-second backup queue confirmation even with a 30s timeout and 60s cooldown', () => {
    const controller = new TraexAutoModelController({ ...config, queueTimeoutMs: 30_000, switchCooldownMs: 60_000 });
    controller.beginTurn('turn-1');
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 30_000 });
    const loads = new Map([['core', 200], ['backup-1', 100], ['backup-2', 50]]);
    const action = controller.resolveModelLoads('turn-1', loads);
    if (action.kind === 'switch') controller.commitSwitch(action, 30_000);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 31_000 });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 31_999 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 32_000 }).kind).toBe('load_check');
    expect(controller.resolveModelLoads('turn-1', loads)).toMatchObject({ kind: 'switch', toModel: 'backup-2' });
  });

  it('returns to the normal timeout when a backup actually worked before queueing again in the same turn', () => {
    const controller = new TraexAutoModelController({ ...config, queueTimeoutMs: 30_000, switchCooldownMs: 60_000 });
    controller.beginTurn('turn-1');
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 0 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 30_000 });
    const loads = new Map([['core', 200], ['backup-1', 100], ['backup-2', 50]]);
    const action = controller.resolveModelLoads('turn-1', loads);
    if (action.kind === 'switch') controller.commitSwitch(action, 30_000);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 40_000 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, progressing: true, nowMs: 42_000 });
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 90_000 });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 91_000 })).toEqual({ kind: 'none' });
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: 120_000 }).kind).toBe('load_check');
  });
});

describe('traexCapacityQueueVisible', () => {
  it('detects actual working footer frames without treating queue or quoted text as progress', () => {
    expect(traexModelProgressVisible('◆ Working… (12s • esc to interrupt)')).toBe(true);
    expect(traexModelProgressVisible('⠋ Deep in thought…')).toBe(true);
    expect(traexModelProgressVisible('A user wrote ◆ Working… (12s • esc to interrupt)')).toBe(false);
    expect(traexModelProgressVisible('◆ Queued for capacity (12s • esc to interrupt)')).toBe(false);
  });
  it('matches the observed capacity queue forms', () => {
    expect(traexCapacityQueueVisible(
      "◆ Queued for capacity (51s • esc to interrupt)\n"
      + "  └ Too many requests right now. You're in the queue at position 1590.",
    )).toBe(true);
    expect(traexCapacityQueuePosition("◆ Queued for capacity (51s • esc to interrupt)\n  └ Too many requests right now. You're in the queue at position 1590.")).toBe(1590);
    expect(traexCapacityQueuePosition("◆ Queued for capacity (51s • esc to interrupt)")).toBeUndefined();
    expect(traexCapacityQueueVisible(
      "\nToo many requests right now. You're in the queue.\n",
    )).toBe(true);
    expect(traexCapacityQueueVisible(
      "Queued · lower priority (8m 29s · ⏎ 720K tokens · esc to interrupt)\n"
      + "  └ Too many current requests. Your queue position is 321.",
    )).toBe(true);
    expect(traexCapacityQueuePosition(
      "Queued · lower priority (8m 29s · ⏎ 720K tokens · esc to interrupt)\n"
      + "  └ Too many current requests. Your queue position is 321.",
    )).toBe(321);
  });

  it('does not treat ordinary work or next-turn parking as capacity pressure', () => {
    expect(traexCapacityQueueVisible('\nQueued for next turn\n')).toBe(false);
    expect(traexCapacityQueueVisible('\n◆ Working… (12s • esc to interrupt)\n')).toBe(false);
    expect(traexCapacityQueueVisible('The UI may say Queued for capacity sometimes.')).toBe(false);
    expect(traexCapacityQueueVisible('A user wrote: You\'re in the queue at position 12.')).toBe(false);
    expect(traexCapacityQueueVisible('A user wrote: Too many current requests. Your queue position is 12.')).toBe(false);
    expect(traexCapacityQueueVisible('\nQueued for next turn (12s · esc to interrupt)\n')).toBe(false);
    expect(traexCapacityQueueVisible('\nQueued · lower priority\n')).toBe(false);
    expect(traexCapacityQueueVisible('Queued for capacity')).toBe(false);
    expect(traexCapacityQueueVisible('◆ Queued for capacity (51s • esc to interrupt)\n' + '\n'.repeat(13) + '❯ Ready')).toBe(false);
  });
});


describe('controller switch source consistency', () => {
  it.each(['queue', 'progress', 'terminal'] as const)('ends capacity-transition admission only on model %s evidence', evidence => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('turn');
    expect(controller.awaitingModelActivity()).toBe(false);
    controller.commitSwitch({ kind: 'switch', reason: 'capacity_timeout', turnId: 'turn',
      fromModel: 'core', toModel: 'backup', toIndex: 1 });
    expect(controller.awaitingModelActivity()).toBe(true);
    controller.observeCapacityQueue({ turnId: 'turn', queued: false, nowMs: 1 });
    controller.observeCapacityQueue({ turnId: 'stale', queued: true, nowMs: 2 });
    expect(controller.awaitingModelActivity()).toBe(true);
    if (evidence === 'terminal') controller.endTurn('turn');
    else controller.observeCapacityQueue({ turnId: 'turn', queued: evidence === 'queue', progressing: evidence === 'progress', nowMs: 3 });
    expect(controller.awaitingModelActivity()).toBe(false);
  });

  it('can admit an already-dequeued turn on the running model without repeating a preferred-model reset', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'],
      queueTimeoutMs: 5_000, reselectPerTurn: true });
    controller.observeRunningModel('backup');
    expect(controller.beginTurn('next').kind).toBe('switch');
    expect(controller.beginTurn('next', { retainCurrentModel: true })).toEqual({ kind: 'none' });
    expect(controller.currentModel()).toBe('backup');
    expect(controller.currentTurnId()).toBe('next');
    expect(controller.beginTurn('next')).toEqual({ kind: 'none' });
    // Only the write-edge fallback skips reselection; a later independent turn
    // must still obey the configured preferred-model policy.
    expect(controller.beginTurn('later')).toMatchObject({ kind: 'switch', toModel: 'core' });
  });

  it.each([
    { name: 'retained backup model', reselectPerTurn: true, retainCurrentModel: true, moveToBackup: true },
    { name: 'capacity without per-turn reselection', reselectPerTurn: false, retainCurrentModel: false, moveToBackup: false },
    { name: 'preferred model with per-turn reselection', reselectPerTurn: true, retainCurrentModel: false, moveToBackup: false },
  ])('clears a predecessor activity latch for a $name turn', ({ reselectPerTurn, retainCurrentModel, moveToBackup }) => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'],
      queueTimeoutMs: 5_000, reselectPerTurn });
    controller.beginTurn('previous');
    if (moveToBackup) controller.observeRunningModel('backup');
    controller.markInputSubmitted('previous');
    expect(controller.awaitingModelActivity()).toBe(true);
    expect(controller.beginTurn('next', { retainCurrentModel })).toEqual({ kind: 'none' });
    expect(controller.awaitingModelActivity()).toBe(false);
  });

  it('clears a predecessor activity latch when quota selection retains the current model', () => {
    const controller = new TraexAutoModelController({ enabled: true, trigger: 'quota',
      models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('previous');
    controller.markInputSubmitted('previous');
    expect(controller.beginTurn('next', { retainCurrentModel: true })).toEqual({ kind: 'none' });
    expect(controller.awaitingModelActivity()).toBe(false);
  });

  it('keeps the activity latch when a planned switch remains on the same turn', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('turn');
    expect(controller.commitSwitch({ kind: 'switch', reason: 'capacity_timeout', turnId: 'turn',
      fromModel: 'core', toModel: 'backup', toIndex: 1 })).toBe(true);
    expect(controller.beginTurn('turn', { retainCurrentModel: true })).toEqual({ kind: 'none' });
    expect(controller.awaitingModelActivity()).toBe(true);
  });

  it('beginRetainedTurn registers and clears the latch even when the current model left the catalog', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('previous');
    controller.markInputSubmitted('previous');
    // Catalog no longer offers core; ordinary beginTurn would bail on a switch.
    controller.observeModelCatalog(new Set(['backup']));
    expect(controller.catalogAdmissionDecision('next')?.kind).toBe('switch');

    controller.beginRetainedTurn('next');
    expect(controller.currentTurnId()).toBe('next');
    expect(controller.currentModelIndex()).toBe(0);
    expect(controller.currentModel()).toBe('core');
    expect(controller.awaitingModelActivity()).toBe(false);
  });

  it('beginRetainedTurn is a no-op for the same turn so a live latch is preserved', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('turn');
    controller.markInputSubmitted('turn');
    controller.beginRetainedTurn('turn');
    expect(controller.currentTurnId()).toBe('turn');
    expect(controller.awaitingModelActivity()).toBe(true);
  });

  it('clearStaleActivityLatch releases the predecessor latch without adopting the new turn', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('previous');
    controller.markInputSubmitted('previous');
    expect(controller.awaitingModelActivity()).toBe(true);
    controller.clearStaleActivityLatch();
    expect(controller.awaitingModelActivity()).toBe(false);
    // Identity stays on the predecessor so a re-flush still runs busy gates.
    expect(controller.currentTurnId()).toBe('previous');
  });

  it('rejects a proposal after the observed model changes without advancing the controller', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup', 'last'], queueTimeoutMs: 5_000 });
    controller.beginTurn('turn');
    controller.observeRunningModel('backup');
    expect(controller.commitSwitch({ kind: 'switch', reason: 'capacity_timeout', turnId: 'turn',
      fromModel: 'core', toModel: 'last', toIndex: 2 }, 10_000)).toBe(false);
    expect(controller.currentModel()).toBe('backup');
    expect(controller.commitSwitch({ kind: 'switch', reason: 'capacity_timeout', turnId: 'turn',
      fromModel: 'backup', toModel: 'last', toIndex: 2 }, 10_000)).toBe(true);
    expect(controller.currentModel()).toBe('last');
  });
});


describe('hand-written Auto settings and recovery defaults', () => {
  it.each(['seed-code', 'gpt-6-astra', 'future-live-model'])('leaves capability decisions to the live catalog for %s', model => {
    const pool = { enabled: true, models: [model, 'gpt-5.6-sol'],
      modelSettings: { [model]: { reasoningEffort: 'ultra', modelBackendVariant: 'max' },
        'gpt-5.6-sol': { reasoningEffort: 'xhigh' } } };
    expect(normalizeTraexAutoModelConfig(pool).config).toMatchObject(pool);
    expect(normalizeTraexAutoModelConfig({ enabled: true, models: [model], modelSettings: { [model]: {} } }).error)
      .toBeUndefined();
  });
  it('persists an independent copy of shared settings through native recovery', () => {
    const config = { enabled: true as const, models: ['core', 'backup'], queueTimeoutMs: 5_000 };
    const shared = { reasoningEffort: 'low' as const, modelBackendVariant: 'standard' as const };
    const controller = new TraexAutoModelController(config, undefined, shared);
    controller.observeRunningModel('backup');
    const state = controller.runtimeState('native');
    shared.reasoningEffort = 'high' as any;
    const restored = new TraexAutoModelController(config, state, { reasoningEffort: 'high', modelBackendVariant: 'max' });
    expect(resolveTraexAutoModelSettings(restored.config, 'backup', restored.sharedSettings)).toEqual({ reasoningEffort: 'low', modelBackendVariant: 'standard' });
    expect(restored.currentModel()).toBe('backup');
  });
});


describe('current footer capacity evidence', () => {
  it.each([16, 80])('finds live capacity above a native pending panel with %i lines', count => {
    const queue = "◇ Queued for capacity (3h 34m 43s • esc to interrupt)\n  └ Too many requests right now. You're in the queue at position 41.";
    const panel = ['Send after tool call · esc to interrupt and send · ↑ to edit',
      ...Array.from({ length: count }, (_, index) => `› pending ${index}`), '────────',
      '❯ Summarize recent commits', 'GPT-6-Astra (MAX) xhigh · ~ · Context —',
      'Full Access · ? for shortcuts'].join('\n');
    expect(traexCapacityQueueVisible(`${queue}\n${panel}`)).toBe(true);
    expect(traexCapacityQueuePosition(`${queue}\n${panel}`)).toBe(41);
    expect(traexModelProgressVisible(`${queue}\n${panel}`)).toBe(false);
    expect(traexCapacityQueueVisible(`${queue}\n◆ Working… (2s • esc to interrupt)\n${panel}`)).toBe(false);
    expect(traexCapacityQueueVisible(`${queue}\n${panel.replace('Send after', '  Send after')}`)).toBe(false);
    expect(traexCapacityQueueVisible(`${queue}\n${panel.replace('GPT-6-Astra (MAX) xhigh · ~ · Context —', 'unrecognized footer')}`)).toBe(false);
  });

  it('holds after a fresh submission until matching activity or terminal evidence', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('first');
    expect(controller.awaitingModelActivity()).toBe(false);
    controller.markInputSubmitted('first');
    controller.observeCapacityQueue({ turnId: 'first', queued: false, nowMs: 0 });
    expect(controller.awaitingModelActivity()).toBe(true);
    controller.observeCapacityQueue({ turnId: 'stale', queued: false, progressing: true, nowMs: 1 });
    expect(controller.awaitingModelActivity()).toBe(true);
    controller.observeCapacityQueue({ turnId: 'first', queued: false, progressing: true, nowMs: 2 });
    expect(controller.awaitingModelActivity()).toBe(false);
    controller.markInputSubmitted('stale');
    expect(controller.awaitingModelActivity()).toBe(false);
    controller.markInputSubmitted('first');
    controller.endTurn('first');
    expect(controller.awaitingModelActivity()).toBe(false);
  });

  it('disarms the activity latch on a crash exit but keeps it for a planned switch', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('turn');
    controller.markInputSubmitted('turn');
    controller.observeCapacityQueue({ turnId: 'turn', queued: false, nowMs: 0 });
    expect(controller.awaitingModelActivity()).toBe(true);
    // A planned model switch's replacement owns the same waiting window.
    controller.noteProcessExited(true);
    expect(controller.awaitingModelActivity()).toBe(true);
    // A genuine crash can never paint the frame the dead process owed.
    controller.noteProcessExited(false);
    expect(controller.awaitingModelActivity()).toBe(false);
  });
  it('does not switch during a long ordinary reasoning interval', () => {
    const controller = new TraexAutoModelController({ enabled: true, models: ['core', 'backup'], queueTimeoutMs: 5_000 });
    controller.beginTurn('turn');
    for (const nowMs of [0, 5_000, 30_000, 90_000, 600_000]) {
      const screen = '⠋ Thinking longer… (10m • esc to interrupt)';
      expect(controller.observeCapacityQueue({ turnId: 'turn', nowMs,
        queued: traexCapacityQueueVisible(screen), progressing: traexModelProgressVisible(screen) })).toEqual({ kind: 'none' });
    }
    expect(controller.currentModel()).toBe('core');
  });
  it('uses the newest activity row when an old queue notice remains visible', () => {
    const queued = "◆ Queued for capacity (51s • esc to interrupt)\n  └ Too many requests right now. You're in the queue at position 1590.";
    expect(traexCapacityQueueVisible(queued + '\n⠋ Deep in thought… (2m • esc to interrupt)\nContext 89% left')).toBe(false);
    expect(traexModelProgressVisible(queued + '\n⠋ Deep in thought… (2m • esc to interrupt)')).toBe(true);
    expect(traexCapacityQueueVisible('⠋ Deep in thought…\n' + queued)).toBe(true);
  });
});


describe('Auto policy setting presence', () => {
  it('distinguishes inherited settings from an explicit native-default entry', () => {
    const base = { enabled: true as const, models: ['core', 'backup'], queueTimeoutMs: 30_000 };
    expect(traexAutoModelPolicyKey(base)).not.toBe(traexAutoModelPolicyKey({ ...base, modelSettings: { backup: {} } }));
  });
});

describe('preflight reasoning contract', () => {
  it('uses max/xhigh when advertised and otherwise the model actual highest effort', () => {
    expect(strongestTraexPreflightReasoningEffort('m1', ['low', 'xhigh', 'max'])).toBe('max');
    expect(strongestTraexPreflightReasoningEffort('m2', ['low', 'high', 'xhigh', 'ultra'])).toBe('xhigh');
    expect(strongestTraexPreflightReasoningEffort('m3', ['low', 'medium', 'high'])).toBe('high');
    expect(strongestTraexPreflightReasoningEffort('future-model')).toBe('high');
    expect(strongestTraexPreflightReasoningEffort('future-model', [])).toBeUndefined();
  });
});

describe('capacityCurrentlyBlocking contract (pane ownership across a terminal)', () => {
  // The worker tags an incoming message with queueAfterActiveTurn from this
  // predicate. A structured terminal does NOT repaint the pane, so the queued
  // pane fact must survive endTurn — otherwise a follow-up landing between
  // turn_terminal and the next prompt_ready is written into the degraded pane.
  const base = { enabled: true as const, models: ['core', 'backup-1', 'backup-2'],
    queueTimeoutMs: 10_000, switchCooldownMs: 1_000 };
  let now = 0;
  const tick = (controller: TraexAutoModelController, ms: number) => {
    now += ms;
    return controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: now });
  };
  /** Walk the pool to its last model, then exhaust there — the state where a
   *  follow-up must wait for both the terminal and the preferred-model reset. */
  function exhaustOnLastModel(controller: TraexAutoModelController): void {
    now = 1_000;
    controller.beginTurn('turn-1');
    for (const expected of ['backup-1', 'backup-2']) {
      tick(controller, 0);                          // opens the queue window
      // The observation that elapses the window is the one that asks for loads.
      expect(tick(controller, 10_000).kind).toBe('load_check');
      controller.resolveModelLoads('turn-1', null);
      now += 100;
      const switched = controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: now });
      expect(switched).toMatchObject({ kind: 'switch', toModel: expected });
      if (switched.kind === 'switch') expect(controller.commitSwitch(switched, now)).toBe(true);
      now += 5_000;
    }
    tick(controller, 0);                          // opens the queue window
    expect(tick(controller, 1_000).kind).toBe('load_check');
    controller.resolveModelLoads('turn-1', null);
    now += 100;
    expect(controller.observeCapacityQueue({ turnId: 'turn-1', queued: true, nowMs: now }).kind).toBe('exhausted');
    expect(controller.currentModel()).toBe('backup-2');
  }

  it('keeps blocking across the terminal while the exhausted pane is still queued', () => {
    const controller = new TraexAutoModelController(base);
    exhaustOnLastModel(controller);
    // Both walk-off branches cleared queueSinceMs at the moment of exhaustion;
    // only the exhausted latch plus the live pane observation can block here.
    expect(controller.capacityCurrentlyBlocking()).toBe(true);
    controller.endTurn('turn-1');
    // A terminal does not repaint the queued pane, so the fact must survive.
    expect(controller.capacityCurrentlyBlocking()).toBe(true);
  });

  it('releases as soon as the live pane stops showing the queue', () => {
    const controller = new TraexAutoModelController(base);
    exhaustOnLastModel(controller);
    controller.endTurn('turn-1');
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, nowMs: now + 500 });
    expect(controller.capacityCurrentlyBlocking()).toBe(false);
  });

  it('never leaks a stale queue fact into a later unrelated turn', () => {
    const controller = new TraexAutoModelController(base);
    exhaustOnLastModel(controller);
    controller.endTurn('turn-1');
    // reselectPerTurn is off by default, so the exhausted latch itself persists;
    // only the pane observation may keep blocking, and beginTurn clears it.
    controller.beginTurn('turn-2');
    expect(controller.capacityCurrentlyBlocking()).toBe(false);
  });

  it('holds blocking across the proposed preferred-model reset', () => {
    const controller = new TraexAutoModelController({ ...base, reselectPerTurn: true });
    exhaustOnLastModel(controller);
    controller.endTurn('turn-1');
    expect(controller.capacityCurrentlyBlocking()).toBe(true);
    // beginTurn only PROPOSES the reset; the pane still shows the fallback.
    const reset = controller.beginTurn('turn-2');
    expect(reset).toMatchObject({ kind: 'switch', reason: 'new_turn', toModel: 'core' });
    expect(controller.capacityCurrentlyBlocking()).toBe(true);
    if (reset.kind === 'switch') expect(controller.commitSwitch(reset, now + 1_000)).toBe(true);
    expect(controller.capacityCurrentlyBlocking()).toBe(false);
  });

  it('releases on the successor turn when per-turn reselection is off', () => {
    const controller = new TraexAutoModelController(base);
    exhaustOnLastModel(controller);
    controller.endTurn('turn-1');
    controller.beginTurn('turn-2');
    expect(controller.capacityCurrentlyBlocking()).toBe(false);
  });

  it('awaitingPreferredModelReset holds a follow-up even when the pane stops painting the queue', () => {
    const controller = new TraexAutoModelController({ ...base, reselectPerTurn: true });
    exhaustOnLastModel(controller);
    expect(controller.currentModelIndex()).toBeGreaterThan(0);
    // The degraded CLI returns to its composer: the pane no longer shows a
    // capacity queue, so the screen-only latch releases — the exact gap that
    // let a follow-up type-ahead onto the degraded model.
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, nowMs: now + 500 });
    expect(controller.capacityCurrentlyBlocking()).toBe(false);
    // But the pool is still exhausted on a non-preferred model with
    // reselection on: a follow-up must keep waiting for the preferred reset.
    expect(controller.awaitingPreferredModelReset()).toBe(true);
  });

  it('awaitingPreferredModelReset is off without per-turn reselection', () => {
    const controller = new TraexAutoModelController(base); // reselectPerTurn defaults off
    exhaustOnLastModel(controller);
    controller.observeCapacityQueue({ turnId: 'turn-1', queued: false, nowMs: now + 500 });
    expect(controller.awaitingPreferredModelReset()).toBe(false);
  });

  it('awaitingPreferredModelReset is false on the preferred model and clears after the reset', () => {
    // A fresh controller sits on the preferred (index 0): nothing to reset to.
    const fresh = new TraexAutoModelController({ ...base, reselectPerTurn: true });
    fresh.beginTurn('turn-0');
    expect(fresh.awaitingPreferredModelReset()).toBe(false);

    const controller = new TraexAutoModelController({ ...base, reselectPerTurn: true });
    exhaustOnLastModel(controller);
    expect(controller.awaitingPreferredModelReset()).toBe(true);
    controller.endTurn('turn-1');
    const reset = controller.beginTurn('turn-2');
    expect(reset).toMatchObject({ kind: 'switch', toModel: 'core' });
    if (reset.kind === 'switch') expect(controller.commitSwitch(reset, now + 1_000)).toBe(true);
    // The reselection switch clears exhaustion and returns to index 0, so the
    // hold cannot outlive the preferred reset (no permanent suppression).
    expect(controller.currentModelIndex()).toBe(0);
    expect(controller.awaitingPreferredModelReset()).toBe(false);
  });
});
