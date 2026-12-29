import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import {
  registerLegacyTMatesOutboxDelivery,
  scheduleLegacyTMatesRetirementRetry,
  deliverLegacyTMatesNoticeWithFallback,
} from '../src/core/legacy-tmates-delivery.js';

let root: string;
let previousDataDir: string;

beforeEach(() => {
  vi.useFakeTimers();
  root = mkdtempSync(join(tmpdir(), 'legacy-tmates-outbox-runtime-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  sessionStore.init('app_legacy_outbox_runtime');
});

afterEach(() => {
  vi.useRealTimers();
  config.session.dataDir = previousDataDir;
  rmSync(root, { recursive: true, force: true });
});

describe('legacy TMates runtime outbox scheduling with real SQLite and fake time', () => {
  it('retries after a transient failure, stops after a real ack, and does not duplicate', async () => {
    const session = sessionStore.createSession('oc_legacy', 'om_legacy', 'legacy', 'group');
    session.larkAppId = 'app_legacy_outbox_runtime';
    session.backendType = 'remote-runner';
    session.cliId = 'remote-runner';
    session.wrapperCli = 'botmux tmates-runner';
    session.remoteBackendState = {
      version: 1, provider: 'tmates', generation: 1,
      remoteSessionId: 'runner-uuid', agentThreadId: '123456',
    };
    sessionStore.updateSession(session);
    sessionStore.closeSession(session.sessionId, { parkLegacyTMatesRetirement: { remoteTaskIds: ['123456'] } });

    const deliver = vi.fn(async () => {
      if (deliver.mock.calls.length === 1) return 'pending' as const;
      sessionStore.clearLegacyTMatesRetirementNotice(session.sessionId, { remoteTaskIds: ['123456'] });
      return 'delivered' as const;
    });
    registerLegacyTMatesOutboxDelivery(deliver);
    scheduleLegacyTMatesRetirementRetry(session.sessionId);

    expect(deliver).not.toHaveBeenCalled();
    // The pump schedules attempt 2 only after the first delivery settles.
    // Advance to each deadline rather than spending waitFor's timeout on backoff.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(sessionStore.getSession(session.sessionId)?.legacyTMatesRetirementNotice?.noticePending).toBe(true);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(sessionStore.getSession(session.sessionId)?.legacyTMatesRetirementNotice).toBeUndefined();
    expect(sessionStore.getSession(session.sessionId)?.legacyTMatesResidual?.remoteTaskIds).toEqual(['123456']);

    scheduleLegacyTMatesRetirementRetry(session.sessionId);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('schedules retry after an ack write failure even when immediate delivery reports delivered', async () => {
    const session = sessionStore.createSession('oc_legacy', 'om_legacy_ack_failure', 'legacy', 'group');
    session.larkAppId = 'app_legacy_outbox_runtime';
    session.backendType = 'remote-runner';
    session.cliId = 'remote-runner';
    session.wrapperCli = 'botmux tmates-runner';
    session.remoteBackendState = {
      version: 1, provider: 'tmates', generation: 1,
      remoteSessionId: 'runner-uuid', agentThreadId: '123456',
    };
    sessionStore.updateSession(session);
    sessionStore.closeSession(session.sessionId, { parkLegacyTMatesRetirement: { remoteTaskIds: ['123456'] } });

    let ackWrites = 0;
    const outcome = await deliverLegacyTMatesNoticeWithFallback({
      primary: async () => 'om_primary',
      fallback: async () => '',
      acknowledge: () => {
        ackWrites += 1;
        if (ackWrites === 1) throw new Error('SQLite busy');
        sessionStore.clearLegacyTMatesRetirementNotice(session.sessionId, { remoteTaskIds: ['123456'] });
      },
      onError: vi.fn(),
    });
    expect(outcome).toBe('delivered');
    expect(ackWrites).toBe(1);
    expect(sessionStore.getSession(session.sessionId)?.legacyTMatesRetirementNotice?.noticePending).toBe(true);

    // Match every direct-delivery surface: reconcile unconditionally, not only
    // when the delivery enum happens to be pending.
    registerLegacyTMatesOutboxDelivery(async () => deliverLegacyTMatesNoticeWithFallback({
      primary: async () => 'om_retry',
      fallback: async () => '',
      acknowledge: () => {
        ackWrites += 1;
        if (ackWrites === 1) throw new Error('SQLite busy');
        sessionStore.clearLegacyTMatesRetirementNotice(session.sessionId, { remoteTaskIds: ['123456'] });
      },
      onError: vi.fn(),
    }));
    scheduleLegacyTMatesRetirementRetry(session.sessionId);
    await vi.advanceTimersByTimeAsync(2000);
    await vi.waitFor(() => expect(ackWrites).toBe(2));
    expect(sessionStore.getSession(session.sessionId)?.legacyTMatesRetirementNotice).toBeUndefined();
    expect(sessionStore.getSession(session.sessionId)?.legacyTMatesResidual?.remoteTaskIds).toEqual(['123456']);
    expect(vi.getTimerCount()).toBe(0);
  });
});
