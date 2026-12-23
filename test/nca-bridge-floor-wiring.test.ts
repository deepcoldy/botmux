import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ncaBridgeSpec } from '../src/adapters/cli/nca.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const v1 = '/home/u/.nca/harness/v3/sessions/sid/session.jsonl';
const v2 = '/home/u/.nca/harness/v3/sessions/sid/session.v2.jsonl';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

type Evidence = { sessionId: string; path: string; offset: number; fileIdentity: string };
const evidence = (offset = 4321, path = v2): Evidence => ({ sessionId: 'sid', path, offset, fileIdentity: '7:9' });
const options = (proof: Evidence) => ({
  transcriptFloorOffset: proof.offset,
  transcriptFloorPath: proof.path,
  transcriptFloorFileIdentity: proof.fileIdentity,
});

// Executes real worker functions against injected I/O. The drainer + queue
// delivery guarantee is covered in nca-v2-rebuilt-attribution.test.ts.
describe('NCA rebuilt v2 admission floor wiring', () => {
  function notifyScope(overrides: Record<string, unknown> = {}) {
    const attach = vi.fn();
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId: 'nca', workingDir: '/ws' },
      structuredBridgeIs: (id: string) => id === 'nca',
      codexBridgeFallbackActive: () => true,
      codexBridgeRolloutPath: undefined,
      codexBridgePendingSessionId: 'sid',
      codexBridgeUnprovenSession: undefined,
      ncaPendingTranscriptFloor: undefined,
      piPendingSessionOffset: undefined,
      bridgeNativeSessionDir: () => undefined,
      codexBridgeUsesSplitLiveAttach: () => false,
      resolveFileBridgePath: () => undefined,
      codexBridgeIngest: vi.fn(),
      emitReadyCodexTurns: vi.fn(),
      codexBridgeDetachFile: vi.fn(),
      codexBridgeAttach: attach,
      codexBridgeStartTimer: vi.fn(),
      ...overrides,
    };
    return { scope, attach };
  }
  function loadNotify(scope: Record<string, unknown>) {
    return loadWorkerFunction<(sid: string, options?: {
      transcriptFloorOffset?: number; transcriptFloorPath?: string; transcriptFloorFileIdentity?: string;
    }) => void>('codexBridgeNotifyCliSessionId', scope);
  }

  it('passes complete evidence on an existing v1→v2 path switch', () => {
    const proof = evidence();
    const { scope, attach } = notifyScope({ codexBridgeRolloutPath: v1, resolveFileBridgePath: () => v2 });
    loadNotify(scope)('sid', options(proof));
    expect(attach).toHaveBeenCalledWith(v2, 'fresh-empty', 4321, proof);
    expect(scope.codexBridgePendingSessionId).toBeUndefined();
  });

  it('passes complete evidence through generic initial attachment too', () => {
    const proof = evidence();
    const { scope, attach } = notifyScope({ resolveFileBridgePath: () => v2 });
    loadNotify(scope)('sid', options(proof));
    expect(attach).toHaveBeenCalledWith(v2, 'fresh-empty', 4321, proof);
  });

  it('retains path and file identity with a pending session', () => {
    const proof = evidence();
    const { scope, attach } = notifyScope();
    loadNotify(scope)('sid', options(proof));
    expect(attach).not.toHaveBeenCalled();
    expect(scope.codexBridgePendingSessionId).toBe('sid');
    expect(scope.ncaPendingTranscriptFloor).toEqual(proof);
    expect(scope.codexBridgeStartTimer).toHaveBeenCalledTimes(1);
  });

  it('forwards missing evidence so the attach guard can defer', () => {
    const { scope, attach } = notifyScope({ codexBridgeRolloutPath: v1, resolveFileBridgePath: () => v2 });
    loadNotify(scope)('sid');
    expect(attach).toHaveBeenCalledWith(v2, 'fresh-empty', undefined, undefined);
  });

  it('does not leave stale evidence when the current path needs no attach', () => {
    const { scope, attach } = notifyScope({ codexBridgeRolloutPath: v2, resolveFileBridgePath: () => v2 });
    loadNotify(scope)('sid', options(evidence()));
    expect(attach).not.toHaveBeenCalled();
    expect(scope.ncaPendingTranscriptFloor).toBeUndefined();
  });

  it.each([4321, undefined])('passes pending evidence %s through the real poller tick', offset => {
    const proof = offset === undefined ? undefined : evidence(offset);
    let tick: (() => void) | undefined;
    const attach = vi.fn();
    const scope: Record<string, unknown> = {
      codexBridgeTimer: undefined,
      lastInitConfig: { cliId: 'nca', workingDir: '/ws' },
      log: vi.fn(),
      setInterval: (fn: () => void) => { tick = fn; return 1; },
      structuredBridgeIs: (id: string) => id === 'nca',
      codexBridgeRolloutPath: undefined,
      codexBridgePendingSessionId: 'sid',
      codexAdoptPendingPid: undefined,
      ncaPendingTranscriptFloor: proof,
      piPendingSessionFile: undefined,
      piPendingSessionAttachMode: undefined,
      piPendingSessionOffset: undefined,
      lastSpawnEffectiveAdapterSessionId: undefined,
      bridgeNativeSessionDir: () => undefined,
      resolveFileBridgePath: () => v2,
      codexBridgeUsesSplitLiveAttach: () => false,
      codexBridgeAttach: attach,
      codexBridgeIngest: vi.fn(),
      maybeFollowGrokSessionRotationViaPid: vi.fn(),
      maybeFollowCodebuddySessionRotation: vi.fn(),
      maybeFollowTraexSessionRotationViaPid: vi.fn(),
      maybeFollowOmpTranscriptRotation: vi.fn(),
      maybeFollowEbsdTranscriptRotation: vi.fn(),
      maybeFollowPiSessionRotation: vi.fn(),
      maybeFollowCodexRolloutRotation: vi.fn(),
      maybeFlushOmpTrailingFinalOnQuietTick: vi.fn(),
      maybeFlushAntigravityTrailingFinalOnQuietTick: vi.fn(),
      isPromptReady: false,
      emitReadyCodexTurns: vi.fn(),
      pruneExpiredStructuredHeadsAndEmit: vi.fn(),
    };
    loadWorkerFunction<() => void>('codexBridgeStartTimer', scope)();
    tick!();
    expect(attach).toHaveBeenCalledWith(v2, 'fresh-empty', offset, proof);
    expect(scope.log).not.toHaveBeenCalledWith(expect.stringContaining('tick error'));
  });

  function runCoexistingAttach(offset: number | undefined, proofPath?: string, identityOverride?: string, useLegacyProof = false) {
    const root = mkdtempSync(join(tmpdir(), 'nca-attach-floor-guard-'));
    dirs.push(root);
    const dir = join(root, 'v3', 'sessions', 'sid');
    const legacy = join(dir, 'session.jsonl');
    const native = join(dir, 'session.v2.jsonl');
    mkdirSync(dir, { recursive: true });
    writeFileSync(legacy, '');
    writeFileSync(native, '');
    expect(ncaBridgeSpec.requiresPositiveFreshAttachFloor?.(native)).toBe(true);
    const target = useLegacyProof ? legacy : proofPath ?? native;
    const stats = statSync(target);
    const nativeStats = statSync(native);
    const proof = offset === undefined ? undefined : {
      sessionId: 'sid', path: target, offset,
      fileIdentity: identityOverride === 'native' ? `${nativeStats.dev}:${nativeStats.ino}`
        : identityOverride ?? `${stats.dev}:${stats.ino}`,
    };
    const scope: Record<string, unknown> = {
      lastInitConfig: { cliId: 'nca' },
      nativeSessionForkPending: () => false,
      structuredBridgeIs: (id: string) => id === 'nca',
      bridgeSpecFor: () => ncaBridgeSpec,
      basename,
      dirname,
      statSync,
      codexBridgeRolloutPath: undefined,
      codexBridgePendingSessionId: undefined,
      ncaPendingTranscriptFloor: proof,
      codexBridgeStartTimer: vi.fn(),
      codexSubagentLimitTracker: { clear: vi.fn() },
      fsWatch: vi.fn(() => ({ close: vi.fn() })),
      checkpointStructuredBridgeRecovery: vi.fn(),
      log: vi.fn(),
    };
    loadWorkerFunction<(path: string, mode: 'fresh-empty', floor?: number, proof?: Evidence) => void>(
      'codexBridgeAttach', scope,
    )(native, 'fresh-empty', offset, proof);
    return { scope, native, legacy };
  }

  it.each([undefined, 0])('refuses a coexisting rebuilt v2 at unproven floor %s', floor => {
    const { scope } = runCoexistingAttach(floor);
    expect(scope.codexBridgeRolloutPath).toBeUndefined();
    expect(scope.codexBridgePendingSessionId).toBe('sid');
    expect(scope.codexBridgeStartTimer).toHaveBeenCalledTimes(1);
  });

  it('binds only at evidence matching the current path and file identity', () => {
    const { scope, native } = runCoexistingAttach(4321);
    expect(scope.codexBridgeRolloutPath).toBe(native);
    expect(scope.codexBridgeOffset).toBe(4321);
    expect(scope.codexBridgeBaselineDone).toBe(true);
    expect(scope.ncaPendingTranscriptFloor).toBeUndefined();
  });

  it('refuses to apply a positive v1 floor to the v2 byte layout', () => {
    const { scope } = runCoexistingAttach(1, undefined, 'native', true);
    expect(scope.codexBridgeRolloutPath).toBeUndefined();
    expect(scope.codexBridgePendingSessionId).toBe('sid');
  });

  it('refuses evidence from a replaced inode even when the path is unchanged', () => {
    const { scope } = runCoexistingAttach(4321, undefined, '999:999');
    expect(scope.codexBridgeRolloutPath).toBeUndefined();
    expect(scope.codexBridgePendingSessionId).toBe('sid');
  });

  it('does not require a rebuilt-history floor for v1 or a native-only fresh v2', () => {
    const root = mkdtempSync(join(tmpdir(), 'nca-fresh-floor-policy-'));
    dirs.push(root);
    const native = join(root, 'session.v2.jsonl');
    writeFileSync(native, '');
    expect(ncaBridgeSpec.requiresPositiveFreshAttachFloor?.(v1)).toBe(false);
    expect(ncaBridgeSpec.requiresPositiveFreshAttachFloor?.(native)).toBe(false);
  });

  it('requires a floor for a native-only v2 whose own header proves rebuilt history', () => {
    const root = mkdtempSync(join(tmpdir(), 'nca-native-rebuilt-policy-'));
    dirs.push(root);
    const dir = join(root, 'sid');
    const native = join(dir, 'session.v2.jsonl');
    mkdirSync(dir, { recursive: true });
    const rows = [
      { version: 2, seq: 1, recorded_at: 1, session: 'sid', id: 'h1', commit_group: 'gH', event: { type: 'session/created', data: {} } },
      { version: 2, seq: 2, recorded_at: 1, session: 'sid', id: 'h2', commit_group: 'gH', event: { type: 'legacy/rebuilt', data: {} } },
      { version: 2, seq: 3, recorded_at: 1, session: 'sid', id: 'gH', event: { type: 'commit/group', data: { first_seq: 1, count: 2 } } },
    ];
    writeFileSync(native, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    expect(ncaBridgeSpec.requiresPositiveFreshAttachFloor?.(native)).toBe(true);
  });

  it('preserves complete evidence across the journal deferred recheck', async () => {
    const scope: Record<string, unknown> = { SUBMIT_DEFERRED_RECHECK_MS: 0, log: vi.fn() };
    const settle = loadWorkerFunction<(result: any) => Promise<boolean>>(
      'settleVerifiableSubmissionForJournal', scope,
    );
    const result: any = { submitted: false, recheck: () => ({ submitted: true, cliSessionId: 'sid', ...options(evidence()) }) };
    await expect(settle(result)).resolves.toBe(true);
    expect(result).toMatchObject({ submitted: true, cliSessionId: 'sid', ...options(evidence()) });
  });
});
