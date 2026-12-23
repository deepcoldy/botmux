import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const lockHook = vi.hoisted(() => ({ run: undefined as undefined | (() => void) }));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: {
      larkAppId: 'app_legacy_continuity', cliId: 'remote-runner', workingDir: '~', workingDirs: ['~'],
      remoteRunner: { requiredCapabilities: ['turn_recovery'] },
    },
    botName: 'TestBot', botOpenId: 'ou_test', resolvedAllowedUsers: [],
  })),
  getAllBots: vi.fn(() => [{
    config: { larkAppId: 'app_legacy_continuity', cliId: 'remote-runner' },
    botName: 'TestBot', botOpenId: 'ou_test', resolvedAllowedUsers: [],
  }]),
}));

vi.mock('../src/core/worker-pool.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/worker-pool.js')>();
  return {
    ...actual,
    forkWorker: vi.fn(() => false),
    withActiveSessionKeyLock: vi.fn(async (_map: Map<string, any>, _key: string, action: () => any) => {
      lockHook.run?.();
      return action();
    }),
  };
});

import { config } from '../src/config.js';
import { topicResumeBlockReason, findLatestClosedTopicSession } from '../src/core/topic-session-continuity.js';
import { resumeSession } from '../src/core/session-manager.js';
import { forkWorker } from '../src/core/worker-pool.js';
import * as sessionStore from '../src/services/session-store.js';
import type { DaemonSession } from '../src/core/types.js';

let root: string;
let previousDataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'legacy-tmates-continuity-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  sessionStore.init('app_legacy_continuity');
  vi.mocked(forkWorker).mockClear();
  lockHook.run = undefined;
});

afterEach(() => {
  lockHook.run = undefined;
  config.session.dataDir = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

function seedClosedLegacy(opts: { park?: boolean; provider?: string; wrapper?: string } = {}) {
  const session = sessionStore.createSession('oc_legacy', 'om_legacy', 'legacy', 'group');
  session.larkAppId = 'app_legacy_continuity';
  session.backendType = 'remote-runner';
  session.cliId = 'remote-runner';
  session.cliSessionId = 'native-old';
  session.lastCliInput = 'old turn';
  session.wrapperCli = opts.wrapper ?? 'botmux tmates-runner';
  session.remoteBackendState = {
    version: 1, provider: opts.provider ?? 'tmates', generation: 1,
    remoteSessionId: 'runner-uuid', agentThreadId: '123456',
  };
  sessionStore.updateSession(session);
  sessionStore.closeSession(session.sessionId, opts.park === false ? {} : {
    parkLegacyTMatesRetirement: { remoteTaskIds: ['123456'] },
  });
  return session;
}

describe('legacy TMates retirement continuity fence', () => {
  it('blocks automatic continuity independently of notification acknowledgement', () => {
    const session = seedClosedLegacy();
    const candidate = findLatestClosedTopicSession([session], {
      larkAppId: session.larkAppId!, chatId: session.chatId, anchor: session.rootMessageId,
    });
    expect(candidate?.sessionId).toBe(session.sessionId);
    expect(topicResumeBlockReason(candidate!)).toBe('legacy_tmates_retirement');

    sessionStore.clearLegacyTMatesRetirementNotice(session.sessionId, { remoteTaskIds: ['123456'] });
    expect(topicResumeBlockReason(session)).toBe('legacy_tmates_retirement');
  });

  it('rejects direct /resume without reactivating the legacy row', async () => {
    const session = seedClosedLegacy();
    const active = new Map<string, DaemonSession>();
    sessionStore.clearLegacyTMatesRetirementNotice(session.sessionId, { remoteTaskIds: ['123456'] });

    await expect(resumeSession(session.sessionId, active)).resolves.toEqual({
      ok: false, error: 'legacy_tmates_retirement',
    });
    expect(sessionStore.getSession(session.sessionId)?.status).toBe('closed');
    expect(active.size).toBe(0);
    expect(forkWorker).not.toHaveBeenCalled();
  });

  it('fences a pre-outbox closed TMates row that has no residual', async () => {
    const session = seedClosedLegacy({ park: false });
    expect(session.legacyTMatesResidual).toBeUndefined();
    expect(topicResumeBlockReason(session)).toBe('legacy_tmates_retirement');

    await expect(resumeSession(session.sessionId, new Map())).resolves.toEqual({
      ok: false, error: 'legacy_tmates_retirement',
    });
    expect(forkWorker).not.toHaveBeenCalled();
    expect(sessionStore.getSession(session.sessionId)?.status).toBe('closed');
  });

  it('fences an R2 pending-only marker even when provider/wrapper no longer identify TMates', async () => {
    const session = seedClosedLegacy({
      park: false, provider: 'test-provider', wrapper: 'botmux remote-runner',
    });
    sessionStore.mutateOwnedSessionsAtomically([session.sessionId], rows => {
      const row = rows.get(session.sessionId)!;
      row.legacyTMatesRetirementNotice = {
        remoteTaskId: '123456', noticePending: true, retiredAt: '2026-01-01T00:00:00Z',
      } as never;
    }, { legacyTMatesRetirementWrite: true });
    const pendingOnly = sessionStore.getSession(session.sessionId)!;
    expect(pendingOnly.legacyTMatesResidual).toBeUndefined();

    expect(topicResumeBlockReason(pendingOnly)).toBe('legacy_tmates_retirement');
    expect(sessionStore.reactivateClosedSession(session.sessionId)).toEqual({
      ok: false, error: 'legacy_tmates_retirement',
    });
    await expect(resumeSession(session.sessionId, new Map())).resolves.toEqual({
      ok: false, error: 'legacy_tmates_retirement',
    });
    expect(forkWorker).not.toHaveBeenCalled();
  });

  it('rechecks a residual committed while resume waits for the anchor lock', async () => {
    const session = seedClosedLegacy({
      park: false, provider: 'test-provider', wrapper: 'botmux remote-runner',
    });
    lockHook.run = () => {
      sessionStore.closeSession(session.sessionId, {
        parkLegacyTMatesRetirement: { remoteTaskIds: ['123456'] },
      });
      lockHook.run = undefined;
    };

    await expect(resumeSession(session.sessionId, new Map())).resolves.toEqual({
      ok: false, error: 'legacy_tmates_retirement',
    });
    expect(forkWorker).not.toHaveBeenCalled();
    expect(sessionStore.getSession(session.sessionId)?.status).toBe('closed');
  });
});
