import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/bot-registry.js', async original => ({
  ...await original<typeof import('../src/bot-registry.js')>(),
  getBot: () => ({ config: { cliId: 'codex', model: 'gpt-6.1-sol' } }),
}));
import { config } from '../src/config.js';
import * as store from '../src/services/session-store.js';
import { handleCodexCapacityRetry, settleCodexCapacityFallback, type CodexCapacityFallbackDeps } from '../src/core/codex-capacity-fallback.js';
import { initWorkerPool, writeSessionModelPin, latestModelForRespawn } from '../src/core/worker-pool.js';
import { withBotTurnAdmission } from '../src/core/bot-turn-mutation-gate.js';

const APP = 'cli_model_pin_adversarial';
const pin = { model: 'gpt-6.2-sol', source: 'card' as const, setBy: 'ou_human', setAt: '2026-11-30T00:00:01Z' };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { resolve, promise };
}
async function flush() { await vi.advanceTimersByTimeAsync(1); }

describe('capacity ownership adversarial integration', () => {
  let dir: string;
  let previousDir: string;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    dir = mkdtempSync(join(tmpdir(), 'model-pin-adversarial-'));
    previousDir = config.session.dataDir;
    config.session.dataDir = dir;
    store.init(APP);
    initWorkerPool({ onCodexCapacitySettle: settleCodexCapacityFallback } as any);
  });
  afterEach(() => {
    store.__testOnly_setBeforeRowPersist(undefined);
    vi.clearAllTimers();
    vi.useRealTimers();
    config.session.dataDir = previousDir;
    rmSync(dir, { recursive: true, force: true });
  });

  function harness() {
    const session = store.createSession('oc_chat', 'om_root', 'review', 'group', 'thread');
    Object.assign(session, { larkAppId: APP, status: 'active', ownerOpenId: 'ou_human', cliId: 'codex', backendType: 'pty', model: 'gpt-6.1-sol', cliSessionId: 'native-id' });
    store.updateSession(session);
    const ds: any = { session, larkAppId: APP, chatId: 'oc_chat', scope: 'thread', chatType: 'group',
      worker: { killed: false }, workerGeneration: 1, hasHistory: true, activeModel: 'gpt-6.1-sol',
      lastCliInputTurnId: 'om_turn', lastUserPrompt: 'review', currentTurnId: 'om_turn' };
    const fork = vi.fn((target: any) => { target.worker = { killed: false }; return true; });
    const reply = vi.fn(async () => 'notice');
    const deps: CodexCapacityFallbackDeps = {
      getBotConfig: () => ({ cliId: 'codex', model: 'gpt-6.1-sol' } as any), getLocale: () => 'en',
      modelChoices: async () => ['gpt-6.1-sol', 'gpt-5.4', 'gpt-5.3-codex'],
      registerAsk: async () => ({ kind: 'answered', answers: [['temporary']], by: 'ou_human', comment: null, timedOut: false }),
      canOperate: () => true, findActive: () => ds,
      killWorker: ((target: any) => { target.worker = null; }) as any,
      waitForWorkerExit: async () => true, destroyLivePaneBeforeRestart: () => {},
      forkWorker: fork as any, prepareRecoveryIdentity: async () => {},
      updateSession: store.updateSession, buildFollowUpInput: (() => ({ content: 'continue' })) as any,
      rememberLastInput: ((target: any, _prompt: string, _input: any, turnId: string) => { target.lastCliInputTurnId = turnId; }) as any,
      noteTurnStarted: () => {}, persistStreamCard: () => {}, publishSessionUpdate: () => {},
      isTransferring: () => false, isRestartInFlight: () => false, hasProtectedOwnership: () => false,
      resolveCaller: () => ({ requestUserOpenId: 'ou_human', requestLarkAppId: APP, senderType: 'user' } as any),
    };
    const trigger = () => ({ turnId: ds.lastCliInputTurnId, nativeSessionId: 'native-id', model: ds.spawnModelOverride ?? 'gpt-6.1-sol', observedAtMs: Date.now(), worker: ds.worker, reply });
    return { ds, fork, deps, trigger, reply };
  }

  it('manual choice during an outstanding confirmation prevents the delayed answer from downgrading again', async () => {
    const h = harness();
    const answer = deferred<any>();
    h.deps.registerAsk = () => answer.promise;
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();
    await withBotTurnAdmission(APP, () => writeSessionModelPin(h.ds, pin));
    answer.resolve({ kind: 'answered', answers: [['temporary']], by: 'ou_human', comment: null, timedOut: false });
    await flush();
    expect(h.fork).not.toHaveBeenCalled();
    expect(latestModelForRespawn(h.ds)).toBe(pin.model);
    expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin).toEqual(pin);
  });

  it.each([false, true])('a manual pin already admitted before the answer cancels the waiting switch only after commit (writeFails=%s)', async writeFails => {
    const h = harness();
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();
    expect(h.fork).toHaveBeenCalledTimes(1);
    const worker = h.ds.worker;
    const answer = deferred<any>();
    h.deps.registerAsk = () => answer.promise;
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();

    // Model/effort discovery holds the admission before its writer runs. The
    // confirmation then queues a mutation behind this already admitted action.
    const discovery = deferred<void>();
    let admitted = false;
    const selection = withBotTurnAdmission(APP, async () => {
      admitted = true;
      await discovery.promise;
      if (writeFails) {
        store.__testOnly_setBeforeRowPersist(() => { throw new Error('injected disk failure'); });
        try { expect(() => writeSessionModelPin(h.ds, pin)).toThrow('injected disk failure'); }
        finally { store.__testOnly_setBeforeRowPersist(undefined); }
      } else writeSessionModelPin(h.ds, pin);
    });
    await flush();
    expect(admitted).toBe(true);
    answer.resolve({ kind: 'answered', answers: [['temporary']], by: 'ou_human', comment: null, timedOut: false });
    await flush();
    expect(h.ds.codexCapacityFallback?.switching).toBe(true);
    expect(h.ds.worker).toBe(worker);
    expect(h.fork).toHaveBeenCalledTimes(1);

    discovery.resolve();
    await selection;
    await flush();
    if (writeFails) {
      expect(h.fork).toHaveBeenCalledTimes(2);
      expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin).toBeUndefined();
      expect(h.ds.codexCapacityOverride).toBeDefined();
    } else {
      expect(h.fork).toHaveBeenCalledTimes(1);
      expect(h.ds.worker).toBe(worker);
      expect(h.ds.codexCapacityFallback).toBeUndefined();
      expect(h.ds.codexCapacityOverride).toBeUndefined();
      expect(latestModelForRespawn(h.ds)).toBe(pin.model);
      expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin).toEqual(pin);
    }
  });

  it('real admission serializes a manual choice behind an in-flight retirement and ignores duplicate retries', async () => {
    const h = harness();
    const exit = deferred<boolean>();
    h.deps.waitForWorkerExit = () => exit.promise;
    const trigger = h.trigger();
    expect(handleCodexCapacityRetry(h.ds, trigger, h.deps)).toBe(true);
    await flush();
    expect(h.ds.worker).toBeNull();
    expect(handleCodexCapacityRetry(h.ds, trigger, h.deps)).toBe(false);
    let selected = false;
    const selection = withBotTurnAdmission(APP, () => { writeSessionModelPin(h.ds, pin); selected = true; });
    await flush();
    expect(selected).toBe(false);
    exit.resolve(true);
    await flush();
    await selection;
    expect(h.fork).toHaveBeenCalledTimes(1);
    expect(h.ds.codexCapacityOverride).toBeUndefined();
    expect(latestModelForRespawn(h.ds)).toBe(pin.model);
    expect(handleCodexCapacityRetry(h.ds, trigger, h.deps)).toBe(false);
  });

  it('failed SQLite pin commit leaves the settled fallback usable and a retry applies the choice durably', async () => {
    const h = harness();
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();
    settleCodexCapacityFallback(h.ds, 'turn_terminal:completed', h.ds.lastCliInputTurnId);
    expect(h.ds.codexCapacityOverride?.model).toBe('gpt-5.4');
    store.__testOnly_setBeforeRowPersist(() => { throw new Error('injected disk failure'); });
    expect(() => writeSessionModelPin(h.ds, pin)).toThrow('injected disk failure');
    store.__testOnly_setBeforeRowPersist(undefined);
    expect(h.ds.codexCapacityOverride?.model).toBe('gpt-5.4');
    expect(latestModelForRespawn(h.ds)).toBe('gpt-5.4');
    expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin).toBeUndefined();
    writeSessionModelPin(h.ds, pin);
    store.init(APP);
    expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin).toEqual(pin);
    expect(latestModelForRespawn(h.ds)).toBe(pin.model);
  });

  it('a failed second hop restores the first fallback ownership so a later choice still applies', async () => {
    const h = harness();
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();
    h.fork.mockImplementationOnce(() => false);
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();
    expect(h.ds.spawnModelOverride).toBe('gpt-5.4');
    expect(h.ds.codexCapacityOverride).toEqual({ model: 'gpt-5.4', previousSpawnModelOverride: undefined });
    writeSessionModelPin(h.ds, pin);
    expect(latestModelForRespawn(h.ds)).toBe(pin.model);
    expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin).toEqual(pin);
  });

  it.each(['temporary', 'pin'] as const)('a committed unpin cancels a waiting %s downgrade without restoring the old pin', async mode => {
    const h = harness();
    writeSessionModelPin(h.ds, pin);
    const worker = h.ds.worker;
    const answer = deferred<any>();
    h.deps.registerAsk = () => answer.promise;
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();
    const release = deferred<void>();
    const action = withBotTurnAdmission(APP, async () => {
      await release.promise;
      expect(writeSessionModelPin(h.ds, undefined)).toBe(true);
    });
    await flush();
    answer.resolve({ kind: 'answered', answers: [[mode]], by: 'ou_human', comment: null, timedOut: false });
    await flush();
    expect(h.ds.codexCapacityFallback?.switching).toBe(true);
    release.resolve();
    await action;
    await flush();
    expect(h.fork).not.toHaveBeenCalled();
    expect(h.ds.worker).toBe(worker);
    expect(h.ds.codexCapacityFallback).toBeUndefined();
    expect(h.ds.session.modelPin).toBeUndefined();
    store.init(APP);
    expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin).toBeUndefined();
    expect(latestModelForRespawn(h.ds)).toBe('gpt-6.1-sol');
  });

  it('a failed unpin leaves a waiting permanent downgrade eligible', async () => {
    const h = harness();
    writeSessionModelPin(h.ds, pin);
    const answer = deferred<any>();
    h.deps.registerAsk = () => answer.promise;
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();
    const release = deferred<void>();
    const action = withBotTurnAdmission(APP, async () => {
      await release.promise;
      store.__testOnly_setBeforeRowPersist(() => { throw new Error('unpin disk failure'); });
      try { expect(() => writeSessionModelPin(h.ds, undefined)).toThrow('unpin disk failure'); }
      finally { store.__testOnly_setBeforeRowPersist(undefined); }
    });
    await flush();
    answer.resolve({ kind: 'answered', answers: [['pin']], by: 'ou_human', comment: null, timedOut: false });
    await flush();
    expect(h.ds.codexCapacityFallback?.switching).toBe(true);
    release.resolve();
    await action;
    await flush();
    expect(h.fork).toHaveBeenCalledTimes(1);
    expect(h.ds.session.modelPin?.model).toBe('gpt-5.4');
    store.init(APP);
    expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin?.model).toBe('gpt-5.4');
  });

  it('a cancelled switch cannot revive after its drain deadline expires and the held admission releases', async () => {
    const h = harness();
    const worker = h.ds.worker;
    const answer = deferred<any>();
    h.deps.registerAsk = () => answer.promise;
    expect(handleCodexCapacityRetry(h.ds, h.trigger(), h.deps)).toBe(true);
    await flush();
    const write = deferred<void>();
    const finish = deferred<void>();
    const action = withBotTurnAdmission(APP, async () => {
      await write.promise;
      writeSessionModelPin(h.ds, pin);
      await finish.promise;
    });
    await flush();
    answer.resolve({ kind: 'answered', answers: [['pin']], by: 'ou_human', comment: null, timedOut: false });
    await flush();
    expect(h.ds.codexCapacityFallback?.switching).toBe(true);
    write.resolve();
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.ds.codexCapacityFallback).toBeUndefined();
    finish.resolve();
    await action;
    await flush();
    expect(h.fork).not.toHaveBeenCalled();
    expect(h.ds.worker).toBe(worker);
    expect(h.ds.session.modelPin).toEqual(pin);
    expect(store.getOwnedSession(h.ds.session.sessionId)?.modelPin).toEqual(pin);
  });
});
