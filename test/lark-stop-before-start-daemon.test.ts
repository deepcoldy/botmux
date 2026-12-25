/**
 * Real daemon inbound integration tests (`__testOnly_handleThreadReply`) for
 * stopping a pending pre-worker opening request:
 *  - `noteInboundStopBeforeAdmission` authorization & pre-admission `/stop`
 *  - Replacement message arriving after Stop while worktree is still building
 *  - Strict FIFO tail preservation when a third message arrives after M1 is
 *    stopped while M2 is already queued in `queuedActivationTail`
 *
 * Uses controllable deferred promises (no wall-clock sleeps) and isolated
 * temp session storage.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from './helpers/feedback-deferred.js';

const clientMocks = vi.hoisted(() => ({
  replyMessage: vi.fn(async () => 'om_reply'),
  sendMessage: vi.fn(async () => 'om_msg'),
  updateMessage: vi.fn(async () => undefined),
  deleteMessage: vi.fn(async () => true),
  addReaction: vi.fn(async () => 'r1'),
  deleteReaction: vi.fn(async () => undefined),
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

const defaultWorktreeMocks = vi.hoisted(() => ({
  maybeCreateDefaultWorktree: vi.fn(),
}));

vi.mock('../src/services/default-worktree.js', async () => {
  const actual = await vi.importActual<any>('../src/services/default-worktree.js');
  return {
    ...actual,
    maybeCreateDefaultWorktree: defaultWorktreeMocks.maybeCreateDefaultWorktree,
  };
});

const sessionManagerMocks = vi.hoisted(() => ({
  getAvailableBots: vi.fn(),
}));

vi.mock('../src/core/session-manager.js', async () => {
  const actual = await vi.importActual<any>('../src/core/session-manager.js');
  return {
    ...actual,
    getAvailableBots: sessionManagerMocks.getAvailableBots,
  };
});

const workerPoolMocks = vi.hoisted(() => ({
  forkWorker: vi.fn(),
  sendWorkerSessionInput: vi.fn(),
}));

vi.mock('../src/core/worker-pool.js', async () => {
  const actual = await vi.importActual<any>('../src/core/worker-pool.js');
  return {
    ...actual,
    forkWorker: workerPoolMocks.forkWorker,
    sendWorkerSessionInput: workerPoolMocks.sendWorkerSessionInput,
  };
});

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return {
    ...actual,
    replyMessage: clientMocks.replyMessage,
    sendMessage: clientMocks.sendMessage,
    updateMessage: clientMocks.updateMessage,
    deleteMessage: clientMocks.deleteMessage,
    addReaction: clientMocks.addReaction,
    deleteReaction: clientMocks.deleteReaction,
  };
});

import { registerBot, getBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import { withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import {
  commitPendingOpeningCancellation,
  settleCancelledPendingOpeningInCommit,
} from '../src/core/pending-opening-stop.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import {
  __testOnly_activeSessions as daemonActiveSessions,
  __testOnly_handleThreadReply as daemonHandleThreadReply,
} from '../src/daemon.js';
import { runAutoWorktreeCommit, commitRepoSelection } from '../src/im/lark/card-handler.js';
import { AutoWorktreeFailClosedError } from '../src/services/default-worktree.js';
import {
  canPrepareQueuedActivationTailTurn,
  promoteQueuedActivationTail,
} from '../src/core/worker-pool.js';

const APP_ID = 'cli_stop_pre_daemon';
const CHAT_ID = 'oc_stop_pre_daemon_chat';
const OWNER = 'ou_owner_daemon';
const STRANGER = 'ou_stranger_daemon';

const tempDirs: string[] = [];
const registeredKeys: string[] = [];

function makeTextEvent(rootId: string, messageId: string, senderOpenId: string, text: string) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: senderOpenId } },
    message: {
      message_id: messageId,
      root_id: rootId,
      parent_id: rootId,
      chat_id: CHAT_ID,
      chat_type: 'group',
      message_type: 'text',
      content: JSON.stringify({ text }),
      create_time: String(Date.now()),
    },
  };
}

function makeCtx(rootId: string, messageId: string) {
  return {
    larkAppId: APP_ID,
    chatId: CHAT_ID,
    chatType: 'group' as const,
    scope: 'thread' as const,
    anchor: rootId,
    replyRootId: rootId,
    messageId,
  } as any;
}

function createPendingDaemonSession(rootId: string, opts: {
  sessionId: string;
  turnId: string;
  worktreeCreating?: boolean;
  pendingRepoCommitInFlight?: boolean;
  queuedActivationTail?: any[];
}): DaemonSession {
  const session = sessionStore.createSession(
    CHAT_ID,
    rootId,
    'initial request',
    '/repos/alpha',
    'thread',
    APP_ID,
    'group',
    OWNER,
    'claude-code',
  );
  session.queued = true;
  session.queuedPrompt = 'initial request';
  session.pendingRepoSetup = {
    mode: 'auto_worktree',
    linkRefMode: 'disabled',
    prompt: 'initial request',
    turnId: opts.turnId,
    baseDir: '/repos/alpha',
  };
  if (opts.queuedActivationTail) {
    session.queuedActivationTail = opts.queuedActivationTail;
  }
  sessionStore.updateSession(session);

  const ds: DaemonSession = {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: CHAT_ID,
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: false,
    pendingRepo: true,
    worktreeCreating: opts.worktreeCreating ?? false,
    pendingRepoCommitInFlight: opts.pendingRepoCommitInFlight ?? false,
    pendingPrompt: 'initial request',
    pendingTurnId: opts.turnId,
    workingDir: '/repos/alpha',
    ownerOpenId: OWNER,
  } as DaemonSession;
  const key = sessionKey(rootId, APP_ID);
  daemonActiveSessions.set(key, ds);
  registeredKeys.push(key);
  return ds;
}

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-stop-pre-daemon-'));
  tempDirs.push(dir);
  config.session.dataDir = dir;
  sessionStore.init(APP_ID);
  vi.clearAllMocks();
  defaultWorktreeMocks.maybeCreateDefaultWorktree.mockReset();
  sessionManagerMocks.getAvailableBots.mockReset().mockResolvedValue([]);
  workerPoolMocks.forkWorker.mockReset();
  workerPoolMocks.sendWorkerSessionInput.mockReset();
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    allowedUsers: [OWNER],
    defaultWorkingDir: '/repos/alpha',
    defaultWorkingDirAutoWorktree: true,
    replyCardMode: 'unified',
  } as any);
});

afterEach(() => {
  while (registeredKeys.length > 0) {
    daemonActiveSessions.delete(registeredKeys.pop()!);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('daemon inbound routing for Feishu stop-before-start', () => {
  it('pre-marks /stop via noteInboundStopBeforeAdmission only for authorized users while withBotTurnMutation is held', async () => {
    const rootId = 'om_root_preadm';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-preadm',
      turnId: 'om_open_preadm',
      pendingRepoCommitInFlight: true,
    });

    const gate = deferred<void>();
    const mutation = withBotTurnMutation(APP_ID, async () => {
      await gate.promise;
    });

    // 1) Unauthorized user sending /stop MUST NOT pre-cancel the pending opening
    const unauthStop = daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_stop_stranger', STRANGER, '/stop'),
      makeCtx(rootId, 'om_stop_stranger'),
    );
    await Promise.resolve();
    expect(ds.pendingOpeningStop).toBeUndefined();

    // 2) Authorized owner sending /stop DOES pre-mark pendingOpeningStop before admission unblocks
    const ownerStop = daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_stop_owner', OWNER, '/stop'),
      makeCtx(rootId, 'om_stop_owner'),
    );
    await vi.waitFor(() => expect(ds.pendingOpeningStop?.cancelledByMessageIds).toEqual(['om_stop_owner']));
    expect(ds.pendingOpeningStop?.turnId).toBe('om_open_preadm');
    expect(ds.pendingOpeningStop?.committed).toBe(false);

    gate.resolve();
    await Promise.allSettled([mutation, unauthStop, ownerStop]);
    // Once admission unblocked, /stop committed the cancellation and replied
    expect(ds.pendingOpeningStop?.committed).toBe(true);
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.session.cancelledActivationTurnIds).toContain('om_open_preadm');
  });

  it('replaces a stopped opening cleanly when a subsequent message arrives during worktreeCreating (no tail)', async () => {
    const rootId = 'om_root_replace';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-replace',
      turnId: 'om_open_m1',
      worktreeCreating: true,
    });

    const stopRes = commitPendingOpeningCancellation(ds);
    expect(stopRes.cancelled).toBe(true);
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.pendingOpeningStop?.committed).toBe(true);
    expect(ds.pendingOpeningStop?.setupMeta?.mode).toBe('auto_worktree');

    // User sends M2 while worktree is still building
    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_open_m2', OWNER, 'actually fix lint instead'),
      makeCtx(rootId, 'om_open_m2'),
    );

    expect(ds.pendingOpeningStop).toBeUndefined();
    expect(ds.pendingPrompt).toBe('actually fix lint instead');
    expect(ds.pendingTurnId).toBe('om_open_m2');
    expect(ds.session.pendingRepoSetup?.mode).toBe('auto_worktree');
    expect(ds.session.pendingRepoSetup?.baseDir).toBe('/repos/alpha');
    expect(ds.session.pendingRepoSetup?.turnId).toBe('om_open_m2');
    expect(ds.session.pendingRepoSetup?.prompt).toBe('actually fix lint instead');
    expect(ds.session.queuedActivationTail ?? []).toHaveLength(0);
  });

  it('appends M3 behind User B (M2) in queuedActivationTail instead of overtaking the cancelled M1 slot (strict FIFO)', async () => {
    const rootId = 'om_root_fifo';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-fifo',
      turnId: 'om_open_m1_fifo',
      worktreeCreating: true,
    });

    // User B sends M2 through the real inbound handler while M1 is pending
    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_m2_user_b', OWNER, 'User B queued second'),
      makeCtx(rootId, 'om_m2_user_b'),
    );
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_m2_user_b']);

    // Stop M1 while M2 is already queued behind it
    const stopRes = commitPendingOpeningCancellation(ds);
    expect(stopRes.cancelled).toBe(true);
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_m2_user_b']);

    // M3 arrives while worktree is still building: MUST queue AFTER M2, never take M1's opening slot!
    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_m3_later', OWNER, 'third message after M2'),
      makeCtx(rootId, 'om_m3_later'),
    );

    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual([
      'om_m2_user_b',
      'om_m3_later',
    ]);
    expect(ds.session.cancelledActivationTurnIds).toContain('om_open_m1_fifo');
  });

  it('preserves a replacement admitted while fail-closed waits for the cancelled-card PATCH', async () => {
    const rootId = 'om_root_fail_closed_replace';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-fail-closed-replace',
      turnId: 'om_fail_closed_m1',
    });
    let rejectWorktree!: (reason: AutoWorktreeFailClosedError) => void;
    // Attach a no-op rejection handler up front: under loaded bun shards the
    // run's await reaction can be scheduled after the rejection is reported as
    // unhandled. The run still consumes the same rejection below.
    const worktreeGate = new Promise<{ dir: string }>((_resolve, reject) => {
      rejectWorktree = reject;
    });
    worktreeGate.catch(() => {});
    defaultWorktreeMocks.maybeCreateDefaultWorktree.mockReturnValueOnce(worktreeGate);
    const notify = vi.fn(async () => undefined);
    const run = runAutoWorktreeCommit({
      ds,
      anchor: rootId,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      title: 'initial request',
      prompt: 'initial request',
      operatorOpenId: OWNER,
      activeSessions: daemonActiveSessions,
      notify,
      force: true,
    });
    await vi.waitFor(() => expect(clientMocks.replyMessage).toHaveBeenCalledTimes(1));
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);

    const patchGate = deferred<void>();
    clientMocks.updateMessage.mockImplementationOnce(() => patchGate.promise);
    rejectWorktree(new AutoWorktreeFailClosedError('git worktree add failed'));
    await vi.waitFor(() => expect(clientMocks.updateMessage).toHaveBeenCalledTimes(1));

    // The real inbound path durably stages M2 while M1's cancelled card is
    // still waiting on the network. M1's fail-closed cleanup must not close it.
    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_fail_closed_m2', OWNER, 'replacement must survive'),
      makeCtx(rootId, 'om_fail_closed_m2'),
    );
    expect(ds.pendingPrompt).toBe('replacement must survive');
    expect(ds.session.pendingRepoSetup?.turnId).toBe('om_fail_closed_m2');
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup?.turnId)
      .toBe('om_fail_closed_m2');

    patchGate.resolve();
    await run;

    expect(daemonActiveSessions.get(sessionKey(rootId, APP_ID))).toBe(ds);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingPrompt).toBe('replacement must survive');
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('active');
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup?.prompt)
      .toBe('replacement must survive');
  });

  it('records two real inbound /stop messages for the same cancelled opening without interrupting M2', async () => {
    const rootId = 'om_root_duplicate_stop';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-duplicate-stop',
      turnId: 'om_duplicate_m1',
      queuedActivationTail: [{
        id: 'tail-duplicate-m2', order: 1, turnId: 'om_duplicate_m2',
        userPrompt: 'M2 must run', enqueuedAt: Date.now(),
        cliInput: { content: '<followup>M2 must run</followup>' },
      }],
    });
    const botsGate = deferred<any[]>();
    sessionManagerMocks.getAvailableBots.mockReturnValueOnce(botsGate.promise);
    workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });
    const commit = commitRepoSelection({
      ds, rootId, larkAppId: APP_ID, operatorOpenId: OWNER,
      activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
    }, '/worktrees/wt-duplicate-stop', 'wt-duplicate-stop', { suppressConfirmReply: true });
    await vi.waitFor(() => expect(sessionManagerMocks.getAvailableBots).toHaveBeenCalledTimes(1));

    const stop1 = daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_stop_duplicate_1', OWNER, '/stop'),
      makeCtx(rootId, 'om_stop_duplicate_1'),
    );
    const stop2 = daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_stop_duplicate_2', OWNER, '/stop'),
      makeCtx(rootId, 'om_stop_duplicate_2'),
    );
    await vi.waitFor(() => expect(ds.pendingOpeningStop?.cancelledByMessageIds).toEqual([
      'om_stop_duplicate_1', 'om_stop_duplicate_2',
    ]));

    botsGate.resolve([]);
    await Promise.all([commit, stop1, stop2]);

    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[2]?.turnId).toBe('om_duplicate_m2');
    expect(workerPoolMocks.sendWorkerSessionInput).not.toHaveBeenCalled();
    expect(ds.pendingOpeningStopReceipt).toBeUndefined();
  });

  it('preserves a replacement when stop arrives only after fail-closed started its failure notification', async () => {
    const rootId = 'om_root_fail_closed_late_stop';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-fail-closed-late-stop',
      turnId: 'om_fail_closed_late_m1',
    });
    getBot(APP_ID).config.defaultWorkingDirAutoWorktreeNotify = false;
    let rejectWorktree!: (reason: AutoWorktreeFailClosedError) => void;
    const worktreeGate = new Promise<{ dir: string }>((_resolve, reject) => {
      rejectWorktree = reject;
    });
    worktreeGate.catch(() => {});
    defaultWorktreeMocks.maybeCreateDefaultWorktree.mockReturnValueOnce(worktreeGate);
    const notifyGate = deferred<void>();
    const notify = vi.fn(() => notifyGate.promise);
    const run = runAutoWorktreeCommit({
      ds, anchor: rootId, larkAppId: APP_ID, baseDir: '/repos/alpha',
      title: 'initial request', prompt: 'initial request', operatorOpenId: OWNER,
      activeSessions: daemonActiveSessions, notify, force: true,
    });
    await vi.waitFor(() => expect(defaultWorktreeMocks.maybeCreateDefaultWorktree).toHaveBeenCalledTimes(1));
    rejectWorktree(new AutoWorktreeFailClosedError('git worktree add failed'));
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));

    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_stop_fail_closed_late', OWNER, '/stop'),
      makeCtx(rootId, 'om_stop_fail_closed_late'),
    );
    expect(ds.session.cancelledActivationTurnIds).toContain('om_fail_closed_late_m1');
    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_fail_closed_late_m2', OWNER, 'late replacement must survive'),
      makeCtx(rootId, 'om_fail_closed_late_m2'),
    );
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup?.turnId)
      .toBe('om_fail_closed_late_m2');

    notifyGate.resolve();
    await run;

    expect(daemonActiveSessions.get(sessionKey(rootId, APP_ID))).toBe(ds);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingPrompt).toBe('late replacement must survive');
    expect(sessionStore.getSession(ds.session.sessionId)?.status).toBe('active');
  });

  async function settleWithRealPreflight(ds: DaemonSession, turnId: string) {
    const ensureSessionWhiteboard = vi.fn();
    const prepareTurn = vi.fn(async () => undefined);
    const outcome = await settleCancelledPendingOpeningInCommit(ds, {
      expectedTurnId: turnId,
      pinWorkingDir: () => {},
      ensureSessionWhiteboard,
      prepareTurn,
      canPrepareTurn: canPrepareQueuedActivationTailTurn,
      isStillCurrent: () => true,
      isCodexApp: false,
      promoteQueuedActivationTail,
      forkWorker: workerPoolMocks.forkWorker,
      markInitialUserTurnPending: () => {},
      publishAttentionPatch: () => {},
    });
    return { outcome, ensureSessionWhiteboard, prepareTurn };
  }

  it('does not prepare or publish identity before rejecting an assistant-owner mismatch', async () => {
    const rootId = 'om_root_preflight_owner';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-preflight-owner',
      turnId: 'om_preflight_m1',
      queuedActivationTail: [{
        id: 'tail-preflight-owner', order: 1, turnId: 'om_preflight_m2',
        userPrompt: 'M2 owner changed', cliInput: { content: 'M2 owner changed' },
      }],
    });
    getBot(APP_ID).config.assistantMode = true;
    ds.session.chatType = 'p2p';
    ds.chatType = 'p2p';
    ds.session.assistantOwnerOpenId = 'ou_previous_owner';
    ds.session.sandboxWithholdBotSecret = true;
    sessionStore.updateSession(ds.session);
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);

    const { outcome, ensureSessionWhiteboard, prepareTurn } = await settleWithRealPreflight(ds, 'om_preflight_m1');

    expect(outcome.kind).toBe('cancelled_idle');
    expect(ensureSessionWhiteboard).not.toHaveBeenCalled();
    expect(prepareTurn).not.toHaveBeenCalled();
    expect(workerPoolMocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_preflight_m2']);
    expect(ds.session.pendingRepoSetup).toMatchObject({ mode: 'auto_worktree', prompt: '' });
  });

  it('does not prepare identity on the old runtime for a replacement-owned tail head', async () => {
    const rootId = 'om_root_preflight_runtime';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-preflight-runtime',
      turnId: 'om_preflight_runtime_m1',
      queuedActivationTail: [{
        id: 'tail-preflight-runtime', order: 1, turnId: 'om_preflight_runtime_m2',
        userPrompt: 'M2 belongs to replacement runtime', cliInput: { content: 'M2 replacement runtime' },
        ownerRuntime: 'new',
      }],
    });
    ds.pendingSuspendReason = 'cli_install_changed';
    ds.workerGeneration = 3;
    ds.pendingSuspendGeneration = 3;
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);

    const { outcome, ensureSessionWhiteboard, prepareTurn } = await settleWithRealPreflight(ds, 'om_preflight_runtime_m1');

    expect(outcome.kind).toBe('cancelled_idle');
    expect(ensureSessionWhiteboard).not.toHaveBeenCalled();
    expect(prepareTurn).not.toHaveBeenCalled();
    expect(workerPoolMocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.quarantinedActivationTailPromotion).toBe(true);
    expect(ds.session.queuedActivationTail?.map(entry => entry.turnId)).toEqual(['om_preflight_runtime_m2']);
    expect(ds.session.pendingRepoSetup).toMatchObject({ mode: 'auto_worktree', prompt: '' });
  });

  it('clears cancelled substitute key and keeps per-requester codexAppSubstituteKey isolated across replacement and queued tail', async () => {
    const alice = 'ou_alice_sub';
    const bob = 'ou_bob_sub';
    const targetOwner = 'ou_target_owner';
    const aliceKey = JSON.stringify([alice, null, targetOwner, null, null]);
    const bobKey = JSON.stringify([bob, null, targetOwner, null, null]);
    const subTrigger = {
      target: { openId: targetOwner },
      observedMention: { openId: targetOwner },
    } as any;

    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      allowedUsers: [OWNER, alice, bob],
      defaultWorkingDir: '/repos/alpha',
      defaultWorkingDirAutoWorktree: true,
      codexAppSubstituteSteer: true,
    } as any);

    // 1) Cancelling Alice's substitute opening clears pendingCodexAppSubstituteKey;
    //    different requester Bob replacing it gets Bob's own key (and retains auto_worktree setup).
    const rootReplace = 'om_root_sub_replace';
    const dsReplace = createPendingDaemonSession(rootReplace, {
      sessionId: 'sess-sub-replace',
      turnId: 'om_sub_m1_alice',
      worktreeCreating: true,
    });
    dsReplace.session.cliId = 'codex-app';
    dsReplace.pendingCodexAppSubstituteKey = aliceKey;
    dsReplace.session.pendingRepoSetup!.codexAppSubstituteKey = aliceKey;
    sessionStore.updateSession(dsReplace.session);

    expect(commitPendingOpeningCancellation(dsReplace).cancelled).toBe(true);
    expect(dsReplace.pendingCodexAppSubstituteKey).toBeUndefined();
    expect(dsReplace.session.pendingRepoSetup?.codexAppSubstituteKey).toBeUndefined();

    await daemonHandleThreadReply(
      makeTextEvent(rootReplace, 'om_sub_m2_bob', bob, '@owner follow up from Bob'),
      { ...makeCtx(rootReplace, 'om_sub_m2_bob'), substituteTrigger: subTrigger },
    );

    expect(dsReplace.pendingTurnId).toBe('om_sub_m2_bob');
    expect(dsReplace.pendingCodexAppSubstituteKey).toBe(bobKey);
    expect(dsReplace.pendingCodexAppSteerable).toBeUndefined();
    expect(dsReplace.session.pendingRepoSetup?.mode).toBe('auto_worktree');
    expect(dsReplace.session.pendingRepoSetup?.codexAppSubstituteKey).toBe(bobKey);

    // Same requester Bob sending a second consecutive substitute follow-up keeps
    // Bob's identical codexAppSubstituteKey in queuedActivationTail; a different
    // requester Alice gets Alice's distinct key strictly behind Bob in FIFO order.
    await daemonHandleThreadReply(
      makeTextEvent(rootReplace, 'om_sub_m3_bob_cont', bob, '@owner second detail from Bob'),
      { ...makeCtx(rootReplace, 'om_sub_m3_bob_cont'), substituteTrigger: subTrigger },
    );
    await daemonHandleThreadReply(
      makeTextEvent(rootReplace, 'om_sub_m4_alice_other', alice, '@owner separate question from Alice'),
      { ...makeCtx(rootReplace, 'om_sub_m4_alice_other'), substituteTrigger: subTrigger },
    );

    expect(dsReplace.session.queuedActivationTail?.map(entry => ({
      turnId: entry.turnId,
      substituteKey: entry.cliInput.codexAppSubstituteKey,
    }))).toEqual([
      { turnId: 'om_sub_m3_bob_cont', substituteKey: bobKey },
      { turnId: 'om_sub_m4_alice_other', substituteKey: aliceKey },
    ]);

    // 2) Stopping Bob's opening while tail [M3(Bob), M4(Alice)] is present clears
    //    opening buffers without dropping or reordering queued tail entries, and
    //    a later plain human turn from Bob queues behind M4 without inheriting a substitute key.
    expect(commitPendingOpeningCancellation(dsReplace).cancelled).toBe(true);
    expect(dsReplace.pendingCodexAppSubstituteKey).toBeUndefined();

    await daemonHandleThreadReply(
      makeTextEvent(rootReplace, 'om_sub_m5_bob_plain', bob, 'plain human follow-up'),
      makeCtx(rootReplace, 'om_sub_m5_bob_plain'),
    );

    expect(dsReplace.pendingPrompt).toBeUndefined();
    expect(dsReplace.session.queuedActivationTail?.map(entry => ({
      turnId: entry.turnId,
      substituteKey: entry.cliInput.codexAppSubstituteKey,
      steerable: entry.cliInput.codexAppSteerable,
    }))).toEqual([
      { turnId: 'om_sub_m3_bob_cont', substituteKey: bobKey, steerable: undefined },
      { turnId: 'om_sub_m4_alice_other', substituteKey: aliceKey, steerable: undefined },
      { turnId: 'om_sub_m5_bob_plain', substituteKey: undefined, steerable: true },
    ]);
  });
});
