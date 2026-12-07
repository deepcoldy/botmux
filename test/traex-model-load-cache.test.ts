import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import {
  TraexModelLoadCache,
  TRAEX_MODEL_CATALOG_FRESH_TTL_MS,
  TRAEX_MODEL_CATALOG_STALE_TTL_MS,
  TRAEX_MODEL_LOAD_FRESH_TTL_MS,
  deserializeTraexModelLoadSnapshot,
  serializeTraexModelLoadSnapshot,
  traexExecutableFingerprint,
} from '../src/services/traex-model-load-cache.js';
import type { TraexModelLoadSnapshot } from '../src/services/traex-model-load.js';
import {
  TraexAutoModelController,
  TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT,
  TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS,
  TRAEX_AUTO_MODEL_MAX_PREFLIGHT_TIMEOUT_MS,
  TRAEX_AUTO_MODEL_MIN_PREFLIGHT_TIMEOUT_MS,
  traexAutoModelPreflightEnabled,
} from '../src/services/traex-auto-model.js';
import { traexCatalogConfigKey } from '../src/services/traex-model-pool-prune.js';
import { buildSessionChildEnv, botInjectedEnv } from '../src/core/env-policy.js';
import { activeSessionKey, sessionAnchorId } from '../src/core/types.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';
import { loadWorkerPoolClosure, loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { applyRespawnConfigPatch } from '../src/core/respawn-config-patch.js';
import { applySessionOwnerEnv } from '../src/utils/child-env.js';
import { protectedMcpRedactedEnvKeys } from '../src/core/protected-mcp-capabilities.js';
import {
  __testOnly_resetRestartCoordinator,
  requestSessionRestart,
} from '../src/core/worker-pool.js';
import * as botRegistry from '../src/bot-registry.js';
import * as sessionStore from '../src/services/session-store.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';

function makeSnapshot(load = 25, models = ['gpt-6.1-sol', 'gpt-5.6-sol']): TraexModelLoadSnapshot {
  return {
    loads: new Map(models.map((m, i) => [m, load + i * 10])),
    reasoningEfforts: new Map(models.map(m => [m, ['high', 'xhigh'] as const])),
    catalogModels: new Set(models),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tempDirs: string[] = [];
const caches: TraexModelLoadCache[] = [];

afterEach(() => {
  __testOnly_resetRestartCoordinator();
  for (const c of caches.splice(0)) c.dispose();
  for (const d of tempDirs.splice(0)) rmSync(d, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('TraexModelLoadCache', () => {
  it('round-trips serialized snapshots cleanly and isolates cached copies from caller mutation', () => {
    const snap = makeSnapshot(40);
    const wire = serializeTraexModelLoadSnapshot(snap);
    const decoded = deserializeTraexModelLoadSnapshot(wire);
    expect(decoded).not.toBeNull();
    expect(decoded!.loads.get('gpt-6.1-sol')).toBe(40);
    expect(decoded!.reasoningEfforts.get('gpt-6.1-sol')).toEqual(['high', 'xhigh']);
    expect(decoded!.catalogModels?.has('gpt-5.6-sol')).toBe(true);
    expect(deserializeTraexModelLoadSnapshot(null)).toBeNull();
    expect(deserializeTraexModelLoadSnapshot(undefined)).toBeNull();
  });

  it('reuses fresh catalog snapshots within TTL without re-invoking the reader', async () => {
    let nowMs = 1_000_000;
    const reader = vi.fn(async () => makeSnapshot(20));
    const cache = new TraexModelLoadCache({ now: () => nowMs, reader });
    caches.push(cache);

    const first = await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(first.source).toBe('live');
    expect(first.snapshot?.loads.get('gpt-6.1-sol')).toBe(20);
    expect(reader).toHaveBeenCalledOnce();

    // Mutate caller copy to prove cached state is isolated.
    first.snapshot?.loads.set('gpt-6.1-sol', 999);

    nowMs += TRAEX_MODEL_CATALOG_FRESH_TTL_MS - 1_000;
    const second = await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(second.source).toBe('fresh_cache');
    expect(second.snapshot?.loads.get('gpt-6.1-sol')).toBe(20);
    expect(reader).toHaveBeenCalledOnce();
  });

  it('serves stale catalog immediately while revalidating once in the background (SWR)', async () => {
    let nowMs = 1_000_000;
    const bgGate = deferred<TraexModelLoadSnapshot | null>();
    let call = 0;
    const reader = vi.fn(() => (++call === 1 ? Promise.resolve(makeSnapshot(15)) : bgGate.promise));
    const cache = new TraexModelLoadCache({ now: () => nowMs, reader });
    caches.push(cache);

    const first = await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(first.source).toBe('live');
    expect(reader).toHaveBeenCalledOnce();

    // Move into stale window (between 5m and 30m).
    nowMs += TRAEX_MODEL_CATALOG_FRESH_TTL_MS + 1_000;
    const stale1 = await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    const stale2 = await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(stale1.source).toBe('stale_cache');
    expect(stale2.source).toBe('stale_cache');
    expect(stale1.snapshot?.loads.get('gpt-6.1-sol')).toBe(15);
    // Background refresh is single-flight across repeated stale reads.
    expect(reader).toHaveBeenCalledTimes(2);

    bgGate.resolve(makeSnapshot(77));
    await bgGate.promise;
    await Promise.resolve();

    const refreshed = await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(refreshed.source).toBe('fresh_cache');
    expect(refreshed.snapshot?.loads.get('gpt-6.1-sol')).toBe(77);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('keeps the previous good snapshot when a background SWR refresh fails', async () => {
    let nowMs = 1_000_000;
    let call = 0;
    const bgUnavailable = vi.fn();
    const reader = vi.fn(async ({ onUnavailable }) => {
      if (++call === 1) return makeSnapshot(33);
      onUnavailable?.('upstream error');
      return null;
    });
    const cache = new TraexModelLoadCache({ now: () => nowMs, reader });
    caches.push(cache);

    await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    nowMs += TRAEX_MODEL_CATALOG_FRESH_TTL_MS + 1_000;
    const stale = await cache.read({
      cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex',
      onUnavailable: bgUnavailable,
    });
    expect(stale.source).toBe('stale_cache');
    await Promise.resolve();
    await Promise.resolve();
    expect(bgUnavailable).toHaveBeenCalledWith('upstream error');

    // Still within stale window: previous good snapshot was NOT clobbered by null.
    const next = await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(next.source).toBe('stale_cache');
    expect(next.snapshot?.loads.get('gpt-6.1-sol')).toBe(33);
  });

  it('blocks for a live read once the catalog exceeds stale TTL, and enforces short TTL for load purpose', async () => {
    let nowMs = 1_000_000;
    let seq = 0;
    const reader = vi.fn(async () => makeSnapshot(++seq * 10));
    const cache = new TraexModelLoadCache({ now: () => nowMs, reader });
    caches.push(cache);

    const first = await cache.read({ cacheKey: 'bot-a', purpose: 'load', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(first.source).toBe('live');

    // Within 15s load TTL: hits cache.
    nowMs += TRAEX_MODEL_LOAD_FRESH_TTL_MS - 500;
    const loadHit = await cache.read({ cacheKey: 'bot-a', purpose: 'load', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(loadHit.source).toBe('fresh_cache');
    expect(reader).toHaveBeenCalledOnce();

    // Past 15s load TTL: refreshes live even though catalog TTL (5m) hasn't expired.
    nowMs += 1_000;
    const loadMiss = await cache.read({ cacheKey: 'bot-a', purpose: 'load', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(loadMiss.source).toBe('live');
    expect(loadMiss.snapshot?.loads.get('gpt-6.1-sol')).toBe(20);
    expect(reader).toHaveBeenCalledTimes(2);

    // Past 30m stale catalog TTL: catalog read must block for live refresh.
    nowMs += TRAEX_MODEL_CATALOG_STALE_TTL_MS + 1_000;
    const expiredCatalog = await cache.read({ cacheKey: 'bot-a', purpose: 'catalog', timeoutMs: 8_000, cliBin: '/bin/traex' });
    expect(expiredCatalog.source).toBe('live');
    expect(expiredCatalog.snapshot?.loads.get('gpt-6.1-sol')).toBe(30);
    expect(reader).toHaveBeenCalledTimes(3);
  });

  it('coalesces concurrent sessions on the same key and isolates distinct keys', async () => {
    const gateA = deferred<TraexModelLoadSnapshot | null>();
    const gateB = deferred<TraexModelLoadSnapshot | null>();
    const reader = vi.fn(({ cwd }) => (cwd === '/a' ? gateA.promise : gateB.promise));
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);

    const p1 = cache.read({ cacheKey: 'key-a', purpose: 'catalog', timeoutMs: 20_000, cliBin: '/bin/traex', cwd: '/a' });
    const p2 = cache.read({ cacheKey: 'key-a', purpose: 'catalog', timeoutMs: 20_000, cliBin: '/bin/traex', cwd: '/a' });
    const p3 = cache.read({ cacheKey: 'key-a', purpose: 'load', timeoutMs: 20_000, cliBin: '/bin/traex', cwd: '/a' });
    const pOther = cache.read({ cacheKey: 'key-b', purpose: 'catalog', timeoutMs: 20_000, cliBin: '/bin/traex', cwd: '/b' });

    expect(reader).toHaveBeenCalledTimes(2);
    gateA.resolve(makeSnapshot(11));
    gateB.resolve(makeSnapshot(88));
    const [r1, r2, r3, rOther] = await Promise.all([p1, p2, p3, pOther]);
    expect([r1.source, r2.source, r3.source, rOther.source]).toEqual(['live', 'live', 'live', 'live']);
    expect(r1.snapshot?.loads.get('gpt-6.1-sol')).toBe(11);
    expect(r2.snapshot?.loads.get('gpt-6.1-sol')).toBe(11);
    expect(r3.snapshot?.loads.get('gpt-6.1-sol')).toBe(11);
    expect(rOther.snapshot?.loads.get('gpt-6.1-sol')).toBe(88);
  });

  it('isolates per-waiter timeouts and aborts, aborting the helper only when the last waiter leaves', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const gate = deferred<TraexModelLoadSnapshot | null>();
    const reader = vi.fn(({ signal }: { signal?: AbortSignal }) => {
      if (signal) signals.push(signal);
      return gate.promise;
    });
    const cache = new TraexModelLoadCache({ now: () => Date.now(), reader });
    caches.push(cache);

    // Waiter A has 8s budget; Waiter B joins with 20s budget.
    const shortWaiter = cache.read({ cacheKey: 'shared', purpose: 'load', timeoutMs: 8_000, cliBin: '/bin/traex' });
    const longWaiter = cache.read({ cacheKey: 'shared', purpose: 'load', timeoutMs: 20_000, cliBin: '/bin/traex' });
    expect(reader).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(8_000);
    const shortRes = await shortWaiter;
    expect(shortRes).toMatchObject({ snapshot: null, source: 'unavailable', unavailableReason: 'timed out after 8000ms' });
    // Helper must remain alive for Waiter B!
    expect(signals[0]!.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1_200);
    gate.resolve(makeSnapshot(42));
    const longRes = await longWaiter;
    expect(longRes.source).toBe('live');
    expect(longRes.snapshot?.loads.get('gpt-6.1-sol')).toBe(42);

    // Now test aborting the only two waiters cancels the helper immediately.
    const gate2 = deferred<TraexModelLoadSnapshot | null>();
    reader.mockImplementationOnce(({ signal }: { signal?: AbortSignal }) => {
      if (signal) signals.push(signal);
      return gate2.promise;
    });
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const w1 = cache.read({ cacheKey: 'cancel-me', purpose: 'load', timeoutMs: 20_000, cliBin: '/bin/traex', signal: ac1.signal });
    const w2 = cache.read({ cacheKey: 'cancel-me', purpose: 'load', timeoutMs: 20_000, cliBin: '/bin/traex', signal: ac2.signal });

    ac1.abort();
    expect((await w1).unavailableReason).toBe('aborted');
    expect(signals[1]!.aborted).toBe(false);

    ac2.abort();
    expect((await w2).unavailableReason).toBe('aborted');
    expect(signals[1]!.aborted).toBe(true);
    gate2.resolve(null);
  });

  it('starts a fresh read when a new request joins a flight whose helper was already aborted', async () => {
    // Generation rotation can deliver the old request's abort and the new
    // request's read in the same IPC batch: the last waiter leaves and aborts
    // the shared helper, but the aborted reader's settlement has not drained
    // yet, so the flight is still in the in-flight map. The new request must
    // not join the dying flight and inherit an abort failure.
    const gate1 = deferred<TraexModelLoadSnapshot | null>();
    const gate2 = deferred<TraexModelLoadSnapshot | null>();
    let call = 0;
    const reader = vi.fn(() => (++call === 1 ? gate1.promise : gate2.promise));
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);

    const ac1 = new AbortController();
    const w1 = cache.read({ cacheKey: 'cancel-join', purpose: 'load', timeoutMs: 20_000, cliBin: '/bin/traex', signal: ac1.signal });
    ac1.abort();
    await expect(w1).resolves.toMatchObject({ source: 'unavailable', unavailableReason: 'aborted' });

    const w2 = cache.read({ cacheKey: 'cancel-join', purpose: 'load', timeoutMs: 20_000, cliBin: '/bin/traex' });
    expect(reader).toHaveBeenCalledTimes(2);

    gate1.resolve(null);
    gate2.resolve(makeSnapshot(55));
    const r2 = await w2;
    expect(r2.source).toBe('live');
    expect(r2.snapshot?.loads.get('gpt-6.1-sol')).toBe(55);
  });

  it('does not let an aborted superseded flight overwrite a newer cached snapshot', async () => {
    const oldGate = deferred<TraexModelLoadSnapshot | null>();
    const newGate = deferred<TraexModelLoadSnapshot | null>();
    let call = 0;
    const reader = vi.fn(() => (++call === 1 ? oldGate.promise : newGate.promise));
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);

    const ac = new AbortController();
    const oldRead = cache.read({
      cacheKey: 'generation-race', purpose: 'catalog', timeoutMs: 20_000, cliBin: '/bin/traex', signal: ac.signal,
    });
    ac.abort();
    await oldRead;

    const newRead = cache.read({
      cacheKey: 'generation-race', purpose: 'catalog', timeoutMs: 20_000, cliBin: '/bin/traex',
    });
    newGate.resolve(makeSnapshot(80));
    await expect(newRead).resolves.toMatchObject({ source: 'live' });

    // A reader is allowed to settle after abort. Its obsolete result must not
    // replace the newer generation's cache entry with a fresh timestamp.
    oldGate.resolve(makeSnapshot(10));
    await oldGate.promise;
    await Promise.resolve();
    await Promise.resolve();

    const cached = await cache.read({
      cacheKey: 'generation-race', purpose: 'catalog', timeoutMs: 20_000, cliBin: '/bin/traex',
    });
    expect(cached.source).toBe('fresh_cache');
    expect(cached.snapshot?.loads.get('gpt-6.1-sol')).toBe(80);
  });

  it('never caches empty or failed snapshots and evicts LRU entries above maxEntries', async () => {
    const reader = vi.fn(async ({ cwd }) => {
      if (cwd === '/empty') return { loads: new Map(), reasoningEfforts: new Map(), catalogModels: new Set<string>() };
      if (cwd === '/null') return null;
      return makeSnapshot(10);
    });
    const cache = new TraexModelLoadCache({ maxEntries: 2, reader });
    caches.push(cache);

    await cache.read({ cacheKey: 'empty', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/empty' });
    await cache.read({ cacheKey: 'empty', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/empty' });
    expect(reader).toHaveBeenCalledTimes(2);

    await cache.read({ cacheKey: 'null', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/null' });
    await cache.read({ cacheKey: 'null', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/null' });
    expect(reader).toHaveBeenCalledTimes(4);

    // LRU cap = 2: insert k1, k2, touch k1, insert k3 -> k2 evicted, k1 retained.
    await cache.read({ cacheKey: 'k1', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/ok' });
    await cache.read({ cacheKey: 'k2', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/ok' });
    await cache.read({ cacheKey: 'k1', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/ok' });
    await cache.read({ cacheKey: 'k3', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/ok' });
    expect(reader).toHaveBeenCalledTimes(7);

    const k1Hit = await cache.read({ cacheKey: 'k1', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/ok' });
    expect(k1Hit.source).toBe('fresh_cache');
    const k2Miss = await cache.read({ cacheKey: 'k2', purpose: 'catalog', timeoutMs: 5_000, cliBin: '/bin/traex', cwd: '/ok' });
    expect(k2Miss.source).toBe('live');
  });

  it('fingerprints executable binary changes and fails soft for missing binaries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'traex-fp-'));
    tempDirs.push(dir);
    const bin = join(dir, 'traex');
    writeFileSync(bin, 'v1');
    const fp1 = traexExecutableFingerprint(bin);
    writeFileSync(bin, 'v2-longer-binary');
    const fp2 = traexExecutableFingerprint(bin);
    expect(fp1).not.toBe(fp2);
    expect(traexExecutableFingerprint(join(dir, 'missing'))).toContain(':unstat');
  });
});

describe('Worker <-> Host TraeX model load cache IPC boundary', () => {
  function hostEndpoint(options: {
    cache: TraexModelLoadCache;
    sessionId: string;
    cliId?: string;
    adoptMode?: boolean;
    wrapperCli?: string;
    envFingerprint?: string;
    botAppId?: string;
    botEnv?: Record<string, string>;
    ownerOpenId?: string;
    daemonEnv?: NodeJS.ProcessEnv;
    cliPathOverride?: string;
    workingDir?: string;
    protectedRedactEnv?: string[];
  }) {
    const botAppId = options.botAppId ?? 'cli_cache_test';
    const botCfg: Record<string, any> = {
      larkAppId: botAppId,
      larkAppSecret: 'synthetic',
      cliId: options.cliId ?? 'traex',
      cliPathOverride: options.cliPathOverride ?? '/synthetic/traex',
      env: options.botEnv,
    };
    const worker: any = { connected: true, send: vi.fn() };
    const ds: any = {
      larkAppId: botAppId,
      chatId: 'oc_cache',
      rootMessageId: `om_${options.sessionId}`,
      workingDir: options.workingDir ?? '/synthetic/work',
      worker,
      workerGeneration: 1,
      initConfig: {
        cliId: options.cliId ?? 'traex',
        cliPathOverride: options.cliPathOverride ?? '/synthetic/traex',
        workingDir: options.workingDir ?? '/synthetic/work',
        env: options.botEnv,
        envFingerprint: options.envFingerprint ?? 'fp-1',
        ownerOpenId: options.ownerOpenId,
        protectedMcpPolicy: options.protectedRedactEnv ? { redactEnv: options.protectedRedactEnv } : undefined,
        adoptMode: options.adoptMode,
        wrapperCli: options.wrapperCli,
        traexModelLoadCache: true as const,
      },
      session: {
        sessionId: options.sessionId,
        rootMessageId: `om_${options.sessionId}`,
        larkAppId: botAppId,
        status: 'active',
        workerGeneration: 1,
      },
    };
    const pruneSpy = vi.fn(async (input: any) => ({
      status: input.isCurrent() ? 'unchanged' : 'superseded', removedModels: [] as string[],
    }));
    const scope: Record<string, any> = {
      ds, worker, workerGeneration: 1, botCfg, t: `cache:${options.sessionId}`,
      handlerSession: ds.session, handlerAnchor: sessionAnchorId(ds), handlerLarkAppId: ds.larkAppId,
      activeSessionsRegistry: new Map([[activeSessionKey(ds), ds]]),
      activeSessionKey, sessionAnchorId,
      traexCatalogContextKey: traexCatalogConfigKey(botCfg),
      traexCatalogConfigKey,
      traexExecutableFingerprint,
      traexModelLoadCache: options.cache,
      serializeTraexModelLoadSnapshot,
      pendingTraexLoadReadAborts: new Map<string, AbortController>(),
      TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS,
      TRAEX_AUTO_MODEL_MIN_PREFLIGHT_TIMEOUT_MS,
      TRAEX_AUTO_MODEL_MAX_PREFLIGHT_TIMEOUT_MS,
      createCliAdapterSync: (_id: string, override?: string) => ({ resolvedBin: override ?? options.cliPathOverride ?? '/synthetic/traex' }),
      isAbsolute,
      resolve,
      realpathSync,
      protectedMcpRedactedEnvKeys,
      pruneSavedTraexModelPool: pruneSpy,
      buildSessionChildEnv,
      botInjectedEnv,
      applySessionOwnerEnv,
      process: { env: options.daemonEnv ?? {} },
      getBot: () => ({ config: botCfg }),
      isRemoteBackendSession: () => false,
      logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    };
    scope.sessionCliId = loadWorkerPoolFunction('sessionCliId', scope);
    scope.ownsWorkerSession = loadWorkerPoolClosure('ownsWorkerSession', scope);
    scope.traexModelReadContext = loadWorkerPoolClosure('traexModelReadContext', scope);
    scope.handleLegacyWorkerMessage = loadWorkerPoolClosure('handleLegacyWorkerMessage', scope);
    const handle = loadWorkerPoolClosure<(msg: any) => Promise<void>>('handleWorkerMessage', scope);
    return { ds, worker, scope, handle, pruneSpy };
  }

  function makeWorkerSide(host: ReturnType<typeof hostEndpoint>, preflightLoadCheck: boolean) {
    const controller = new TraexAutoModelController({
      enabled: true,
      models: ['gpt-6.1-sol', 'gpt-5.6-sol'],
      queueTimeoutMs: 30_000,
      preflightLoadCheck,
      preflightTimeoutMs: 20_000,
    });
    const cfg: any = {
      cliId: 'traex',
      model: 'gpt-6.1-sol',
      workingDir: '/synthetic/work',
      prompt: 'triage alert',
      turnId: 'om_turn',
      traexAutoModel: controller.config,
      traexModelLoadCache: true as const,
    };
    const sentToHost: any[] = [];
    let reqSeq = 0;
    let onPruneResult = (_msg: any) => {};
    const scope: Record<string, any> = {
      traexAutoModelController: controller,
      lastInitConfig: cfg,
      pendingMessages: [],
      pendingTraexModelLoadReads: new Map<string, any>(),
      pendingTraexModelPoolPrunes: new Map<string, any>(),
      cliSpawnGeneration: 1,
      cliAdapter: { resolvedBin: '/synthetic/traex' },
      traexAutoModelRuntimeEligible: () => true,
      traexAutoModelPreflightEnabled,
      TRAEX_AUTO_MODEL_DEFAULT_PREFLIGHT_TIMEOUT_MS,
      TRAEX_AUTO_MODEL_DEFAULT_OVERLOAD_THRESHOLD_PERCENT,
      CliSpawnSupersededError: class extends Error {},
      randomUUID: () => `req-${host.ds.session.sessionId}-${++reqSeq}`,
      process: {
        env: {},
        send: vi.fn((msg: any) => {
          sentToHost.push(msg);
          if (msg.type === 'traex_model_pool_prune') {
            onPruneResult({ type: 'traex_model_pool_prune_result', requestId: msg.requestId,
              result: { status: 'superseded', removedModels: [] } });
            return;
          }
          void host.handle(msg);
        }),
      },
      readTraexModelLoadSnapshot: vi.fn(),
      buildSessionChildEnv,
      botInjectedEnv,
      rememberTraexModelLoadSnapshot: vi.fn(),
      logTraexPreflightDecision: vi.fn(),
      notifyTraexPreflightDecision: vi.fn(),
      applyTraexAutoModelSettings: vi.fn((target: any, _c: any, model: string) => { target.model = model; }),
      send: vi.fn(),
      t: (key: string) => key,
      log: vi.fn(),
    };
    const onResult = loadWorkerMessageHandler('traex_model_load_result', scope);
    onPruneResult = loadWorkerMessageHandler('traex_model_pool_prune_result', scope);
    host.worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'traex_model_load_result') onResult(msg);
    });
    const preflight = loadWorkerFunction<any>('preflightTraexAutoModelBeforeSpawn', scope);
    return { scope, cfg, sentToHost, run: () => preflight(cfg, { spawnGeneration: 1, willReattachPersistent: false }) };
  }

  it('coalesces two sibling sessions through real worker + host IPC and reuses fresh catalog cache', async () => {
    const gate = deferred<TraexModelLoadSnapshot | null>();
    const reader = vi.fn(() => gate.promise);
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);

    const h1 = hostEndpoint({ cache, sessionId: 'sess-1' });
    const h2 = hostEndpoint({ cache, sessionId: 'sess-2' });

    const w1 = makeWorkerSide(h1, false);
    const w2 = makeWorkerSide(h2, false);

    // Launch both sibling alert sessions concurrently before the first read finishes.
    const r1 = w1.run();
    const r2 = w2.run();

    expect(w1.sentToHost).toEqual([expect.objectContaining({ type: 'traex_model_load_read', purpose: 'catalog', timeoutMs: 20_000 })]);
    expect(w2.sentToHost).toEqual([expect.objectContaining({ type: 'traex_model_load_read', purpose: 'catalog', timeoutMs: 20_000 })]);
    // Worker never invoked local reader directly when host cache capability is advertised.
    expect(w1.scope.readTraexModelLoadSnapshot).not.toHaveBeenCalled();
    expect(w2.scope.readTraexModelLoadSnapshot).not.toHaveBeenCalled();
    // Both sibling sessions share ONE underlying helper process on the host!
    expect(reader).toHaveBeenCalledOnce();

    gate.resolve(makeSnapshot(15));
    await Promise.all([r1, r2]);

    // A third session starting right after hits fresh_cache with 0 helper launches.
    const h3 = hostEndpoint({ cache, sessionId: 'sess-3' });
    const w3 = makeWorkerSide(h3, false);
    await w3.run();
    expect(reader).toHaveBeenCalledOnce();
    expect(h3.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result',
      source: 'fresh_cache',
    }));

    // Preflight-enabled session requests purpose='load' (not 'catalog').
    const h4 = hostEndpoint({ cache, sessionId: 'sess-4' });
    const w4 = makeWorkerSide(h4, true);
    await w4.run();
    expect(w4.sentToHost).toEqual([expect.objectContaining({ type: 'traex_model_load_read', purpose: 'load', timeoutMs: 20_000 })]);
  });

  it('uses stale catalogs for fail-open launch but never for durable model pruning', async () => {
    let nowMs = 1_000_000;
    const background = deferred<TraexModelLoadSnapshot | null>();
    let reads = 0;
    const reader = vi.fn(() => (++reads === 1
      ? Promise.resolve(makeSnapshot(20, ['gpt-6.1-sol']))
      : background.promise));
    const cache = new TraexModelLoadCache({ now: () => nowMs, reader });
    caches.push(cache);
    // Seed through the real host handler so the following Worker launch sees
    // exactly the same derived cache entry.
    const seedHost = hostEndpoint({ cache, sessionId: 'stale-seed' });
    await seedHost.handle({ type: 'traex_model_load_read', requestId: 'stale-seed-read', purpose: 'catalog', timeoutMs: 20_000 });
    await vi.waitFor(() => expect(seedHost.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', requestId: 'stale-seed-read', source: 'live',
    })));
    expect(reader).toHaveBeenCalledOnce();

    nowMs += TRAEX_MODEL_CATALOG_FRESH_TTL_MS + 1_000;
    const staleHost = hostEndpoint({ cache, sessionId: 'stale-launch' });
    const staleWorker = makeWorkerSide(staleHost, false);
    await staleWorker.run();
    expect(staleHost.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', source: 'stale_cache',
    }));
    expect(staleWorker.sentToHost.some(msg => msg.type === 'traex_model_pool_prune')).toBe(false);

    // Once the background live read completes, its fresh result remains eligible
    // for the ordinary authoritative reconciliation path.
    background.resolve(makeSnapshot(25, ['gpt-6.1-sol']));
    await background.promise;
    await Promise.resolve();
    await Promise.resolve();
    const freshHost = hostEndpoint({ cache, sessionId: 'fresh-after-stale' });
    const freshWorker = makeWorkerSide(freshHost, false);
    await expect(freshWorker.run()).rejects.toThrow();
    expect(freshWorker.sentToHost.some(msg => msg.type === 'traex_model_pool_prune')).toBe(true);
    const prune = freshWorker.sentToHost.find(msg => msg.type === 'traex_model_pool_prune');
    expect(prune).toMatchObject({
      expectedReadContextKey: expect.any(String), readCliBin: '/synthetic/traex',
    });
  });

  it('rejects ineligible workers, clamps timeout, and propagates worker generation abort to host', async () => {
    const signals: AbortSignal[] = [];
    const gate = deferred<TraexModelLoadSnapshot | null>();
    const reader = vi.fn(({ signal }: { signal?: AbortSignal }) => {
      if (signal) signals.push(signal);
      return gate.promise;
    });
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);
    const readSpy = vi.spyOn(cache, 'read');

    // Ineligible adopt worker gets immediate unavailable without invoking reader.
    const adoptHost = hostEndpoint({ cache, sessionId: 'adopt-1', adoptMode: true });
    await adoptHost.handle({ type: 'traex_model_load_read', requestId: 'r-adopt', purpose: 'catalog', timeoutMs: 20_000 });
    expect(reader).not.toHaveBeenCalled();
    expect(adoptHost.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', requestId: 'r-adopt', snapshot: null, unavailableReason: 'not_eligible',
    }));

    // Eligible worker starts a host read, then generation rotates -> sends traex_model_load_abort -> host aborts helper.
    const liveHost = hostEndpoint({ cache, sessionId: 'abort-1' });
    const pendingTraexModelLoadReads = new Map<string, any>();
    const sent: any[] = [];
    let seq = 0;
    const scope: Record<string, any> = {
      cliAdapter: { resolvedBin: '/synthetic/traex' },
      cliSpawnGeneration: 1,
      lastInitConfig: { workingDir: '/synthetic/work', traexModelLoadCache: true as const },
      pendingTraexModelLoadReads,
      randomUUID: () => `req-${++seq}`,
      process: {
        env: {},
        send: vi.fn((msg: any) => {
          sent.push(msg);
          void liveHost.handle(msg);
        }),
      },
      readTraexModelLoadSnapshot: vi.fn(),
      buildSessionChildEnv,
      botInjectedEnv,
      log: vi.fn(),
    };
    const current = loadWorkerFunction<(timeoutMs: number, cfg?: any, purpose?: any) => Promise<TraexModelLoadSnapshot | null>>(
      'currentTraexLoadSnapshot', scope,
    );
    const first = current(999_999, scope.lastInitConfig, 'catalog');
    expect(reader).toHaveBeenCalledOnce();
    expect(signals[0]!.aborted).toBe(false);
    // The host clamps the worker-supplied timeout into the supported range.
    expect(readSpy.mock.calls[0]?.[0]?.timeoutMs).toBe(TRAEX_AUTO_MODEL_MAX_PREFLIGHT_TIMEOUT_MS);

    // Rotating generation aborts the first request via IPC.
    scope.cliSpawnGeneration = 2;
    const second = current(8_000, scope.lastInitConfig, 'load');
    expect(sent).toContainEqual({ type: 'traex_model_load_abort', requestId: 'req-1' });
    expect(await first).toBeNull();
    // Since no other waiter remained on req-1, host aborted the first helper!
    // Wait: second started a new flight on the same key right after abort.
    expect(signals[0]!.aborted).toBe(true);
    gate.resolve(null);
    await second;

    // Lower bound: a sub-100ms worker timeout is clamped up to MIN.
    await liveHost.handle({ type: 'traex_model_load_read', requestId: 'r-low', purpose: 'catalog', timeoutMs: 1 });
    expect(readSpy.mock.calls.at(-1)?.[0]?.timeoutMs).toBe(TRAEX_AUTO_MODEL_MIN_PREFLIGHT_TIMEOUT_MS);
  });

  it('isolates host cache across different envFingerprints / bot envs and enforces worker safety timeout when host stalls', async () => {
    const reader = vi.fn(async ({ env }: { env?: NodeJS.ProcessEnv }) => (
      makeSnapshot(env?.TRAEX_PROFILE === 'b' ? 80 : 10)
    ));
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);

    const hA = hostEndpoint({ cache, sessionId: 'env-a', envFingerprint: 'fp-a', botEnv: { TRAEX_PROFILE: 'a' } });
    const hB = hostEndpoint({ cache, sessionId: 'env-b', envFingerprint: 'fp-b', botEnv: { TRAEX_PROFILE: 'b' } });

    await hA.handle({ type: 'traex_model_load_read', requestId: 'ra', purpose: 'catalog', timeoutMs: 20_000 });
    await hB.handle({ type: 'traex_model_load_read', requestId: 'rb', purpose: 'catalog', timeoutMs: 20_000 });
    await vi.waitFor(() => expect(hA.worker.send).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(hB.worker.send).toHaveBeenCalledOnce());
    expect(reader).toHaveBeenCalledTimes(2);
    expect(hA.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'ra', source: 'live',
      snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 10]]) }),
    }));
    expect(hB.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'rb', source: 'live',
      snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 80]]) }),
    }));

    // Worker safety timeout when host never responds.
    vi.useFakeTimers();
    const sent: any[] = [];
    const scope: Record<string, any> = {
      cliAdapter: { resolvedBin: '/synthetic/traex' },
      cliSpawnGeneration: 1,
      lastInitConfig: { workingDir: '/synthetic/work', traexModelLoadCache: true as const },
      pendingTraexModelLoadReads: new Map<string, any>(),
      randomUUID: () => 'req-stall',
      process: { env: {}, send: vi.fn((msg: any) => sent.push(msg)) },
      readTraexModelLoadSnapshot: vi.fn(),
      buildSessionChildEnv,
      botInjectedEnv,
      log: vi.fn(),
    };
    const current = loadWorkerFunction<(timeoutMs: number, cfg?: any, purpose?: any) => Promise<TraexModelLoadSnapshot | null>>(
      'currentTraexLoadSnapshot', scope,
    );
    const stalled = current(5_000, scope.lastInitConfig, 'load');
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await stalled).toBeNull();
    expect(sent).toContainEqual({ type: 'traex_model_load_abort', requestId: 'req-stall' });
    expect(scope.log).toHaveBeenCalledWith(expect.stringContaining('timed out after 5000ms'));
  });

  it('pins the authenticated owner after env merges and isolates shared cache entries by owner', async () => {
    const reader = vi.fn(async ({ env }: { env?: NodeJS.ProcessEnv }) => makeSnapshot(
      env?.BOTMUX_OWNER_OPEN_ID === 'ou_a' ? 10 : env?.BOTMUX_OWNER_OPEN_ID === 'ou_b' ? 80 : 30,
    ));
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);
    const common = { cache, envFingerprint: 'fp-shared', botEnv: { TRAEX_PROFILE: 'shared' } } as const;
    const hostA = hostEndpoint({ ...common, sessionId: 'owner-a', ownerOpenId: 'ou_a' });
    const hostB = hostEndpoint({ ...common, sessionId: 'owner-b', ownerOpenId: 'ou_b' });

    await hostA.handle({ type: 'traex_model_load_read', requestId: 'owner-a-read', purpose: 'catalog', timeoutMs: 20_000 });
    await hostB.handle({ type: 'traex_model_load_read', requestId: 'owner-b-read', purpose: 'catalog', timeoutMs: 20_000 });
    await vi.waitFor(() => expect(hostB.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', requestId: 'owner-b-read', source: 'live',
      snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 80]]) }),
    })));
    expect(reader).toHaveBeenCalledTimes(2);
    expect(reader.mock.calls.map(([input]) => [
      input.env?.BOTMUX_OWNER_OPEN_ID, input.env?.__OWNER_OPEN_ID,
    ])).toEqual([['ou_a', 'ou_a'], ['ou_b', 'ou_b']]);

    // An ownerless session must not inherit whichever owner happened to launch
    // the Daemon, and it must not reuse either owner's cached catalog.
    const ownerless = hostEndpoint({
      ...common, sessionId: 'ownerless', daemonEnv: {
        BOTMUX_OWNER_OPEN_ID: 'ou_stale', __OWNER_OPEN_ID: 'ou_stale',
      },
    });
    await ownerless.handle({ type: 'traex_model_load_read', requestId: 'ownerless-read', purpose: 'catalog', timeoutMs: 20_000 });
    await vi.waitFor(() => expect(reader).toHaveBeenCalledTimes(3));
    const ownerlessEnv = reader.mock.calls.at(-1)?.[0].env;
    expect(ownerlessEnv?.BOTMUX_OWNER_OPEN_ID).toBeUndefined();
    expect(ownerlessEnv?.__OWNER_OPEN_ID).toBeUndefined();
  });

  it('keeps legacy relative launchers on the original worker-local reader', async () => {
    const cliAdapter = createTraexAdapter('./vendorTraex');
    const localSnapshot = makeSnapshot(45);
    const localReader = vi.fn(async () => localSnapshot);
    const scope: Record<string, any> = {
      cliAdapter,
      cliSpawnGeneration: 1,
      lastInitConfig: { workingDir: '/synthetic/work', traexModelLoadCache: true as const },
      pendingTraexModelLoadReads: new Map<string, any>(),
      randomUUID: () => 'relative-launcher',
      process: { env: {}, send: vi.fn(() => { throw new Error('host must not be called'); }) },
      readTraexModelLoadSnapshot: localReader,
      buildSessionChildEnv,
      botInjectedEnv,
      log: vi.fn(),
    };
    const current = loadWorkerFunction<(timeout: number) => Promise<TraexModelLoadSnapshot | null>>(
      'currentTraexLoadSnapshot', scope,
    );

    await expect(current(8_000)).resolves.toBe(localSnapshot);
    expect(cliAdapter.resolvedBin).toBe('./vendorTraex');
    expect(localReader).toHaveBeenCalledWith(expect.objectContaining({
      cliBin: './vendorTraex', cwd: '/synthetic/work',
    }));
    expect(scope.process.send).not.toHaveBeenCalled();
  });

  it('uses the gate-selected executable rather than re-resolving the configured install', async () => {
    const reader = vi.fn(async ({ cliBin }: { cliBin: string }) => (
      makeSnapshot(cliBin === '/runtime/lease-snapshot-v1' ? 80 : 10)
    ));
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);
    const host = hostEndpoint({ cache, sessionId: 'gated-bin', cliPathOverride: '/configured/current' });
    const worker = makeWorkerSide(host, false);
    worker.scope.cliAdapter.resolvedBin = '/runtime/lease-snapshot-v1';

    await worker.run();

    expect(worker.sentToHost[0]).toMatchObject({
      type: 'traex_model_load_read', cliBin: '/runtime/lease-snapshot-v1',
    });
    expect(reader).toHaveBeenCalledWith(expect.objectContaining({ cliBin: '/runtime/lease-snapshot-v1' }));
    expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', source: 'live',
      snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 80]]) }),
    }));
  });

  it('isolates shared cache entries by protected redaction and normalized cwd', async () => {
    const reader = vi.fn(async ({ env, cwd }: { env?: NodeJS.ProcessEnv; cwd?: string }) => {
      if (cwd === '/synthetic/work-b') return makeSnapshot(90);
      return makeSnapshot(env?.TRAEX_PROFILE ? 10 : 80);
    });
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);
    const common = {
      cache, envFingerprint: 'fp-shared', botEnv: { TRAEX_PROFILE: 'account-a' },
    } as const;
    const unredacted = hostEndpoint({ ...common, sessionId: 'redaction-a' });
    const redacted = hostEndpoint({
      ...common, sessionId: 'redaction-b', protectedRedactEnv: ['TRAEX_PROFILE'],
    });
    const otherCwd = hostEndpoint({
      ...common, sessionId: 'cwd-b', workingDir: '/synthetic/other/../work-b',
    });

    await unredacted.handle({ type: 'traex_model_load_read', requestId: 'redaction-a-read', purpose: 'catalog', timeoutMs: 20_000 });
    await redacted.handle({ type: 'traex_model_load_read', requestId: 'redaction-b-read', purpose: 'catalog', timeoutMs: 20_000 });
    await otherCwd.handle({ type: 'traex_model_load_read', requestId: 'cwd-b-read', purpose: 'catalog', timeoutMs: 20_000 });

    await vi.waitFor(() => expect(otherCwd.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', requestId: 'cwd-b-read', source: 'live',
      snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 90]]) }),
    })));
    expect(reader).toHaveBeenCalledTimes(3);
    expect(reader.mock.calls.map(([input]) => [input.env?.TRAEX_PROFILE, input.cwd])).toEqual([
      ['account-a', '/synthetic/work'],
      [undefined, '/synthetic/work'],
      ['account-a', '/synthetic/work-b'],
    ]);
  });

  it('invalidates cache and prune context when a cwd symlink is retargeted in place', async () => {
    const root = mkdtempSync(join(tmpdir(), 'traex-cwd-retarget-'));
    tempDirs.push(root);
    const dirA = join(root, 'a');
    const dirB = join(root, 'b');
    const current = join(root, 'current');
    mkdirSync(dirA);
    mkdirSync(dirB);
    symlinkSync(dirA, current, 'dir');
    const reader = vi.fn(async ({ cwd }: { cwd?: string }) => (
      makeSnapshot(cwd && realpathSync(cwd) === realpathSync(dirB) ? 80 : 10)
    ));
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);
    const host = hostEndpoint({ cache, sessionId: 'cwd-retarget', workingDir: current });

    await host.handle({ type: 'traex_model_load_read', requestId: 'cwd-a-read', purpose: 'catalog', timeoutMs: 20_000 });
    await vi.waitFor(() => expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', requestId: 'cwd-a-read', source: 'live',
    })));
    const oldReadContextKey = host.worker.send.mock.calls
      .map(([message]) => message)
      .find(message => message.requestId === 'cwd-a-read')?.readContextKey;

    unlinkSync(current);
    symlinkSync(dirB, current, 'dir');
    await host.handle({ type: 'traex_model_load_read', requestId: 'cwd-b-read', purpose: 'catalog', timeoutMs: 20_000 });
    await vi.waitFor(() => expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', requestId: 'cwd-b-read', source: 'live',
      snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 80]]) }),
    })));
    expect(reader).toHaveBeenCalledTimes(2);

    await host.handle({
      type: 'traex_model_pool_prune', requestId: 'cwd-retarget-prune',
      expectedPolicyKey: 'policy', availableModels: ['gpt-6.1-sol'],
      expectedReadContextKey: oldReadContextKey, readCliBin: '/synthetic/traex',
    });
    await expect(host.pruneSpy.mock.results[0]!.value).resolves.toMatchObject({ status: 'superseded' });
  });

  it('contains IPC reply failures without an unhandled rejection or a second send', async () => {
    const cache = new TraexModelLoadCache({ reader: async () => makeSnapshot(10) });
    caches.push(cache);
    const host = hostEndpoint({ cache, sessionId: 'closed-reply' });
    host.worker.send.mockImplementation(() => { throw new Error('ERR_IPC_CHANNEL_CLOSED'); });
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    process.on('unhandledRejection', onUnhandled);
    try {
      await host.handle({ type: 'traex_model_load_read', requestId: 'closed-reply-read', purpose: 'catalog', timeoutMs: 20_000 });
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));
      expect(host.worker.send).toHaveBeenCalledOnce();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('reads with the environment and fingerprint carried by a live-worker restart', async () => {
    const reader = vi.fn(async ({ env }: { env?: NodeJS.ProcessEnv }) => (
      makeSnapshot(env?.TRAEX_PROFILE === 'new-account' ? 80 : 10)
    ));
    const cache = new TraexModelLoadCache({ reader });
    caches.push(cache);
    const readSpy = vi.spyOn(cache, 'read');
    const host = hostEndpoint({
      cache, sessionId: 'restart-env', envFingerprint: 'fp-old',
      botEnv: { TRAEX_PROFILE: 'old-account' },
    });
    await host.handle({
      type: 'traex_model_load_read', requestId: 'before-restart', purpose: 'catalog', timeoutMs: 20_000,
    });
    await vi.waitFor(() => expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', requestId: 'before-restart', source: 'live',
    })));
    const oldReadContextKey = host.worker.send.mock.calls
      .map(([message]) => message)
      .find(message => message.requestId === 'before-restart')?.readContextKey;
    expect(typeof oldReadContextKey).toBe('string');
    const traexAutoModel = { enabled: true as const, models: ['gpt-6.1-sol'] };
    Object.assign(host.scope.botCfg, {
      model: 'auto', traexAutoModel, env: { TRAEX_PROFILE: 'new-account' }, envUnset: ['OLD_ENDPOINT'],
    });
    Object.assign(host.ds.session, { cliId: 'traex', model: 'gpt-6.1-sol' });
    Object.assign(host.ds.initConfig, { model: 'gpt-6.1-sol', traexAutoModel });
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: host.scope.botCfg } as any);

    const workerInit = structuredClone(host.ds.initConfig);
    host.worker.send.mockImplementation((msg: any) => {
      if (msg.type === 'restart') {
        applyRespawnConfigPatch(workerInit, { ...msg, workingDir: msg.updateWorkingDir });
      }
    });
    const restart = requestSessionRestart(host.ds, { source: 'slash', notify: vi.fn() }, {
      updateWorkingDir: '/synthetic/new-work',
    });
    expect(restart?.startFailure).toBeUndefined();
    expect(workerInit.env).toEqual({ TRAEX_PROFILE: 'new-account' });
    expect(workerInit.workingDir).toBe('/synthetic/new-work');

    await host.handle({
      type: 'traex_model_load_read', requestId: 'after-restart', purpose: 'catalog', timeoutMs: 20_000,
    });
    await vi.waitFor(() => expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'traex_model_load_result', requestId: 'after-restart', source: 'live',
      snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 80]]) }),
    })));

    const hostRead = readSpy.mock.calls.at(-1)?.[0];
    expect(hostRead?.env?.TRAEX_PROFILE).toBe('new-account');
    expect(hostRead?.env?.OLD_ENDPOINT).toBeUndefined();
    expect(hostRead?.cwd).toBe('/synthetic/new-work');
    const keyParts = hostRead?.cacheKey.split('\0');
    expect(keyParts?.[2]).toBe(workerInit.envFingerprint);
    expect(keyParts?.[3]).toBe('');
    expect(keyParts?.at(-1)).toBe('/synthetic/new-work');
    expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
      requestId: 'after-restart', readContextKey: hostRead?.cacheKey,
    }));

    await host.handle({
      type: 'traex_model_pool_prune', requestId: 'stale-context-prune',
      expectedPolicyKey: 'policy', availableModels: ['gpt-6.1-sol'],
      expectedReadContextKey: oldReadContextKey, readCliBin: '/synthetic/traex',
    });
    expect(host.pruneSpy).toHaveBeenCalledOnce();
    await expect(host.pruneSpy.mock.results[0]!.value).resolves.toMatchObject({ status: 'superseded' });
  });

  it('mirrors live restart env tri-state into ds.initConfig so host cache derives updated env and fingerprint', async () => {
    const prevDrop = process.env.TRAEX_LEGACY_FLAG;
    process.env.TRAEX_LEGACY_FLAG = 'present-in-daemon';
    try {
      const seenEnvs: Array<{ profile?: string; dropped?: string }> = [];
      const reader = vi.fn(async ({ env }: { env?: NodeJS.ProcessEnv }) => {
        seenEnvs.push({ profile: env?.TRAEX_PROFILE, dropped: env?.TRAEX_LEGACY_FLAG });
        if (env?.TRAEX_PROFILE === 'b') return makeSnapshot(80);
        if (env?.TRAEX_PROFILE === 'a') return makeSnapshot(10);
        return makeSnapshot(45);
      });
      const cache = new TraexModelLoadCache({ reader });
      caches.push(cache);

      const host = hostEndpoint({
        cache,
        sessionId: 'restart-env-sync',
        envFingerprint: 'fp-initial-a',
        botEnv: { TRAEX_PROFILE: 'a' },
        daemonEnv: process.env,
      });
      host.ds.worker.killed = false;

      const liveBotConfig: any = {
        larkAppId: 'app_test',
        cliId: 'traex',
        model: 'auto',
        env: { TRAEX_PROFILE: 'b' },
        envUnset: ['TRAEX_LEGACY_FLAG'],
        traexAutoModel: { enabled: true, models: ['gpt-6.1-sol', 'gpt-5.6-sol'], queueTimeoutMs: 30_000 },
      };
      const getBotSpy = vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: liveBotConfig } as any);
      vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});

      await host.handle({ type: 'traex_model_load_read', requestId: 'r-before', purpose: 'catalog', timeoutMs: 20_000 });
      await vi.waitFor(() => expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
        requestId: 'r-before', source: 'live',
        snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 10]]) }),
      })));
      expect(seenEnvs).toEqual([{ profile: 'a', dropped: 'present-in-daemon' }]);

      __testOnly_resetRestartCoordinator();
      requestSessionRestart(host.ds, { source: 'slash', notify: vi.fn(async () => {}) } as any);
      expect(host.ds.initConfig.env).toEqual({ TRAEX_PROFILE: 'b' });
      expect(host.ds.initConfig.envUnset).toEqual(['TRAEX_LEGACY_FLAG']);
      const fpAfterB = host.ds.initConfig.envFingerprint;
      expect(fpAfterB).toBeTruthy();
      expect(fpAfterB).not.toBe('fp-initial-a');

      await host.handle({ type: 'traex_model_load_read', requestId: 'r-after-b', purpose: 'catalog', timeoutMs: 20_000 });
      await vi.waitFor(() => expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
        requestId: 'r-after-b', source: 'live',
        snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 80]]) }),
      })));
      expect(seenEnvs.at(-1)).toEqual({ profile: 'b', dropped: undefined });

      liveBotConfig.env = undefined;
      liveBotConfig.envUnset = undefined;
      __testOnly_resetRestartCoordinator();
      requestSessionRestart(host.ds, { source: 'slash', notify: vi.fn(async () => {}) } as any);
      expect(host.ds.initConfig.env).toBeUndefined();
      expect(host.ds.initConfig.envUnset).toBeUndefined();
      const fpAfterClear = host.ds.initConfig.envFingerprint;
      expect(fpAfterClear).toBeTruthy();
      expect(fpAfterClear).not.toBe(fpAfterB);

      await host.handle({ type: 'traex_model_load_read', requestId: 'r-after-clear', purpose: 'catalog', timeoutMs: 20_000 });
      await vi.waitFor(() => expect(host.worker.send).toHaveBeenCalledWith(expect.objectContaining({
        requestId: 'r-after-clear', source: 'live',
        snapshot: expect.objectContaining({ loads: expect.arrayContaining([['gpt-6.1-sol', 45]]) }),
      })));
      expect(seenEnvs.at(-1)).toEqual({ profile: undefined, dropped: 'present-in-daemon' });

      liveBotConfig.env = { TRAEX_PROFILE: 'should-not-apply' };
      __testOnly_resetRestartCoordinator();
      host.worker.send.mockImplementationOnce(() => { throw new Error('ipc disconnected'); });
      requestSessionRestart(host.ds, { source: 'slash', notify: vi.fn(async () => {}) } as any);
      expect(host.ds.initConfig.env).toBeUndefined();
      expect(host.ds.initConfig.envFingerprint).toBe(fpAfterClear);

      host.ds.initConfig.env = { TRAEX_PROFILE: 'kept' };
      host.ds.initConfig.envUnset = ['KEPT_UNSET'];
      host.ds.initConfig.envFingerprint = 'fp-kept';
      getBotSpy.mockImplementation(() => { throw new Error('bot deregistered'); });
      __testOnly_resetRestartCoordinator();
      requestSessionRestart(host.ds, { source: 'slash', notify: vi.fn(async () => {}) } as any);
      expect(host.ds.initConfig.env).toEqual({ TRAEX_PROFILE: 'kept' });
      expect(host.ds.initConfig.envUnset).toEqual(['KEPT_UNSET']);
      expect(host.ds.initConfig.envFingerprint).toBe('fp-kept');
    } finally {
      __testOnly_resetRestartCoordinator();
      vi.restoreAllMocks();
      if (prevDrop === undefined) delete process.env.TRAEX_LEGACY_FLAG;
      else process.env.TRAEX_LEGACY_FLAG = prevDrop;
    }
  });
});
