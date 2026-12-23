import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';

let root: string;
let previousDataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'legacy-tmates-outbox-store-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  sessionStore.init('app_legacy_outbox_test');
});

afterEach(() => {
  config.session.dataDir = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

function seedClosedLegacy(rootMessageId: string): string {
  const session = sessionStore.createSession('oc_legacy', rootMessageId, 'legacy', 'group');
  session.larkAppId = 'app_legacy_outbox_test';
  session.backendType = 'remote-runner';
  session.cliId = 'remote-runner';
  session.wrapperCli = 'botmux tmates-runner';
  session.remoteBackendState = {
    version: 1,
    provider: 'tmates',
    generation: 1,
    remoteSessionId: 'runner-uuid',
    agentThreadId: '123456',
  };
  sessionStore.updateSession(session);
  sessionStore.closeSession(session.sessionId, {
    parkLegacyTMatesRetirement: { remoteTaskIds: ['123456'] },
  });
  return session.sessionId;
}

describe('legacy TMates outbox write ownership on real SQLite', () => {
  it('does not let a late closed snapshot erase the pending notice or permanent residual', () => {
    const sessionId = seedClosedLegacy('om_late_closed');
    const staleClosed = structuredClone(sessionStore.getSession(sessionId)!);
    delete staleClosed.legacyTMatesRetirementNotice;
    delete staleClosed.legacyTMatesResidual;
    staleClosed.lastMessageAt = new Date(Date.now() + 1000).toISOString();

    sessionStore.updateSession(staleClosed);
    sessionStore.init('app_legacy_outbox_test');

    const durable = sessionStore.getSession(sessionId);
    expect(durable?.legacyTMatesRetirementNotice).toMatchObject({
      noticePending: true,
      remoteTaskIds: ['123456'],
    });
    expect(durable?.legacyTMatesResidual).toMatchObject({ remoteTaskIds: ['123456'] });
    expect(staleClosed.legacyTMatesRetirementNotice?.noticePending).toBe(true);
    expect(staleClosed.legacyTMatesResidual?.remoteTaskIds).toEqual(['123456']);
  });

  it('does not let a late pre-ack snapshot resurrect an acknowledged notice', () => {
    const sessionId = seedClosedLegacy('om_late_pre_ack');
    const stalePending = structuredClone(sessionStore.getSession(sessionId)!);
    sessionStore.clearLegacyTMatesRetirementNotice(sessionId, { remoteTaskIds: ['123456'] });
    expect(sessionStore.getSession(sessionId)?.legacyTMatesRetirementNotice).toBeUndefined();

    stalePending.lastMessageAt = new Date(Date.now() + 1000).toISOString();
    sessionStore.updateSession(stalePending);
    sessionStore.init('app_legacy_outbox_test');

    const durable = sessionStore.getSession(sessionId);
    expect(durable?.legacyTMatesRetirementNotice).toBeUndefined();
    expect(durable?.legacyTMatesResidual).toMatchObject({ remoteTaskIds: ['123456'] });
    expect(stalePending.legacyTMatesRetirementNotice).toBeUndefined();
    expect(stalePending.legacyTMatesResidual?.remoteTaskIds).toEqual(['123456']);
  });

  it('migrates an R2 single-id pending marker before restore delivery', () => {
    const sessionId = seedClosedLegacy('om_r2_single_id');
    sessionStore.mutateOwnedSessionsAtomically([sessionId], rows => {
      const row = rows.get(sessionId)!;
      row.legacyTMatesResidual = undefined;
      row.legacyTMatesRetirementNotice = {
        remoteTaskId: '123456', noticePending: true, retiredAt: '2026-01-01T00:00:00Z',
      } as never;
    }, { legacyTMatesRetirementWrite: true });

    sessionStore.migrateLegacyTMatesRetirementNotices();
    sessionStore.init('app_legacy_outbox_test');

    const durable = sessionStore.getSession(sessionId)!;
    expect(durable.legacyTMatesRetirementNotice).toMatchObject({
      remoteTaskIds: ['123456'], noticePending: true,
    });
    expect(durable.legacyTMatesRetirementNotice?.remoteTaskId).toBeUndefined();
    expect(durable.legacyTMatesResidual).toMatchObject({ remoteTaskIds: ['123456'] });
  });

  it('migrates an R2 single-id marker before a versioned acknowledgement', () => {
    const sessionId = seedClosedLegacy('om_r2_single_ack');
    sessionStore.mutateOwnedSessionsAtomically([sessionId], rows => {
      const row = rows.get(sessionId)!;
      row.legacyTMatesResidual = undefined;
      row.legacyTMatesRetirementNotice = {
        remoteTaskId: '123456', noticePending: true, retiredAt: '2026-01-01T00:00:00Z',
      } as never;
    }, { legacyTMatesRetirementWrite: true });

    expect(sessionStore.clearLegacyTMatesRetirementNotice(sessionId, { remoteTaskIds: ['123456'] })).toBe(true);
    sessionStore.init('app_legacy_outbox_test');

    const durable = sessionStore.getSession(sessionId)!;
    expect(durable.legacyTMatesRetirementNotice).toBeUndefined();
    expect(durable.legacyTMatesResidual).toMatchObject({ remoteTaskIds: ['123456'] });
  });

  it('merges a new close with an R2 single-id marker without losing the old run', () => {
    const sessionId = seedClosedLegacy('om_r2_single_merge');
    sessionStore.mutateOwnedSessionsAtomically([sessionId], rows => {
      const row = rows.get(sessionId)!;
      row.legacyTMatesResidual = undefined;
      row.legacyTMatesRetirementNotice = {
        remoteTaskId: '123456', noticePending: true, retiredAt: '2026-01-01T00:00:00Z',
      } as never;
    }, { legacyTMatesRetirementWrite: true });

    sessionStore.closeSession(sessionId, { parkLegacyTMatesRetirement: { remoteTaskIds: ['4242'] } });
    sessionStore.init('app_legacy_outbox_test');

    const durable = sessionStore.getSession(sessionId)!;
    expect(durable.legacyTMatesRetirementNotice).toMatchObject({
      remoteTaskIds: ['123456', '4242'], noticePending: true,
    });
    expect(durable.legacyTMatesResidual).toMatchObject({ remoteTaskIds: ['123456', '4242'] });
  });
});
