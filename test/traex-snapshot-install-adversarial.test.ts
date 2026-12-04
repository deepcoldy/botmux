/** Independent behavior probes: real release/snapshot files, controlled clocks, fake worker IPC. */
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fsRace } = vi.hoisted(() => ({
  fsRace: {
    afterReadlink: undefined as ((path: string) => void) | undefined,
    afterStat: undefined as ((path: string) => void) | undefined,
    afterRealpath: undefined as ((path: string) => void) | undefined,
  },
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    realpathSync: (...args: Parameters<typeof actual.realpathSync>) => {
      const result = actual.realpathSync(...args);
      fsRace.afterRealpath?.(String(args[0]));
      return result;
    },
    statSync: (...args: Parameters<typeof actual.statSync>) => {
      const result = actual.statSync(...args);
      fsRace.afterStat?.(String(args[0]));
      return result;
    },
    readlinkSync: (...args: Parameters<typeof actual.readlinkSync>) => {
      const result = actual.readlinkSync(...args);
      fsRace.afterReadlink?.(String(args[0]));
      return result;
    },
  };
});
const { emitHookEventMock } = vi.hoisted(() => ({ emitHookEventMock: vi.fn() }));

vi.mock('../src/services/hook-runner.js', () => ({
  emitHookEvent: (...args: unknown[]) => emitHookEventMock(...args),
}));

vi.mock('../src/im/lark/client.js', () => {
  class MessageWithdrawnError extends Error {
    constructor(id: string) { super(`withdrawn: ${id}`); this.name = 'MessageWithdrawnError'; }
  }
  return { updateMessage: vi.fn(async () => {}), deleteMessage: vi.fn(async () => {}), MessageWithdrawnError };
});

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildStreamingCard: vi.fn(() => '{"type":"streaming"}'),
  buildSessionCard: vi.fn(() => '{"type":"session"}'),
  buildTuiPromptCard: vi.fn(() => '{"type":"tui"}'),
  buildTuiPromptResolvedCard: vi.fn(() => '{"type":"tui-resolved"}'),
  getCliDisplayName: vi.fn(() => 'TRAE'),
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'traex' },
    resolvedAllowedUsers: [], botOpenId: 'ou_bot', botName: 'TestBot',
  })),
  getAllBots: vi.fn(() => []),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'tmux', cliId: 'traex' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(), updateSession: vi.fn(), updateSessionPid: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()), saveFrozenCards: vi.fn(),
}));

vi.mock('../src/core/session-manager.js', () => ({
  ensureSessionWhiteboard: vi.fn(), persistStreamCardState: vi.fn(),
}));

vi.mock('../src/core/dashboard-events.js', () => ({
  dashboardEventBus: { publish: vi.fn() },
}));

vi.mock('../src/core/dashboard-rows.js', () => ({
  composeRowFromActive: vi.fn(() => ({ tokenUsage: null })),
}));

vi.mock('../src/skills/installer.js', () => ({ ensureSkills: vi.fn() }));
vi.mock('../src/adapters/cli/registry.js', () => ({ createCliAdapterSync: vi.fn() }));
vi.mock('../src/adapters/cli/claude-code.js', () => ({ claudeJsonlPathForSession: vi.fn() }));
vi.mock('../src/adapters/backend/tmux-backend.js', () => ({ TmuxBackend: class {} }));
// These worker-pool cases only need the TOML parser symbol.
vi.mock('smol-toml', () => ({ parse: vi.fn(() => ({})) }));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));


import {
  initWorkerPool, __testOnly_setSuspendBackingVerifier,
  __testOnly_runPendingSuspendIfSettled, sweepTraexInstallChanges,
} from '../src/core/worker-pool.js';
import type { DaemonSession } from '../src/core/types.js';
import { resolveInstallIdentity } from '../src/services/cli-install-identity.js';
import { observeTraexInstall, __testOnly_resetTraexInstallWatch } from '../src/services/traex-install-watch.js';
import { materializeTraexSnapshot } from '../src/services/traex-runtime-snapshot.js';
import { observeTraexSnapshotSource } from '../src/services/traex-snapshot-install.js';
import { beginFinalOutputDelivery } from '../src/core/final-output-delivery-drain.js';
import * as sessionStore from '../src/services/session-store.js';

const roots: string[] = [];
function release(root: string, version: string, full = true) {
  const dir = join(root, 'releases', version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'traex'), full ? 'executable-' + version : 'e');
  if (full) {
    writeFileSync(join(dir, 'traex-code-mode-host'), 'helper-' + version);
    writeFileSync(join(dir, 'trae-installation.json'), JSON.stringify({ version }));
  }
  return dir;
}
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-independent-handoff-'));
  roots.push(root);
  const a = release(root, 'A');
  const b = release(root, 'B');
  const select = (dir: string) => {
    try { unlinkSync(join(root, 'current')); } catch { /* initial selection */ }
    symlinkSync(dir, join(root, 'current'));
  };
  select(a);
  const snapshot = await materializeTraexSnapshot({ releaseDir: a, snapshotsRoot: join(root, 'snapshots') });
  const running = resolveInstallIdentity(snapshot.traexPath)!;
  const worker = new EventEmitter() as any;
  Object.assign(worker, {
    send: vi.fn(), kill: vi.fn(), killed: false, pid: 4242,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const ds = {
    session: {
      sessionId: 'sid-' + root, rootMessageId: 'om_root', chatId: 'oc_chat', title: 'TRAE',
      status: 'active', createdAt: new Date().toISOString(), chatType: 'group',
      cliId: 'traex', workingDir: '/repo', cliSessionId: 'native-known',
    },
    worker, workerReady: true, lastScreenStatus: 'working', workerGeneration: 7,
    larkAppId: 'app_test', chatId: 'oc_chat', chatType: 'group', scope: 'thread',
    spawnedAt: 1, lastMessageAt: 2, hasHistory: true, workingDir: '/repo',
    displayMode: 'hidden', lastScreenContent: '',
    initConfig: { type: 'init', cliId: 'traex', backendType: 'tmux' },
    localProcessAttestation: {
      backendType: 'tmux', credentialIsolated: false,
      cliExe: running, cliInstallEntry: snapshot.traexPath,
      cliInstallAtSpawn: running, cliSpawnGeneration: 1,
    },
  } as unknown as DaemonSession;
  return { root, a, b, select, snapshot, running, worker, ds };
}
function tail(turnId: string) {
  return {
    id: turnId, order: 1, createdAt: new Date().toISOString(),
    cliInput: { content: 'prompt-' + turnId }, turnId, ownerRuntime: 'old' as const,
  };
}
beforeEach(() => {
  fsRace.afterReadlink = undefined;
  fsRace.afterStat = undefined;
  fsRace.afterRealpath = undefined;
  vi.clearAllMocks();
  vi.mocked(sessionStore.updateSession).mockReset();
  __testOnly_resetTraexInstallWatch();
  __testOnly_setSuspendBackingVerifier(() => true);
  initWorkerPool({ sessionReply: vi.fn(async () => 'om_notice'),
    getSessionWorkingDir: () => '/repo', getActiveCount: () => 1, closeSession: vi.fn(),
  } as any);
});
afterEach(() => {
  fsRace.afterReadlink = undefined;
  fsRace.afterStat = undefined;
  fsRace.afterRealpath = undefined;
  vi.useRealTimers();
  __testOnly_setSuspendBackingVerifier();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function clockAndSweep(ds: DaemonSession) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-04T00:00:00Z'));
  return setInterval(() => sweepTraexInstallChanges([ds], { cliId: 'traex' }), 15_000);
}

describe('independent snapshot handoff adversarial behavior', () => {

  it('rejects a release directory redirected after its first physical containment check', async () => {
    const f = await fixture();
    clockAndSweep(f.ds);
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'traex'), 'outside-main');
    writeFileSync(join(outside, 'traex-code-mode-host'), 'outside-helper');
    writeFileSync(join(outside, 'trae-installation.json'), '{}');
    fsRace.afterRealpath = path => {
      if (path !== f.a) return;
      fsRace.afterRealpath = undefined;
      renameSync(f.a, f.a + '-saved');
      symlinkSync(outside, f.a);
    };
    expect(observeTraexSnapshotSource(f.a, f.snapshot.manifest.sourceSignature!, true)).toBeUndefined();
  });


  it('rejects a sibling rewrite between the first and second three-file signatures', async () => {
    const f = await fixture();
    clockAndSweep(f.ds);
    fsRace.afterStat = path => {
      if (path !== join(f.a, 'trae-installation.json')) return;
      fsRace.afterStat = undefined;
      writeFileSync(join(f.a, 'traex-code-mode-host'), 'helper-A-replaced-after-first-signature');
    };
    expect(observeTraexSnapshotSource(f.a, f.snapshot.manifest.sourceSignature!, true)).toBeUndefined();
  });


  it('releases a claim after an operator pins a readable new release when the historical source was removed', async () => {
    const f = await fixture();
    f.ds.session.queuedActivationTail = [tail('om_pin_after_cleanup')];
    clockAndSweep(f.ds);
    f.select(f.b);
    rmSync(f.a, { recursive: true });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.ds.pendingSuspendInstallClaim).toBeDefined();
    f.ds.initConfig!.cliPathOverride = join(f.b, 'traex');
    f.ds.lastScreenStatus = 'idle';
    __testOnly_runPendingSuspendIfSettled(f.ds);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect.soft(f.ds.pendingSuspendReason).toBeUndefined();
    expect.soft(f.ds.session.queuedActivationTail?.[0]?.ownerRuntime).not.toBe('new');
    expect.soft(f.worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', turnId: 'om_pin_after_cleanup' }));
  });


  it('rejects a source signature from an unproven device mapping', async () => {
    const f = await fixture();
    clockAndSweep(f.ds);
    const signature = 'different-device:' + f.snapshot.manifest.sourceSignature!.split(':').slice(1).join(':');
    expect(observeTraexSnapshotSource(f.a, signature, false)).toBeUndefined();
  });

  it('rejects a current switch after the first main identity stat and before the release signature', async () => {
    const f = await fixture();
    clockAndSweep(f.ds);
    fsRace.afterStat = path => {
      if (path !== join(f.a, 'traex')) return;
      fsRace.afterStat = undefined;
      f.select(f.b);
    };
    expect(observeTraexSnapshotSource(f.a, f.snapshot.manifest.sourceSignature!, true)).toBeUndefined();
  });


  it('rejects a current selection moved outside the own release pool during the readlink validation', async () => {
    const f = await fixture();
    clockAndSweep(f.ds);
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'traex'), 'outside-main');
    fsRace.afterReadlink = path => {
      if (path !== join(f.root, 'current')) return;
      fsRace.afterReadlink = undefined;
      f.select(outside);
    };
    const source = observeTraexSnapshotSource(f.a, f.snapshot.manifest.sourceSignature!, true);
    expect(source).toBeUndefined();
  });

  it('rejects a stable current link outside its own release pool and obeys an explicit pin', async () => {
    const f = await fixture();
    clockAndSweep(f.ds);
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'traex'), 'outside-main');
    f.select(outside);
    expect(observeTraexSnapshotSource(f.a, f.snapshot.manifest.sourceSignature!, true)).toBeUndefined();
    f.select(f.b);
    const pinned = observeTraexSnapshotSource(f.a, f.snapshot.manifest.sourceSignature!, false);
    expect(pinned?.entry).toBe(join(f.a, 'traex'));
    expect(pinned?.signature).toBe(f.snapshot.manifest.sourceSignature);
  });

  it('isolates the release-pool containment guard with a complete out-of-pool bundle', async () => {
    const f = await fixture();
    clockAndSweep(f.ds);
    // A fully published bundle outside the install's own releases pool, on the
    // same filesystem: component-completeness and device checks alone would
    // accept it, so the pool containment check is the sole remaining guard.
    const outside = join(f.root, 'outside-complete');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'traex'), 'outside-complete-main');
    writeFileSync(join(outside, 'traex-code-mode-host'), 'outside-complete-helper');
    writeFileSync(join(outside, 'trae-installation.json'), JSON.stringify({ version: 'outside' }));
    f.select(outside);
    expect(observeTraexSnapshotSource(f.a, f.snapshot.manifest.sourceSignature!, true)).toBeUndefined();
    // Positive control: the same complete bundle INSIDE the pool is followed and
    // reported as a changed selection, so the negative above is not a universal
    // "this fixture always returns undefined".
    const inside = release(f.root, 'C-complete');
    f.select(inside);
    const source = observeTraexSnapshotSource(f.a, f.snapshot.manifest.sourceSignature!, true);
    expect(source).toBeDefined();
    expect(source?.entry).toBe(join(f.root, 'current', 'traex'));
    expect(source?.signature).not.toBe(f.snapshot.manifest.sourceSignature);
  });

  it('releases replacement-owned input when an operator pins the unchanged old release mid-turn', async () => {
    const f = await fixture();
    f.ds.session.queuedActivationTail = [tail('om_pin_during_work')];
    clockAndSweep(f.ds);
    f.select(f.b);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.ds.pendingSuspendInstallClaim).toBeDefined();
    expect(f.ds.session.queuedActivationTail?.[0]?.ownerRuntime).toBe('new');
    f.ds.initConfig!.cliPathOverride = join(f.a, 'traex');
    f.ds.lastScreenStatus = 'idle';
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect.soft(f.ds.pendingSuspendReason).toBeUndefined();
    expect.soft(f.ds.session.queuedActivationTail?.[0]?.ownerRuntime).not.toBe('new');
    expect.soft(f.worker.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'message', turnId: 'om_pin_during_work' }));
  });

  it('keeps a modern snapshot pin current when its historical source changes', async () => {
    const f = await fixture();
    f.ds.initConfig!.cliPathOverride = f.snapshot.traexPath;
    f.ds.localProcessAttestation!.cliLaunchTargetIdentity = f.running;
    f.ds.lastScreenStatus = 'idle';
    clockAndSweep(f.ds);
    writeFileSync(join(f.a, 'traex'), 'source-A-upgraded-but-pinned-snapshot-is-unchanged');
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(observeTraexInstall(f.ds, 'traex').state).toBe('current');
  });

  it('does not reclaim when current selects a release whose multi-file write stopped after one byte', async () => {
    const f = await fixture();
    const incomplete = release(f.root, 'C', false);
    clockAndSweep(f.ds);
    f.select(incomplete);
    await vi.advanceTimersByTimeAsync(15_000);
    f.ds.lastScreenStatus = 'idle';
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
  });

  it('retries a failed tail ownership write without losing or duplicating the input', async () => {
    const f = await fixture();
    f.ds.session.queuedActivationTail = [tail('om_failed_transfer')];
    clockAndSweep(f.ds);
    f.select(f.b);
    vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => { throw new Error('tail ownership disk failure'); });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.ds.pendingSuspendInstallClaim).toBeDefined();
    expect(f.ds.session.queuedActivationTail?.[0]?.ownerRuntime).toBe('old');
    expect(f.worker.send).not.toHaveBeenCalled();
    f.ds.lastScreenStatus = 'idle';
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.ds.session.queuedActivationTail).toHaveLength(1);
    expect(f.ds.session.queuedActivationTail?.[0]?.ownerRuntime).toBe('new');
    expect(f.worker.send.mock.calls.filter((call: any[]) => call[0]?.type === 'suspend')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.worker.send.mock.calls.filter((call: any[]) => call[0]?.type === 'suspend')).toHaveLength(1);
  });

  it('waits across periodic ticks and applies a late rollback before final delivery settles', async () => {
    const f = await fixture();
    clockAndSweep(f.ds);
    const delivered = beginFinalOutputDelivery(f.ds, 'om_long_reply');
    f.select(f.b);
    await vi.advanceTimersByTimeAsync(15_000);
    f.ds.lastScreenStatus = 'idle';
    f.ds.backgroundTaskCount = 1;
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    f.select(f.a);
    f.ds.backgroundTaskCount = 0;
    delivered();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(f.worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(f.ds.pendingSuspendReason).toBeUndefined();
  });

  it('retains an unknown half-published current link and resumes once its complete bundle lands', async () => {
    const f = await fixture();
    const pending = join(f.root, 'releases', 'D');
    mkdirSync(pending);
    clockAndSweep(f.ds);
    f.select(f.b);
    await vi.advanceTimersByTimeAsync(15_000);
    f.select(pending);
    f.ds.lastScreenStatus = 'idle';
    await vi.advanceTimersByTimeAsync(90_000);
    expect(f.worker.send).not.toHaveBeenCalledWith({ type: 'suspend' });
    expect(f.ds.pendingSuspendReason).toBe('cli_install_changed');
    writeFileSync(join(pending, 'traex'), 'release-D');
    writeFileSync(join(pending, 'traex-code-mode-host'), 'helper-D');
    writeFileSync(join(pending, 'trae-installation.json'), JSON.stringify({ version: 'D' }));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.worker.send.mock.calls.filter((call: any[]) => call[0]?.type === 'suspend')).toHaveLength(1);
  });
});
