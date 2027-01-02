import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  principalLaneCapacityRejectionNoticeId,
  principalLaneDispatchUnknownNoticeId,
  reconcilePrincipalLaneRecovery,
} from '../src/core/principal-lane-recovery.js';
import {
  __testOnly_notifyPrincipalLaneCapacityRejection as notifyCapacityRejection,
  __testOnly_notifyPrincipalLaneDispatchUnknown as notifyDispatchUnknown,
} from '../src/daemon.js';
import * as sessionStore from '../src/services/session-store.js';

let dataDir: string;
let previousDataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-principal-lane-callbacks-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  __testOnly_resetBotRegistry();
  // This suite covers durable delivery, not authorization. Use an open bot so
  // the expected /close guidance never depends on a registry lookup failure.
  registerBot({
    larkAppId: 'app-principal-lane-callbacks',
    larkAppSecret: 'secret',
    cliId: 'antigravity',
  });
  sessionStore.init('app-principal-lane-callbacks');
});

afterEach(() => {
  vi.restoreAllMocks();
  __testOnly_resetBotRegistry();
  config.session.dataDir = previousDataDir;
  sessionStore.init('app-principal-lane-callbacks');
  rmSync(dataDir, { recursive: true, force: true });
});

function fixture() {
  const session = sessionStore.createSession(
    'chat-principal', 'root-principal', 'Principal lane', 'group', 'chat',
  );
  session.larkAppId = 'app-principal-lane-callbacks';
  session.ownerOpenId = 'ou_owner';
  session.principalLane = {
    version: 1,
    sourceSessionId: session.sessionId,
    laneId: 'source',
    sessionId: session.sessionId,
    principalKey: 'user:open:ou_owner',
    principal: { kind: 'open_id', openId: 'ou_owner' },
    routingAnchor: `principal-lane:${session.sessionId}:source`,
    displayTarget: { kind: 'chat', chatId: session.chatId },
    workspaceEpoch: 1,
    phase: 'active',
    revision: 1,
    createdAt: '2026-09-22T00:00:00.000Z',
    updatedAt: '2026-09-22T00:00:00.000Z',
  };
  const caller = {
    requestLarkAppId: 'app-principal-lane-callbacks',
    requestUserOpenId: 'ou_caller',
    senderType: 'user' as const,
  };
  const recordId = principalLaneDispatchUnknownNoticeId(session.sessionId, 'turn-unknown');
  session.principalLaneDispatchUnknownNotices = [{
    version: 1,
    id: recordId,
    turnId: 'turn-unknown',
    caller,
    detectedAt: '2026-09-22T00:00:01.000Z',
    noticePending: true,
  }];
  sessionStore.updateSession(session);
  return {
    session,
    notice: {
      kind: 'principal_lane_dispatch_unknown' as const,
      sessionId: session.sessionId,
      recordId,
      turnId: 'turn-unknown',
      caller,
      detail: 'synthetic dispatch-unknown notice',
    },
  };
}

describe('principal-lane dispatch-unknown notification', () => {
  it('keeps the durable notice after delivery failure and clears it only after success', async () => {
    const { session, notice } = fixture();
    const failedReply = vi.fn(async () => {
      throw new Error('synthetic delivery failure');
    });

    await notifyDispatchUnknown('app-principal-lane-callbacks', notice, failedReply as any);
    expect(sessionStore.getSession(session.sessionId)?.principalLaneDispatchUnknownNotices)
      .toMatchObject([{ id: notice.recordId, noticePending: true }]);

    const successfulReply = vi.fn(async () => 'om_notice');
    await notifyDispatchUnknown('app-principal-lane-callbacks', notice, successfulReply as any);
    expect(successfulReply).toHaveBeenCalledWith(
      session.chatId,
      expect.stringContaining('没有重放'),
      'text',
      'app-principal-lane-callbacks',
    );
    expect(sessionStore.getSession(session.sessionId)?.principalLaneDispatchUnknownNotices)
      .toBeUndefined();

    await notifyDispatchUnknown('app-principal-lane-callbacks', notice, successfulReply as any);
    expect(successfulReply).toHaveBeenCalledTimes(1);
  });
});

describe('principal-lane capacity rejection notification', () => {
  it('retains a terminal notice across delivery failure and startup recovery, then clears it after success', async () => {
    const { session, notice: unknownNotice } = fixture();
    const recordId = principalLaneCapacityRejectionNoticeId(session.sessionId, 'turn-capacity');
    session.principalLaneCapacityRejectionNotices = [{
      version: 1,
      id: recordId,
      turnId: 'turn-capacity',
      caller: unknownNotice.caller,
      reason: 'submission_requires_reconciliation',
      detectedAt: '2026-09-22T00:00:02.000Z',
      noticePending: true,
    }];
    sessionStore.updateSession(session);
    const notice = {
      kind: 'principal_lane_capacity_rejection' as const,
      sessionId: session.sessionId,
      recordId,
      turnId: 'turn-capacity',
      caller: unknownNotice.caller,
      reason: 'submission_requires_reconciliation',
      noticePending: true,
    };

    const failedReply = vi.fn(async () => { throw new Error('synthetic capacity notice failure'); });
    await notifyCapacityRejection('app-principal-lane-callbacks', notice, failedReply as any);
    expect(sessionStore.getSession(session.sessionId)?.principalLaneCapacityRejectionNotices)
      .toMatchObject([{ id: recordId, noticePending: true }]);
    expect(reconcilePrincipalLaneRecovery(sessionStore.getSession(session.sessionId)!, '2026-09-22T00:01:00.000Z').notices)
      .toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'principal_lane_capacity_rejection', recordId })]));

    const successfulReply = vi.fn(async () => 'om_capacity_notice');
    await notifyCapacityRejection('app-principal-lane-callbacks', notice, successfulReply as any);
    expect(successfulReply).toHaveBeenCalledWith(
      session.chatId,
      expect.stringContaining('/close'),
      'text',
      'app-principal-lane-callbacks',
      undefined,
      { uuid: expect.stringMatching(/^capacity_rejected_/) },
    );
    expect(sessionStore.getSession(session.sessionId)?.principalLaneCapacityRejectionNotices)
      .toBeUndefined();
    expect(reconcilePrincipalLaneRecovery(sessionStore.getSession(session.sessionId)!, '2026-09-22T00:02:00.000Z').notices)
      .not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'principal_lane_capacity_rejection' })]));

    await notifyCapacityRejection('app-principal-lane-callbacks', notice, successfulReply as any);
    expect(successfulReply).toHaveBeenCalledTimes(1);
  });
});
