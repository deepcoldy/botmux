import { describe, expect, it, vi } from 'vitest';
import { publishCliSessionIdToDaemon } from '../src/core/cli-session-id-publisher.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

function refreshFixture(overrides: Record<string, unknown> = {}) {
  const prepare = vi.fn((opts: any) => ({
    pluginManifest: { pluginIds: [] },
    prompt: opts.prompt,
    diagnostics: [],
  }));
  const scope: Record<string, any> = {
    lastInitConfig: { cliSessionId: 'native-1' },
    traexAutoModelRuntimeEligible: () => false,
    deliveredPluginSkillCatalogFingerprint: undefined,
    deliveredWikiIndexFingerprint: undefined,
    resolvePluginGenerationBot: () => ({ larkAppId: 'app-catalog' }),
    readGlobalConfig: () => ({}),
    prepareCliPluginGeneration: prepare,
    config: { session: { dataDir: '/data' } },
    codexRpcEligible: () => false,
    sandboxEnabled: () => false,
    log: vi.fn(),
    send: vi.fn(),
    ...overrides,
  };
  const refresh = loadWorkerFunction<(cfg: any, adapter: any, preserve?: boolean) => void>(
    'refreshCliPluginGeneration', scope,
  );
  return { scope, prepare, refresh };
}

function baseInit(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: 'session-catalog',
    workingDir: '/workspace',
    larkAppId: 'app-catalog',
    cliId: 'claude-code',
    cliSessionId: 'native-1',
    prompt: '[BOTMUX_CONTINUE]\n继续原任务',
    resume: true,
    deliveredPromptCatalog: {
      cliId: 'claude-code',
      cliSessionId: 'native-1',
      skillCatalogFingerprint: 'skill-delivered',
      wikiIndexFingerprint: 'wiki-delivered',
    },
    ...overrides,
  };
}

describe('deliveredPromptCatalog cold-resume selection', () => {
  it.each(['claude-code', 'codex'])('reuses the exact persisted %s catalog without changing the continuation', cliId => {
    const { prepare, refresh } = refreshFixture();
    const cfg = baseInit({
      cliId,
      deliveredPromptCatalog: {
        cliId,
        cliSessionId: 'native-1',
        skillCatalogFingerprint: 'skill-delivered',
        wikiIndexFingerprint: 'wiki-delivered',
      },
    });
    refresh(cfg, { id: cliId });
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: 'skill-delivered',
      previousWikiIndexFingerprint: 'wiki-delivered',
    }));
    expect(cfg.prompt).toBe('[BOTMUX_CONTINUE]\n继续原任务');
  });

  it.each([
    { name: 'fresh session', cfg: { resume: false } },
    { name: 'missing native id', cfg: { cliSessionId: undefined } },
    { name: 'changed native id', cfg: { cliSessionId: 'native-2' } },
    { name: 'changed CLI', cfg: { cliId: 'codex' } },
    { name: 'legacy session without a record', cfg: { deliveredPromptCatalog: undefined } },
  ])('does not reuse a catalog for $name', ({ cfg: override }) => {
    const { prepare, refresh } = refreshFixture();
    refresh(baseInit(override), { id: override.cliId ?? 'claude-code' });
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({
      previousSkillCatalogFingerprint: undefined,
      previousWikiIndexFingerprint: undefined,
    }));
  });

  it('prefers a newer in-worker delivery over the original init snapshot on an exact restart', () => {
    const { prepare, refresh } = refreshFixture({
      deliveredPluginSkillCatalogFingerprint: 'skill-newer',
      deliveredWikiIndexFingerprint: 'wiki-newer',
    });
    refresh(baseInit(), { id: 'claude-code' }, true);
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({
      previousSkillCatalogFingerprint: 'skill-newer',
      previousWikiIndexFingerprint: 'wiki-newer',
    }));
  });
});

function deliveryFixture(nativeSessionId: string | null | undefined = 'native-1') {
  let forkPending = false;
  const scope: Record<string, any> = {
    sessionId: 'session-catalog',
    lastInitConfig: { cliId: 'claude-code', cliSessionId: nativeSessionId ?? undefined },
    deliveredPromptCatalogDirty: false,
    deliveredPromptCatalog: undefined,
    pendingArgvOpeningPromptCatalog: undefined,
    promptCatalogNativeIdentityEpoch: 0,
    promptCatalogWriteIdentities: new WeakMap(),
    deliveredPluginSkillCatalogFingerprint: undefined,
    deliveredWikiIndexFingerprint: undefined,
    pluginSkillCatalogWriteSequence: 0,
    deliveredPluginSkillCatalogWriteSequence: 0,
    pluginSkillCatalogWriteSequences: new WeakMap(),
    wikiIndexWriteSequence: 0,
    deliveredWikiIndexWriteSequence: 0,
    pendingItemWikiIndexFingerprints: new WeakMap(),
    pendingItemWikiIndexWriteSequences: new WeakMap(),
    inputDeliveryObservedCliSessionId: undefined,
    cliSpawnGeneration: 1,
    currentBotmuxTurnId: undefined,
    currentBotmuxDispatchAttempt: undefined,
    nativeSessionForkPending: () => forkPending,
    traexAutoModelRuntimeEligible: () => false,
    inflightInputs: { onTurnStarted: vi.fn() },
    inputDeliveryEvidence: { observeAuthoritativeReceipt: vi.fn() },
    queuedActivationReceipts: { hasTurn: () => false, confirmByTurn: vi.fn() },
    publishCliSessionIdToDaemon,
    send: vi.fn(),
    log: vi.fn(),
  };
  scope.publishDeliveredPromptCatalog = loadWorkerFunction<() => void>('publishDeliveredPromptCatalog', scope);
  scope.noteDeliveredPromptCatalogDelivery = loadWorkerFunction<() => void>('noteDeliveredPromptCatalogDelivery', scope);
  scope.bindPromptCatalogWriteIdentity = loadWorkerFunction<(item: any, id: string) => void>('bindPromptCatalogWriteIdentity', scope);
  scope.armPendingArgvOpeningPromptCatalog = loadWorkerFunction<(entry: any) => void>('armPendingArgvOpeningPromptCatalog', scope);
  scope.bindPendingArgvOpeningPromptCatalog = loadWorkerFunction<
    (id: string, priorEpoch: number, previousId: string | undefined, published: boolean) => void
  >('bindPendingArgvOpeningPromptCatalog', scope);
  scope.confirmPendingArgvOpeningPromptCatalog = loadWorkerFunction('confirmPendingArgvOpeningPromptCatalog', scope);
  const noteWrite = loadWorkerFunction<(item: any) => void>('notePluginSkillCatalogWrite', scope);
  const promote = loadWorkerFunction<(item: any, current: () => boolean) => void>(
    'promoteDeliveredPluginSkillCatalog', scope,
  );
  const publish = loadWorkerFunction<() => void>('publishDeliveredPromptCatalog', scope);
  const persist = loadWorkerFunction<(id: string) => boolean>('persistCliSessionId', scope);
  scope.persistCliSessionId = persist;
  const observeStart = loadWorkerFunction<
    (turn: any, evidence?: { exactUserInputMatch: boolean }) => void
  >('observeAuthoritativeStructuredTurnStart', scope);
  const armArgvOpening = (entry: any) => scope.armPendingArgvOpeningPromptCatalog({ turnId: 'opening', ...entry });
  const confirmOpening = (cliSessionId: string, overrides: Record<string, unknown> = {}) => observeStart({
    turnId: 'opening',
    dispatchAttempt: undefined,
    sourceSessionId: cliSessionId,
    started: true,
    exactUserInputMatch: true,
    ...overrides,
  }, { exactUserInputMatch: true });
  return {
    scope, noteWrite, promote, publish, persist, confirmOpening,
    bind: scope.bindPromptCatalogWriteIdentity,
    armArgvOpening,
    setForkPending: (value: boolean) => { forkPending = value; },
  };
}

describe('deliveredPromptCatalog worker delivery boundary', () => {
  it('does not report a stale or failed submission, then reports both fingerprints after confirmation', () => {
    const { scope, noteWrite, promote, publish } = deliveryFixture();
    const item: any = { content: 'opening', skillCatalogFingerprint: 'skill-1' };
    scope.pendingItemWikiIndexFingerprints.set(item, 'wiki-1');
    noteWrite(item);

    promote(item, () => false);
    expect(scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(scope.deliveredWikiIndexFingerprint).toBeUndefined();
    expect(scope.deliveredPromptCatalogDirty).toBe(false);
    expect(scope.send).not.toHaveBeenCalled();

    promote(item, () => true);
    expect(scope.send).toHaveBeenCalledExactlyOnceWith({
      type: 'delivered_prompt_catalog',
      cliId: 'claude-code',
      cliSessionId: 'native-1',
      skillCatalogFingerprint: 'skill-1',
      wikiIndexFingerprint: 'wiki-1',
    });
    expect(scope.deliveredPromptCatalogDirty).toBe(false);
    publish();
    expect(scope.send).toHaveBeenCalledTimes(1);
  });

  it('never binds an unbound confirmation to a native id observed only later', () => {
    const { scope, noteWrite, promote, persist } = deliveryFixture(null);
    const item: any = { content: 'opening', skillCatalogFingerprint: 'skill-fresh' };
    noteWrite(item);
    promote(item, () => true);

    expect(scope.deliveredPluginSkillCatalogFingerprint).toBe('skill-fresh');
    expect(scope.deliveredPromptCatalog).toBeUndefined();
    expect(scope.deliveredPromptCatalogDirty).toBe(false);
    expect(scope.send).not.toHaveBeenCalled();

    persist('native-learned-later');
    expect(scope.send.mock.calls.map(call => call[0])).toEqual([
      expect.objectContaining({ type: 'cli_session_id', cliSessionId: 'native-learned-later' }),
    ]);
    expect(scope.deliveredPromptCatalog).toBeUndefined();
  });

  it('fences a write confirmed after /clear and allows only its exact result to rebind the new id', () => {
    const { scope, noteWrite, promote, persist, bind } = deliveryFixture('native-parent');
    const item: any = { content: 'parent write in flight', skillCatalogFingerprint: 'skill-parent' };
    noteWrite(item);
    persist('native-after-clear');
    promote(item, () => true);

    expect(scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);

    bind(item, 'native-after-clear');
    promote(item, () => true);
    expect(scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([
        expect.objectContaining({
          cliSessionId: 'native-after-clear', skillCatalogFingerprint: 'skill-parent',
        }),
      ]);
  });

  it('drops an unbound fork delivery at the parent/child boundary and reports the next child write', () => {
    const { scope, noteWrite, promote, persist, setForkPending } = deliveryFixture('native-parent');
    setForkPending(true);
    const item: any = { content: 'forked opening', skillCatalogFingerprint: 'skill-child' };
    noteWrite(item);
    promote(item, () => true);
    expect(scope.send).not.toHaveBeenCalled();
    expect(scope.deliveredPromptCatalogDirty).toBe(true);

    setForkPending(false);
    persist('native-child');
    let reports = scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog');
    expect(reports).toEqual([]);
    expect(scope.deliveredPromptCatalogDirty).toBe(false);
    expect(scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();

    const nextChildWrite: any = { content: 'next child turn', skillCatalogFingerprint: 'skill-child-next' };
    noteWrite(nextChildWrite);
    promote(nextChildWrite, () => true);
    reports = scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog');
    expect(reports).toEqual([expect.objectContaining({
      cliSessionId: 'native-child', skillCatalogFingerprint: 'skill-child-next',
    })]);
    expect(reports.some(message => message.cliSessionId === 'native-parent')).toBe(false);
  });

  it('does not let a delayed older receipt overwrite or republish an older catalog', () => {
    const { scope, noteWrite, promote } = deliveryFixture();
    const older: any = { content: 'older', skillCatalogFingerprint: 'skill-old' };
    const newer: any = { content: 'newer', skillCatalogFingerprint: 'skill-new' };
    noteWrite(older);
    noteWrite(newer);
    promote(newer, () => true);
    promote(older, () => true);

    expect(scope.deliveredPluginSkillCatalogFingerprint).toBe('skill-new');
    expect(scope.send.mock.calls.map(call => call[0]).filter(message => message.type === 'delivered_prompt_catalog'))
      .toEqual([expect.objectContaining({ skillCatalogFingerprint: 'skill-new' })]);
  });

  it('does not let an unrelated native id publish or another managed turn consume the opening candidate', () => {
    const unrelatedPersist = deliveryFixture(null);
    unrelatedPersist.scope.lastInitConfig.cliId = 'grok';
    unrelatedPersist.armArgvOpening({
      epoch: 0, cliId: 'grok', skillCatalogFingerprint: 'skill-opening', isCurrent: () => true,
    });
    unrelatedPersist.persist('native-from-unrelated-receipt');
    expect(unrelatedPersist.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
    expect(unrelatedPersist.scope.pendingArgvOpeningPromptCatalog).toBeDefined();

    const wrongTurn = deliveryFixture(null);
    wrongTurn.scope.lastInitConfig.cliId = 'grok';
    wrongTurn.armArgvOpening({
      epoch: 0, cliId: 'grok', skillCatalogFingerprint: 'skill-opening', isCurrent: () => true,
    });
    wrongTurn.confirmOpening('native-other-turn', { turnId: 'other-managed-turn' });
    wrongTurn.confirmOpening('native-other-attempt', { dispatchAttempt: 1 });
    wrongTurn.confirmOpening('native-partial', { started: true, exactUserInputMatch: false });
    expect(wrongTurn.scope.send).not.toHaveBeenCalled();
    expect(wrongTurn.scope.pendingArgvOpeningPromptCatalog).toBeDefined();
    wrongTurn.confirmOpening('native-opening');
    expect(wrongTurn.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([
        expect.objectContaining({ cliSessionId: 'native-opening', skillCatalogFingerprint: 'skill-opening' }),
      ]);
  });

  it('accepts a delayed exact opening proof after the same native id was learned first', () => {
    const sameId = deliveryFixture(null);
    sameId.scope.lastInitConfig.cliId = 'grok';
    sameId.armArgvOpening({
      epoch: 0, cliId: 'grok', skillCatalogFingerprint: 'skill-opening', isCurrent: () => true,
    });
    sameId.persist('native-A');
    expect(sameId.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
    sameId.confirmOpening('native-A');
    expect(sameId.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([
        expect.objectContaining({ cliSessionId: 'native-A', skillCatalogFingerprint: 'skill-opening' }),
      ]);

    const differentId = deliveryFixture(null);
    differentId.scope.lastInitConfig.cliId = 'grok';
    differentId.armArgvOpening({
      epoch: 0, cliId: 'grok', skillCatalogFingerprint: 'skill-opening', isCurrent: () => true,
    });
    differentId.persist('native-A');
    differentId.confirmOpening('native-B');
    expect(differentId.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);
  });

  it('retries the exact opening proof after a controlled first native-id send failure', () => {
    const { scope, armArgvOpening, confirmOpening } = deliveryFixture(null);
    scope.lastInitConfig.cliId = 'grok';
    armArgvOpening({
      epoch: 0, cliId: 'grok', skillCatalogFingerprint: 'skill-opening', isCurrent: () => true,
    });
    scope.send.mockImplementationOnce(() => { throw new Error('controlled cli_session_id send failure'); });
    confirmOpening('native-retry');
    expect(scope.pendingArgvOpeningPromptCatalog).toBeDefined();
    expect(scope.deliveredPromptCatalog).toBeUndefined();
    confirmOpening('native-retry');
    expect(scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([
        expect.objectContaining({ cliSessionId: 'native-retry', skillCatalogFingerprint: 'skill-opening' }),
      ]);
  });

  it('invalidates an unpublished opening candidate at a real Grok native rotation boundary', () => {
    const { scope, armArgvOpening } = deliveryFixture(null);
    scope.lastInitConfig.cliId = 'grok';
    armArgvOpening({
      epoch: 0, cliId: 'grok', skillCatalogFingerprint: 'skill-pre-clear', isCurrent: () => true,
    });
    Object.assign(scope, {
      structuredBridgeIs: (id: string) => id === 'grok',
      codexBridgeRolloutPath: '/grok/native-old/updates.jsonl',
      grokSessionIdFromPath: () => 'native-old',
      backend: { cliPid: 12345 },
      codexAdoptPendingPid: undefined,
      findGrokSessionByPid: () => ({ sessionId: 'native-after-clear' }),
      codexBridgeNotifyCliSessionId: vi.fn(),
      grokBridgePidProbeLastMs: 0,
      GROK_BRIDGE_PID_PROBE_INTERVAL_MS: 0,
    });
    loadWorkerFunction<() => void>('maybeFollowGrokSessionRotationViaPid', scope)();
    expect(scope.pendingArgvOpeningPromptCatalog).toBeUndefined();
    expect(scope.send.mock.calls.map(call => call[0])).toEqual([
      expect.objectContaining({ type: 'cli_session_id', cliSessionId: 'native-after-clear' }),
    ]);
  });

  it('defers argv opening catalog binding until its exact native user record arrives, then cold-resumes without duplicating (#5749)', () => {
    const { scope, armArgvOpening, confirmOpening } = deliveryFixture(null);
    scope.lastInitConfig.cliId = 'grok';
    const spawnEpoch = scope.promptCatalogNativeIdentityEpoch;
    armArgvOpening({
      epoch: spawnEpoch,
      cliId: 'grok',
      skillCatalogFingerprint: 'skill-argv-opening',
      wikiIndexFingerprint: 'wiki-argv-opening',
      isCurrent: () => true,
    });

    // The exact opening user record emits cli_session_id FIRST, then delivered_prompt_catalog.
    confirmOpening('grok-native-1');
    const messages = scope.send.mock.calls.map(call => call[0]);
    expect(messages).toEqual([
      expect.objectContaining({ type: 'cli_session_id', cliSessionId: 'grok-native-1' }),
      {
        type: 'delivered_prompt_catalog',
        cliId: 'grok',
        cliSessionId: 'grok-native-1',
        skillCatalogFingerprint: 'skill-argv-opening',
        wikiIndexFingerprint: 'wiki-argv-opening',
      },
    ]);
    expect(scope.pendingArgvOpeningPromptCatalog).toBeUndefined();

    // Cold resume after daemon/worker restart reuses the persisted fingerprints without re-injecting.
    const { prepare, refresh } = refreshFixture();
    refresh(
      baseInit({
        cliId: 'grok',
        cliSessionId: 'grok-native-1',
        deliveredPromptCatalog: scope.deliveredPromptCatalog,
      }),
      { id: 'grok' },
    );
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: 'skill-argv-opening',
      previousWikiIndexFingerprint: 'wiki-argv-opening',
    }));
  });

  it('fences deferred argv opening binding across /clear epoch advance, stale transport, and non-first id rotation (#5749)', () => {
    // 1. /clear or fresh-fallback advances epoch before native id arrives -> rejected
    const epochFenced = deliveryFixture(null);
    epochFenced.scope.lastInitConfig.cliId = 'opencode';
    epochFenced.armArgvOpening({
      epoch: epochFenced.scope.promptCatalogNativeIdentityEpoch,
      cliId: 'opencode',
      skillCatalogFingerprint: 'skill-stale-epoch',
      isCurrent: () => true,
    });
    epochFenced.scope.promptCatalogNativeIdentityEpoch += 1;
    epochFenced.confirmOpening('opencode-after-clear');
    expect(
      epochFenced.scope.send.mock.calls.map(c => c[0]).filter(m => m.type === 'delivered_prompt_catalog'),
    ).toEqual([]);
    expect(epochFenced.scope.deliveredPromptCatalog).toBeUndefined();
    expect(epochFenced.scope.pendingArgvOpeningPromptCatalog).toBeUndefined();

    // 2. Stale transport/generation fence (isCurrent() === false) -> rejected
    const transportFenced = deliveryFixture(null);
    transportFenced.scope.lastInitConfig.cliId = 'mtr';
    transportFenced.armArgvOpening({
      epoch: transportFenced.scope.promptCatalogNativeIdentityEpoch,
      cliId: 'mtr',
      skillCatalogFingerprint: 'skill-stale-gen',
      isCurrent: () => false,
    });
    transportFenced.confirmOpening('mtr-new-gen');
    expect(
      transportFenced.scope.send.mock.calls.map(c => c[0]).filter(m => m.type === 'delivered_prompt_catalog'),
    ).toEqual([]);
    expect(transportFenced.scope.deliveredPromptCatalog).toBeUndefined();

    // 3. Rotation from an already-known native id (A -> B) must never bind old argv opening to B
    const rotationFenced = deliveryFixture('native-A');
    rotationFenced.scope.lastInitConfig.cliId = 'grok';
    rotationFenced.armArgvOpening({
      epoch: rotationFenced.scope.promptCatalogNativeIdentityEpoch,
      cliId: 'grok',
      skillCatalogFingerprint: 'skill-from-A',
      isCurrent: () => true,
    });
    rotationFenced.confirmOpening('native-B');
    expect(
      rotationFenced.scope.send.mock.calls.map(c => c[0]).filter(m => m.type === 'delivered_prompt_catalog'),
    ).toEqual([]);
    expect(rotationFenced.scope.deliveredPromptCatalog).toBeUndefined();
  });

  it('rejects deferred binding when the CLI identity changed before the opening proof lands (#5749)', () => {
    const { scope, armArgvOpening, confirmOpening } = deliveryFixture(null);
    scope.lastInitConfig.cliId = 'grok';
    armArgvOpening({
      epoch: scope.promptCatalogNativeIdentityEpoch,
      cliId: 'grok',
      skillCatalogFingerprint: 'skill-grok',
      isCurrent: () => true,
    });
    // A replacement init for another CLI swapped lastInitConfig while the
    // single slot still held the old spawn's proof.
    scope.lastInitConfig.cliId = 'opencode';
    confirmOpening('opencode-native-1');
    expect(
      scope.send.mock.calls.map(c => c[0]).filter(m => m.type === 'delivered_prompt_catalog'),
    ).toEqual([]);
    expect(scope.deliveredPromptCatalog).toBeUndefined();
    expect(scope.pendingArgvOpeningPromptCatalog).toBeUndefined();
  });

  it('does not arm the durable ledger when the opening cli_session_id was not published (#5749)', () => {
    const { scope, armArgvOpening, confirmOpening } = deliveryFixture(null);
    scope.lastInitConfig.cliId = 'grok';
    armArgvOpening({
      epoch: scope.promptCatalogNativeIdentityEpoch,
      cliId: 'grok',
      skillCatalogFingerprint: 'skill-grok',
      isCurrent: () => true,
    });
    // No worker session identity: publishCliSessionIdToDaemon refuses and the
    // daemon never receives cli_session_id, so the catalog must not be ledgered.
    scope.sessionId = undefined;
    confirmOpening('grok-native-1');
    expect(
      scope.send.mock.calls.map(c => c[0]).filter(m => m.type === 'delivered_prompt_catalog'),
    ).toEqual([]);
    expect(scope.deliveredPromptCatalog).toBeUndefined();
    expect(scope.pendingArgvOpeningPromptCatalog).toBeUndefined();
  });

  it('publishes the deferred catalog exactly once when the same native id is reobserved (#5749)', () => {
    const { scope, armArgvOpening, confirmOpening } = deliveryFixture(null);
    scope.lastInitConfig.cliId = 'grok';
    armArgvOpening({
      epoch: scope.promptCatalogNativeIdentityEpoch,
      cliId: 'grok',
      skillCatalogFingerprint: 'skill-grok',
      isCurrent: () => true,
    });
    confirmOpening('grok-native-1');
    confirmOpening('grok-native-1');
    const catalogMessages = scope.send.mock.calls
      .map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog');
    expect(catalogMessages).toHaveLength(1);
    expect(scope.pendingArgvOpeningPromptCatalog).toBeUndefined();
  });
});

function flushCatalogFixture(
  submitted: boolean,
  options: { cliId?: string; result?: Record<string, unknown> } = {},
) {
  const h = workerSubmitHarness();
  h.scope.lastInitConfig = { cliId: options.cliId ?? 'claude-code', cliSessionId: 'native-flush' };
  if (options.cliId === 'traex' || options.cliId === 'codex') {
    h.scope.cliAdapter.sharedHistorySubmitEvidence = true;
  }
  h.scope.deliveredPromptCatalogDirty = false;
  h.scope.deliveredPromptCatalog = undefined;
  h.scope.promptCatalogNativeIdentityEpoch = 0;
  h.scope.promptCatalogWriteIdentities = new WeakMap();
  h.scope.deliveredPluginSkillCatalogFingerprint = undefined;
  h.scope.deliveredWikiIndexFingerprint = undefined;
  h.scope.pluginSkillCatalogWriteSequence = 0;
  h.scope.deliveredPluginSkillCatalogWriteSequence = 0;
  h.scope.pluginSkillCatalogWriteSequences = new WeakMap();
  h.scope.wikiIndexWriteSequence = 0;
  h.scope.deliveredWikiIndexWriteSequence = 0;
  h.scope.pendingItemWikiIndexFingerprints = new WeakMap();
  h.scope.pendingItemWikiIndexWriteSequences = new WeakMap();
  h.scope.nativeSessionForkPending = () => false;
  h.scope.codexBridgeNotifyCliSessionId = vi.fn();
  h.scope.currentCodexObservedPid = () => undefined;
  h.scope.inflightInputs.onTurnStarted = vi.fn();
  h.scope.publishDeliveredPromptCatalog = loadWorkerFunction('publishDeliveredPromptCatalog', h.scope);
  h.scope.noteDeliveredPromptCatalogDelivery = loadWorkerFunction('noteDeliveredPromptCatalogDelivery', h.scope);
  h.scope.bindPromptCatalogWriteIdentity = loadWorkerFunction('bindPromptCatalogWriteIdentity', h.scope);
  h.scope.cliAdapter.writeInput = vi.fn(async () => submitted
    ? { submitted: true, ...options.result }
    : { submitted: false, failureReason: 'controlled write failure' });
  h.scope.dropFailedBridgeMark = vi.fn();
  h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
    content: 'opening with catalog', turnId: `turn-${submitted}`, skillCatalogFingerprint: 'skill-flush',
  });
  return h;
}

describe('deliveredPromptCatalog real flush integration', () => {
  it('does not persist a failed opening submit, but persists the same fingerprint after a successful write', async () => {
    const failed = flushCatalogFixture(false);
    await failed.flush();
    expect(failed.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(failed.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);

    const succeeded = flushCatalogFixture(true);
    await succeeded.flush();
    expect(succeeded.scope.deliveredPluginSkillCatalogFingerprint).toBe('skill-flush');
    expect(succeeded.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([{
        type: 'delivered_prompt_catalog', cliId: 'claude-code', cliSessionId: 'native-flush',
        skillCatalogFingerprint: 'skill-flush',
      }]);
  });

  it.each(['traex', 'codex'])('rejects an unowned %s shared-history match but accepts positive native ownership', async cliId => {
    const foreign = flushCatalogFixture(true, { cliId, result: {} });
    await foreign.flush();
    expect(foreign.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
    expect(foreign.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([]);

    const owned = flushCatalogFixture(true, {
      cliId,
      result: { cliSessionId: 'native-flush', ownershipProven: true },
    });
    await owned.flush();
    expect(owned.scope.deliveredPluginSkillCatalogFingerprint).toBe('skill-flush');
    expect(owned.scope.send.mock.calls.map(call => call[0])
      .filter(message => message.type === 'delivered_prompt_catalog')).toEqual([
        expect.objectContaining({
          cliId, cliSessionId: 'native-flush', skillCatalogFingerprint: 'skill-flush',
        }),
      ]);
  });

  it('declares shared-history evidence on the real Codex, TraeX and Grok adapters', () => {
    expect(createCodexAdapter().sharedHistorySubmitEvidence).toBe(true);
    expect(createTraexAdapter().sharedHistorySubmitEvidence).toBe(true);
    expect(createGrokAdapter().sharedHistorySubmitEvidence).toBe(true);
  });
});

function daemonFixture() {
  const worker = {};
  const updateSession = vi.fn();
  const ds: any = {
    worker,
    workerGeneration: 3,
    session: {
      sessionId: 'session-catalog',
      cliId: 'claude-code',
      cliSessionId: 'native-1',
      workerGeneration: 3,
      deliveredPromptCatalog: {
        cliId: 'claude-code', cliSessionId: 'native-1', skillCatalogFingerprint: 'skill-old',
      },
    },
  };
  const handle = loadWorkerPoolMessageHandlers(['delivered_prompt_catalog'], {
    ds, worker, workerGeneration: 3, effectiveCliId: 'claude-code', sessionStore: { updateSession },
  });
  return { ds, worker, updateSession, handle };
}

describe('deliveredPromptCatalog daemon persistence', () => {
  it('persists only the current CLI/native conversation and deduplicates an identical report', () => {
    const { ds, updateSession, handle } = daemonFixture();
    const report = {
      type: 'delivered_prompt_catalog',
      cliId: 'claude-code',
      cliSessionId: 'native-1',
      skillCatalogFingerprint: 'skill-new',
      wikiIndexFingerprint: 'wiki-new',
    };
    handle(report);
    expect(ds.session.deliveredPromptCatalog).toEqual({
      cliId: 'claude-code', cliSessionId: 'native-1',
      skillCatalogFingerprint: 'skill-new', wikiIndexFingerprint: 'wiki-new',
    });
    expect(updateSession).toHaveBeenCalledExactlyOnceWith(ds.session);
    handle(report);
    expect(updateSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    { name: 'different CLI', mutate: ({ handle }: any) => handle({ type: 'delivered_prompt_catalog', cliId: 'codex', cliSessionId: 'native-1', skillCatalogFingerprint: 'bad' }) },
    { name: 'different native id', mutate: ({ handle }: any) => handle({ type: 'delivered_prompt_catalog', cliId: 'claude-code', cliSessionId: 'native-2', skillCatalogFingerprint: 'bad' }) },
    { name: 'replacement worker', mutate: (f: any) => { f.ds.worker = {}; f.handle({ type: 'delivered_prompt_catalog', cliId: 'claude-code', cliSessionId: 'native-1', skillCatalogFingerprint: 'bad' }); } },
    { name: 'replacement daemon generation', mutate: (f: any) => { f.ds.workerGeneration = 4; f.handle({ type: 'delivered_prompt_catalog', cliId: 'claude-code', cliSessionId: 'native-1', skillCatalogFingerprint: 'bad' }); } },
    { name: 'replacement session generation', mutate: (f: any) => { f.ds.session.workerGeneration = 4; f.handle({ type: 'delivered_prompt_catalog', cliId: 'claude-code', cliSessionId: 'native-1', skillCatalogFingerprint: 'bad' }); } },
    { name: 'empty catalog proof', mutate: ({ handle }: any) => handle({ type: 'delivered_prompt_catalog', cliId: 'claude-code', cliSessionId: 'native-1' }) },
  ])('rejects a report from $name', ({ mutate }) => {
    const fixture = daemonFixture();
    const before = fixture.ds.session.deliveredPromptCatalog;
    mutate(fixture);
    expect(fixture.ds.session.deliveredPromptCatalog).toBe(before);
    expect(fixture.updateSession).not.toHaveBeenCalled();
  });
});
