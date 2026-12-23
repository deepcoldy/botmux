import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { readCardStreamUsageSnapshot } from '../src/cli/card-stream-usage.js';
import { config } from '../src/config.js';
import { __resetSessionUsageCachesForTest } from '../src/core/cost-calculator.js';
import { composeRowFromActive, composeRowFromPersistedActive } from '../src/core/dashboard-rows.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { createSession, getSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';

let forkAdoptOutcome: 'accepted' | 'rejected' = 'rejected';
let forkWorkerAdmission: 'accepted' | 'rejected' = 'accepted';

vi.mock('../src/core/session-discovery.js', () => ({
  validateAdoptTarget: () => true,
  adoptTargetKey: (t: { sessionId?: string; tmuxTarget?: string }) => t.sessionId || t.tmuxTarget || 'target',
  adoptTargetLabel: (t: { sessionId?: string }) => t.sessionId || 'target',
}));

vi.mock('../src/core/worker-pool.js', () => ({
  forkAdoptWorker: () => forkAdoptOutcome,
  forkWorker: (_ds: DaemonSession, _prompt: string, _resume: boolean, opts?: { onAdmission?: (v: 'accepted' | 'deferred' | 'rejected') => void }) => {
    opts?.onAdmission?.(forkWorkerAdmission);
    return forkWorkerAdmission !== 'rejected';
  },
  isSessionTransferring: () => false,
  adoptSandboxBlocked: () => false,
  resetSessionCodexModelSelection: () => {},
  dshRuntimeForSession: () => undefined,
  scheduleActiveRuntimePatch: () => {},
  scheduleStreamingCardTitlePatch: () => {},
  sessionSupportsIdleAutoCompact: () => false,
  killWorker: () => {},
  teardownAuthoritativePersistentBackingBeforeClose: async () => {},
  suspendWorker: () => {},
  getCurrentCliVersion: () => undefined,
  postFreshStreamingCard: async () => {},
  postPrivateSnapshotCard: async () => {},
  resolvePrivateCardAudience: () => undefined,
  deliverEphemeralOrReply: async () => undefined,
  deliverWritableTerminalCardTo: async () => {},
  closeSession: async () => {},
  withActiveSessionKeyLock: async (_k: string, fn: () => unknown) => fn(),
  isResumeRecoveryPlaceholder: () => false,
  forkClosedSession: () => false,
  requestSessionRestart: () => undefined,
  updateCodexAppEffort: () => false,
  updateCodexCliEffort: () => false,
  updateQoderConfig: () => false,
  updateQoderEffort: () => false,
  updateQoderMode: () => false,
  rollbackSessionModelPin: () => {},
  interruptCodexAppTurn: () => false,
  getCodexAppBtwWorker: () => undefined,
  sendCodexAppBtw: () => false,
  sendWorkerInput: () => false,
  sendWorkerSessionInput: () => false,
  resumeProbeEnvForSession: () => undefined,
  updateAtomcodeEffort: () => false,
  updateAtomcodeRuntimeConfig: () => false,
  writeSessionModelPin: () => {},
  sessionAcceptsDirectCommand: () => true,
  recordTurnExplicitMention: () => {},
  stopActiveWorkerTurn: async () => {},
}));

import { startAdoptSession, startResumeImportSession, type CommandHandlerDeps } from '../src/core/command-handler.js';

function writeTraexRollout(traeRoot: string, nativeId: string, usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number }) {
  const dir = join(traeRoot, 'cli', 'sessions', '2026', '06', '04');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-06-04T00-00-00-${nativeId}.jsonl`);
  writeFileSync(file, JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: usage.inputTokens,
          cached_input_tokens: usage.cachedInputTokens,
          output_tokens: usage.outputTokens,
        },
      },
    },
  }) + '\n');
}

describe('adopt and resume-import identity transitions (R6 P2-3 & P2-4)', () => {
  let root: string;
  let prevDataDir: string;
  let prevTraeHome: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'card-stream-transitions-'));
    prevDataDir = config.session.dataDir;
    prevTraeHome = process.env.TRAE_HOME;
    config.session.dataDir = join(root, 'data');
    mkdirSync(config.session.dataDir, { recursive: true });
    __testOnly_resetBotRegistry();
    __resetSessionUsageCachesForTest();
    forkAdoptOutcome = 'rejected';
    forkWorkerAdmission = 'accepted';
  });

  afterEach(() => {
    config.session.dataDir = prevDataDir;
    initSessionStore('cli-card-stream-transitions-cleanup');
    if (prevTraeHome === undefined) delete process.env.TRAE_HOME;
    else process.env.TRAE_HOME = prevTraeHome;
    __testOnly_resetBotRegistry();
    __resetSessionUsageCachesForTest();
    try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows SQLite handle release */ }
  });

  it('restores the previous managed cliSessionId and adoption lineage when /adopt is rejected (R6 P2-3)', async () => {
    const larkAppId = 'cli_r6_adopt_reject';
    registerBot({ larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [] });
    initSessionStore(larkAppId, { owner: true });

    const managedId = randomUUID();
    const externalId = randomUUID();
    const origDir = join(root, 'orig-work');
    const extDir = join(root, 'ext-work');
    mkdirSync(origDir, { recursive: true });
    mkdirSync(extDir, { recursive: true });

    const session = createSession('oc_r6_p23', 'om_r6_p23', 'Original Title', 'group', 'thread');
    session.larkAppId = larkAppId;
    session.cliId = 'traex';
    session.cliSessionId = managedId;
    session.workingDir = origDir;
    updateSession(session);

    const ds = {
      session, larkAppId, chatId: session.chatId, chatType: 'group', scope: 'thread',
      workingDir: origDir, worker: null, workerPort: null, workerToken: null,
      hasHistory: true, lastScreenStatus: 'idle', spawnedAt: 1, lastMessageAt: 2,
    } as unknown as DaemonSession;

    const activeSessions = new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]);
    const deps = {
      activeSessions,
      sessionReply: vi.fn(async () => 'om_reply'),
    } as unknown as CommandHandlerDeps;

    forkAdoptOutcome = 'rejected';
    await startAdoptSession({
      source: 'tmux',
      tmuxTarget: 'ext:0.0',
      cliId: 'traex',
      cliPid: 9001,
      cwd: extDir,
      sessionId: externalId,
      paneCols: 120,
      paneRows: 40,
    }, ds, deps, larkAppId);

    // Neither memory nor persisted storage may retain the rejected external target.
    expect(ds.session.cliSessionId).toBe(managedId);
    expect(ds.adoptedFrom).toBeUndefined();
    expect(ds.session.adoptedFrom).toBeUndefined();
    expect(ds.workingDir).toBe(origDir);
    expect(ds.session.workingDir).toBe(origDir);
    expect(ds.session.title).toBe('Original Title');
    expect(ds.session.projectImportPending).toBe(false);

    const persisted = getSession(session.sessionId);
    expect(persisted?.cliSessionId).toBe(managedId);
    expect(persisted?.adoptedFrom).toBeUndefined();
    expect(persisted?.workingDir).toBe(origDir);
  });

  it('keeps adopted A routing during deferred B import while usage follows B, and restores A on rejection', async () => {
    const daemonHome = join(root, 'r6-p24-daemon');
    const childHome = join(root, 'r6-p24-child');
    mkdirSync(daemonHome, { recursive: true });
    mkdirSync(childHome, { recursive: true });
    process.env.TRAE_HOME = daemonHome;

    const adoptedA = randomUUID();
    const importedB = randomUUID();
    writeTraexRollout(daemonHome, adoptedA, { inputTokens: 900, cachedInputTokens: 300, outputTokens: 60 }); // 960
    writeTraexRollout(childHome, importedB, { inputTokens: 200, cachedInputTokens: 10, outputTokens: 20 }); // 220

    const larkAppId = 'cli_r6_resume_over_adopt';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: childHome },
    });
    initSessionStore(larkAppId, { owner: true });

    const dirA = join(root, 'dir-a');
    const dirB = join(root, 'dir-b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const makeAdoptedDs = (tag: string) => {
      const session = createSession(`oc_p24_${tag}`, `om_p24_${tag}`, 'Adopt: A', 'group', 'thread');
      session.larkAppId = larkAppId;
      session.cliId = 'traex';
      session.cliSessionId = adoptedA;
      session.workingDir = dirA;
      session.adoptedFrom = {
        source: 'tmux', tmuxTarget: 'ext:0.0', originalCliPid: 88, cliId: 'traex', sessionId: adoptedA, cwd: dirA,
      };
      updateSession(session);
      const ds = {
        session, larkAppId, chatId: session.chatId, chatType: 'group', scope: 'thread',
        workingDir: dirA, worker: null, workerPort: null, workerToken: null,
        hasHistory: true, lastScreenStatus: 'idle', spawnedAt: 1, lastMessageAt: 2,
        adoptedFrom: { ...session.adoptedFrom }, confirmedTraeHome: daemonHome,
        initConfig: { cliId: 'traex', cliSessionId: adoptedA, adoptMode: true },
      } as unknown as DaemonSession;
      return ds;
    };

    // Case 1: deferred import B keeps old A as the live routing owner, while
    // both composers and the card reader address the selected managed B usage.
    const dsAccepted = makeAdoptedDs('ok');
    const activeOk = new Map<string, DaemonSession>([[activeSessionKey(dsAccepted), dsAccepted]]);
    forkWorkerAdmission = 'deferred';
    await startResumeImportSession(
      { cliSessionId: importedB, cwd: dirB, title: 'Import B', updatedAt: Date.now() },
      dsAccepted,
      { activeSessions: activeOk, sessionReply: vi.fn(async () => 'om_reply') } as unknown as CommandHandlerDeps,
      larkAppId,
    );

    expect(dsAccepted.adoptedFrom?.sessionId).toBe(adoptedA);
    expect(dsAccepted.session.adoptedFrom?.sessionId).toBe(adoptedA);
    expect(dsAccepted.confirmedTraeHome).toBe(daemonHome);
    expect(dsAccepted.session.cliSessionId).toBe(importedB);
    const activeRow = composeRowFromActive(dsAccepted);
    const persistedRow = composeRowFromPersistedActive(getSession(dsAccepted.session.sessionId)!);
    expect(activeRow.cliSessionId).toBe(importedB);
    expect(activeRow.traeHome).toBe(childHome);
    expect(persistedRow.cliSessionId).toBe(importedB);
    expect(persistedRow.traeHome).toBe(childHome);
    expect(readCardStreamUsageSnapshot(activeRow as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId)?.totalTokens).toBe(220);

    // Case 2: rejected resume-import B rolls back to adopted A (both id & lineage).
    const dsRejected = makeAdoptedDs('rej');
    const activeRej = new Map<string, DaemonSession>([[activeSessionKey(dsRejected), dsRejected]]);
    forkWorkerAdmission = 'rejected';
    await startResumeImportSession(
      { cliSessionId: importedB, cwd: dirB, title: 'Import B', updatedAt: Date.now() },
      dsRejected,
      { activeSessions: activeRej, sessionReply: vi.fn(async () => 'om_reply') } as unknown as CommandHandlerDeps,
      larkAppId,
    );

    expect(dsRejected.adoptedFrom?.sessionId).toBe(adoptedA);
    expect(dsRejected.session.adoptedFrom?.sessionId).toBe(adoptedA);
    expect(dsRejected.session.cliSessionId).toBe(adoptedA);
    const rolledBackRow = composeRowFromActive(dsRejected);
    expect(rolledBackRow.cliSessionId).toBe(adoptedA);
    expect(rolledBackRow.traeHome).toBe(daemonHome);
    expect(readCardStreamUsageSnapshot(rolledBackRow as unknown as Parameters<typeof readCardStreamUsageSnapshot>[0], larkAppId)?.totalTokens).toBe(960);
  });
});
