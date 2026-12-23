import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { topicResumeBlockReason, findLatestClosedTopicSession } from '../src/core/topic-session-continuity.js';
import { resumeSession } from '../src/core/session-manager.js';
import * as sessionStore from '../src/services/session-store.js';
import type { DaemonSession } from '../src/core/types.js';

let root: string;
let previousDataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'legacy-tmates-continuity-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  sessionStore.init('app_legacy_continuity');
});

afterEach(() => {
  config.session.dataDir = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

function seedClosedLegacy() {
  const session = sessionStore.createSession('oc_legacy', 'om_legacy', 'legacy', 'group');
  session.larkAppId = 'app_legacy_continuity';
  session.backendType = 'remote-runner';
  session.cliId = 'remote-runner';
  session.cliSessionId = 'native-old';
  session.lastCliInput = 'old turn';
  session.wrapperCli = 'botmux tmates-runner';
  session.remoteBackendState = {
    version: 1, provider: 'tmates', generation: 1,
    remoteSessionId: 'runner-uuid', agentThreadId: '123456',
  };
  sessionStore.updateSession(session);
  sessionStore.closeSession(session.sessionId, { parkLegacyTMatesRetirement: { remoteTaskIds: ['123456'] } });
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
  });
});
