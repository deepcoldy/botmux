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
  pendingOpeningTurnId,
  persistedCancelledCardTurnId,
  settleCancelledPendingOpeningInCommit,
  shouldSettleCancelledOpeningInCommit,
} from '../src/core/pending-opening-stop.js';
import { restorePendingRepoRuntime } from '../src/core/pending-repo-journal.js';
import {
  registerActiveIdentityTurn,
  activeIdentityTurns,
  clearActiveIdentityTurns,
} from '../src/core/active-identity-turns.js';
import {
  writeSessionIdentity,
  readSessionIdentityBodyForInvalidation,
} from '../src/core/cli-identity.js';
import {
  rememberLarkToolDelegation,
  getLarkToolDelegation,
} from '../src/core/lark-tool-delegation.js';
import {
  writePromptContext,
  claimPromptContext,
  fingerprintPromptText,
} from '../src/services/prompt-context-store.js';
import { sessionCloseBusyState } from '../src/core/session-close-busy.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import {
  __testOnly_activeSessions as daemonActiveSessions,
  __testOnly_clearPendingRepoStateForNotifierAdopt as clearPendingRepoStateForNotifierAdopt,
  __testOnly_handleThreadReply as daemonHandleThreadReply,
} from '../src/daemon.js';
import {
  runAutoWorktreeCommit,
  commitRepoSelection,
  handleCardAction,
  noteCardStopBeforeAdmission,
} from '../src/im/lark/card-handler.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { updateTurnReplyPreparationStage } from '../src/core/turn-reply-card.js';
import { localeForBot, t } from '../src/i18n/index.js';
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
const originalDataDir = config.session.dataDir;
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
  config.session.dataDir = originalDataDir;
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

  it('upgrades the first promoted tail turn to a full new-topic opening with original identity/resources while keeping M3 as a FIFO follow-up', async () => {
    const userB = 'ou_user_b_open_upgrade';
    const userC = 'ou_user_c_fifo_followup';
    const peerBotOpenId = 'ou_peer_bot_open_upgrade';
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      allowedUsers: [OWNER, userB, userC],
      defaultWorkingDir: '/repos/alpha',
      defaultWorkingDirAutoWorktree: true,
      replyCardMode: 'unified',
    } as any);
    sessionManagerMocks.getAvailableBots.mockResolvedValue([
      { name: 'PeerBot', displayName: 'PeerBot', openId: peerBotOpenId },
    ]);

    const rootId = 'om_root_open_upgrade';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-open-upgrade',
      turnId: 'om_open_m1_upgrade',
      worktreeCreating: true,
    });
    ds.session.cliId = 'codex';
    sessionStore.updateSession(ds.session);

    // User B sends M2 with a mention; User C sends M3 strictly behind M2.
    await daemonHandleThreadReply(
      {
        sender: { sender_type: 'user', sender_id: { open_id: userB } },
        message: {
          message_id: 'om_m2_open_upgrade',
          root_id: rootId,
          parent_id: rootId,
          chat_id: CHAT_ID,
          chat_type: 'group',
          message_type: 'text',
          content: JSON.stringify({ text: '@_user_1 please inspect build logs' }),
          mentions: [{ key: '@_user_1', id: { open_id: peerBotOpenId }, name: 'PeerBot' }],
          create_time: String(Date.now()),
        },
      },
      makeCtx(rootId, 'om_m2_open_upgrade'),
    );
    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_m3_fifo_followup', userC, 'third turn stays follow-up'),
      makeCtx(rootId, 'om_m3_fifo_followup'),
    );

    // Simulate an attachment captured on M2's openingSource (as parsed from image/file message).
    const m2Tail = ds.session.queuedActivationTail?.find(e => e.turnId === 'om_m2_open_upgrade');
    expect(m2Tail?.openingSource?.sender?.openId).toBe(userB);
    m2Tail!.openingSource = {
      ...m2Tail!.openingSource,
      attachments: [{ type: 'image', name: 'build-err.png', path: '/tmp/build-err.png' }],
    };
    sessionStore.updateSession(ds.session);

    // Stop M1, then commit repo selection.
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });

    await commitRepoSelection(
      {
        ds, rootId, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/worktrees/wt-open-upgrade',
      'wt-open-upgrade',
      { suppressConfirmReply: true },
    );

    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    const [, forkedInput, forkedTurnOpts] = workerPoolMocks.forkWorker.mock.calls[0]!;
    expect(forkedInput.isFollowUp).not.toBe(true);
    expect(forkedInput.content).toContain('<botmux_routing>');
    expect(forkedInput.content).toContain('<botmux_builtin_skills>');
    expect(forkedInput.content).toContain('please inspect build logs');
    expect(forkedInput.content).toContain(`open_id="${userB}"`);
    expect(forkedInput.content).toContain('PeerBot');
    expect(forkedInput.content).toContain('/tmp/build-err.png');
    expect(forkedInput.content).not.toContain('initial request');
    expect(forkedTurnOpts?.turnId).toBe('om_m2_open_upgrade');
    expect(forkedTurnOpts?.trustedCaller?.requestUserOpenId).toBe(userB);

    // Negative control: M3 remains queued behind M2 as an ordinary follow-up with User C's identity.
    expect(ds.session.queuedActivationTail?.map(e => ({
      turnId: e.turnId,
      isFollowUp: e.cliInput.isFollowUp,
      caller: e.cliInput.trustedCaller?.requestUserOpenId,
    }))).toEqual([
      { turnId: 'om_m3_fifo_followup', isFollowUp: true, caller: userC },
    ]);
  });

  it('aborts opening rebuild when roster lookup fails and retries the exact tail head', async () => {
    const rootId = 'om_root_roster_down';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-roster-down',
      turnId: 'om_open_m1_roster',
      worktreeCreating: true,
      queuedActivationTail: [{
        id: 'tail-roster-m2', order: 1, turnId: 'om_m2_roster',
        userPrompt: 'M2 must keep its opening context',
        enqueuedAt: Date.now(),
        cliInput: { content: '<followup>M2 must keep its opening context</followup>', isFollowUp: true },
        openingSource: { sender: { openId: OWNER, type: 'user' } },
      }] as any,
    });
    ds.session.cliId = 'codex';
    let rosterCalls = 0;
    sessionManagerMocks.getAvailableBots.mockImplementation(async () => {
      rosterCalls += 1;
      if (rosterCalls === 1) throw new Error('roster unavailable');
      return [{ name: 'PeerBot', displayName: 'PeerBot', openId: 'ou_peer_roster' }];
    });

    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });

    const commitDeps = {
      ds, rootId, larkAppId: APP_ID, operatorOpenId: OWNER,
      activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
    };
    const commitOpts = { suppressConfirmReply: true };

    // Roster failure aborts before promotion: tail and stripped setup survive, no fork.
    await expect(commitRepoSelection(commitDeps, '/worktrees/wt-roster', 'wt-roster', commitOpts))
      .rejects.toThrow('roster unavailable');
    expect(workerPoolMocks.forkWorker).not.toHaveBeenCalled();
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_m2_roster']);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.session.pendingRepoSetup).toBeTruthy();

    // Exact retry rebuilds the opening and forks the same tail turn id.
    const retried = await commitRepoSelection(commitDeps, '/worktrees/wt-roster', 'wt-roster', commitOpts);
    expect(retried).toBe(true);
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    const [, forkedInput, forkedOpts] = workerPoolMocks.forkWorker.mock.calls[0]!;
    expect(forkedInput.isFollowUp).not.toBe(true);
    expect(forkedInput.content).toContain('<botmux_routing>');
    expect(forkedOpts?.turnId).toBe('om_m2_roster');
    expect(ds.session.queuedActivationTail).toBeUndefined();
  });

  it('rebuilds Codex App clean opening sidecar & preserves substitute key and attachments across SQLite reload', async () => {
    const bob = 'ou_bob_codex_app_upgrade';
    const targetOwner = 'ou_target_codex_app_upgrade';
    const bobKey = JSON.stringify([bob, null, targetOwner, null, null]);
    const subTrigger = {
      target: { openId: targetOwner },
      observedMention: { openId: targetOwner },
    } as any;
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      allowedUsers: [OWNER, bob],
      defaultWorkingDir: '/repos/alpha',
      defaultWorkingDirAutoWorktree: true,
      codexAppCleanInput: true,
      codexAppSubstituteSteer: true,
    } as any);
    sessionManagerMocks.getAvailableBots.mockResolvedValue([
      { name: 'HelperBot', displayName: 'HelperBot', openId: 'ou_helper_bot' },
    ]);

    const rootId = 'om_root_codex_app_upgrade';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-codex-app-upgrade',
      turnId: 'om_open_codex_m1',
      worktreeCreating: true,
    });
    ds.session.cliId = 'codex-app';
    sessionStore.updateSession(ds.session);

    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_m2_codex_upgrade', bob, '@owner inspect codex app screenshot'),
      { ...makeCtx(rootId, 'om_m2_codex_upgrade'), substituteTrigger: subTrigger },
    );
    const m2Entry = ds.session.queuedActivationTail![0]!;
    m2Entry.openingSource = {
      ...m2Entry.openingSource,
      attachments: [{ type: 'image', name: 'ui.png', path: '/tmp/ui.png' }],
    };
    sessionStore.updateSession(ds.session);
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);

    // Reload from SQLite to simulate a daemon restart before commit.
    sessionStore.init(APP_ID);
    const reloaded = sessionStore.getSession(ds.session.sessionId)!;
    expect(reloaded.queuedActivationTail?.[0]?.openingSource?.attachments?.[0]?.path).toBe('/tmp/ui.png');
    ds.session = reloaded;

    workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });
    await commitRepoSelection(
      {
        ds, rootId, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/worktrees/wt-codex-upgrade',
      'wt-codex-upgrade',
      { suppressConfirmReply: true },
    );

    expect(ds.session.queuedActivationInput?.isFollowUp).not.toBe(true);
    expect(ds.session.queuedActivationInput?.codexAppSubstituteKey).toBe(bobKey);
    expect(ds.session.queuedActivationInput?.content).toContain('<available_bots');
    expect(ds.session.queuedActivationInput?.content).toContain('HelperBot');
    expect(ds.session.queuedActivationInput?.content).toContain('<substitute_trigger>');
    expect(ds.session.queuedActivationInput?.content).toContain('/tmp/ui.png');
    expect(ds.session.queuedActivationInput?.codexAppInput?.localImages).toEqual([
      expect.objectContaining({ path: '/tmp/ui.png' }),
    ]);
    const ledgerEntry = ds.session.codexAppDispatchLedger?.find(e => e.turnId === 'om_m2_codex_upgrade');
    expect(ledgerEntry?.codexAppSubstituteKey).toBe(bobKey);
    expect(ledgerEntry?.content).toContain('<available_bots');
    expect(ledgerEntry?.codexAppInput?.localImages).toEqual([
      expect.objectContaining({ path: '/tmp/ui.png' }),
    ]);
  });

  it('does not double-wrap M2 or lose turnId when forkWorker throws after tail promotion (both with empty tail and with later M3 in FIFO)', async () => {
    const userB = 'ou_user_b_retry';
    const userC = 'ou_user_c_retry';
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      allowedUsers: [OWNER, userB, userC],
      defaultWorkingDir: '/repos/alpha',
      defaultWorkingDirAutoWorktree: true,
    } as any);

    // Case A: M2 is the ONLY tail entry -> after promotion queuedActivationTail is empty ->
    // forkWorker throws -> retry MUST still route to the promoted journal (not empty-start or double-wrap).
    const rootSolo = 'om_root_fork_throw_solo';
    const dsSolo = createPendingDaemonSession(rootSolo, {
      sessionId: 'sess-fork-throw-solo',
      turnId: 'om_open_m1_fork_throw_solo',
      worktreeCreating: true,
    });
    dsSolo.session.cliId = 'codex';
    sessionStore.updateSession(dsSolo.session);

    await daemonHandleThreadReply(
      makeTextEvent(rootSolo, 'om_m2_fork_throw_solo', userB, 'Solo M2 retry exact'),
      makeCtx(rootSolo, 'om_m2_fork_throw_solo'),
    );
    expect(commitPendingOpeningCancellation(dsSolo).cancelled).toBe(true);

    workerPoolMocks.forkWorker
      .mockImplementationOnce(() => { throw new Error('worker spawn failed solo'); })
      .mockImplementationOnce((target: DaemonSession) => {
        target.worker = { killed: false, send: vi.fn() } as any;
        return true;
      });

    await expect(commitRepoSelection(
      {
        ds: dsSolo, rootId: rootSolo, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/repos/alpha',
      'alpha',
      { suppressConfirmReply: true },
    )).rejects.toThrow('worker spawn failed solo');

    expect(dsSolo.pendingRepo).toBe(true);
    expect(dsSolo.pendingPrompt).toBeUndefined();
    expect(dsSolo.session.queuedActivationTail).toBeUndefined();
    expect(dsSolo.session.queuedActivationPending).toBe(true);

    const soloRetried = await commitRepoSelection(
      {
        ds: dsSolo, rootId: rootSolo, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/repos/alpha',
      'alpha',
      { suppressConfirmReply: true },
    );
    expect(soloRetried).toBe(true);
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    const [, soloFirstPrompt, soloFirstOpts] = workerPoolMocks.forkWorker.mock.calls[0]!;
    const [, soloSecondPrompt, soloSecondOpts] = workerPoolMocks.forkWorker.mock.calls[1]!;
    expect(soloSecondPrompt.content).toBe(soloFirstPrompt.content);
    expect(soloSecondPrompt.content.match(/<user_message>/g)?.length).toBe(1);
    expect(soloSecondOpts?.turnId).toBe('om_m2_fork_throw_solo');
    expect(soloSecondOpts?.turnId).toBe(soloFirstOpts?.turnId);
    expect(dsSolo.pendingRepo).toBe(false);

    // Case B: M3 arrives between forkWorker throw and retry -> M3 stays strictly behind M2 in FIFO.
    workerPoolMocks.forkWorker.mockReset();
    const rootId = 'om_root_fork_throw_retry';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-fork-throw-retry',
      turnId: 'om_open_m1_fork_throw',
      worktreeCreating: true,
    });
    ds.session.cliId = 'codex';
    sessionStore.updateSession(ds.session);

    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_m2_fork_throw', userB, 'M2 must not be double wrapped'),
      makeCtx(rootId, 'om_m2_fork_throw'),
    );
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);

    workerPoolMocks.forkWorker
      .mockImplementationOnce(() => { throw new Error('worker spawn failed'); })
      .mockImplementationOnce((target: DaemonSession) => {
        target.worker = { killed: false, send: vi.fn() } as any;
        return true;
      });

    await expect(commitRepoSelection(
      {
        ds, rootId, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/repos/alpha',
      'alpha',
      { suppressConfirmReply: true },
    )).rejects.toThrow('worker spawn failed');

    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.session.queued).toBe(false);
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationTurnId).toBe('om_m2_fork_throw');

    // M3 arriving before the retry MUST queue strictly behind the already-promoted M2.
    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_m3_behind_promoted', userC, 'M3 arrives before retry'),
      makeCtx(rootId, 'om_m3_behind_promoted'),
    );
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.session.queued).toBe(false);
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_m3_behind_promoted']);

    // Retry commitRepoSelection with a new target dir: replays exact M2 payload & turnId.
    const retried = await commitRepoSelection(
      {
        ds, rootId, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/repos/beta',
      'beta',
      { suppressConfirmReply: true },
    );

    expect(retried).toBe(true);
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    const [, firstPrompt, firstOpts] = workerPoolMocks.forkWorker.mock.calls[0]!;
    const [, secondPrompt, secondOpts] = workerPoolMocks.forkWorker.mock.calls[1]!;
    expect(secondPrompt.content).toBe(firstPrompt.content);
    expect(secondPrompt.content.match(/<user_message>/g)?.length).toBe(1);
    expect(secondOpts?.turnId).toBe('om_m2_fork_throw');
    expect(secondOpts?.turnId).toBe(firstOpts?.turnId);
    expect(secondOpts?.trustedCaller?.requestUserOpenId).toBe(userB);
    expect(ds.workingDir).toBe('/repos/beta');
    expect(ds.pendingRepo).toBe(false);
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_m3_behind_promoted']);
  });

  it('does not let a late pre-admission /stop or card stop_turn interrupt a notifier-adopted worker, while a new /stop after adoption still interrupts', async () => {
    const rootId = 'om_root_adopt_late_stop';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-adopt-late-stop',
      turnId: 'om_open_adopt_m1',
      pendingRepoCommitInFlight: true,
    });
    const store = new TurnReplyCardStore(config.session.dataDir);
    await store.prepare(
      { larkAppId: APP_ID, sessionId: ds.session.sessionId, turnId: 'om_open_adopt_m1' },
      { mode: 'unified', chatId: CHAT_ID, rootId },
    );
    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_adopt');
    await updateTurnReplyPreparationStage(ds, 'om_open_adopt_m1', 'worktree_preparing', rootId);

    const gate = deferred<void>();
    const mutation = withBotTurnMutation(APP_ID, async () => { await gate.promise; });

    // Pre-admission /stop AND pre-admission stop_turn both register against M1 while mutation is held.
    const lateSlashStop = daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_stop_late_adopt', OWNER, '/stop'),
      makeCtx(rootId, 'om_stop_late_adopt'),
    );
    const cardEvent = {
      operator: { open_id: OWNER },
      action: {
        value: {
          action: 'stop_turn',
          session_id: ds.session.sessionId,
          root_id: rootId,
          lark_app_id: APP_ID,
          chat_id: CHAT_ID,
          reply_card_turn_id: 'om_open_adopt_m1',
        },
      },
      context: { open_message_id: 'om_prep_card_adopt' },
    };
    expect(noteCardStopBeforeAdmission(cardEvent, daemonActiveSessions, APP_ID)).toBe(true);
    await vi.waitFor(() => expect(ds.pendingOpeningStop?.cancelledByMessageIds).toContain('om_stop_late_adopt'));

    // Notifier adoption clears pendingRepo and attaches a live adopted worker before stops wake.
    clearPendingRepoStateForNotifierAdopt(ds);
    ds.worker = { killed: false, send: vi.fn() } as any;
    ds.session.cliSessionId = 'adopted-live-thread';

    gate.resolve();
    await Promise.all([mutation, lateSlashStop]);

    const cardRes = await handleCardAction(
      cardEvent,
      {
        activeSessions: daemonActiveSessions,
        sessionReply: vi.fn(async () => 'om_reply'),
        getActiveCount: () => daemonActiveSessions.size,
        lastRepoScan: new Map(),
      },
      APP_ID,
    );

    expect(workerPoolMocks.sendWorkerSessionInput).not.toHaveBeenCalled();
    expect(cardRes?.toast?.type).toBe('warning');
    expect(ds.pendingOpeningStopReceipt).toBeUndefined();

    // Negative control: a brand-new /stop sent AFTER adoption DOES interrupt the adopted live worker.
    await daemonHandleThreadReply(
      makeTextEvent(rootId, 'om_stop_after_adopt', OWNER, '/stop'),
      makeCtx(rootId, 'om_stop_after_adopt'),
    );
    expect(workerPoolMocks.sendWorkerSessionInput).toHaveBeenCalledTimes(1);
    expect(workerPoolMocks.sendWorkerSessionInput).toHaveBeenCalledWith(
      ds,
      expect.objectContaining({ type: 'term_action', key: 'ctrlc' }),
    );
  });

  it('does not falsely confirm stop or wedge pendingRepo when no-tail commit persistence fails with SQLITE_BUSY, and recovers on retry', async () => {
    const loc = localeForBot(APP_ID);
    const stoppedCopy = t('cmd.stop.stopped', undefined, loc);

    // Case A: Uncommitted pre-admission /stop with no tail hits SQLITE_BUSY during commitRepoSelection.
    const rootA = 'om_root_notail_busy_a';
    const dsA = createPendingDaemonSession(rootA, {
      sessionId: 'sess-notail-busy-a',
      turnId: 'om_open_notail_a',
    });
    dsA.repoCardMessageId = 'om_repo_card_notail_a';

    const botsGate = deferred<any[]>();
    sessionManagerMocks.getAvailableBots.mockReturnValueOnce(botsGate.promise);
    const commitA = commitRepoSelection(
      {
        ds: dsA, rootId: rootA, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/repos/alpha',
      'alpha',
      { suppressConfirmReply: true },
    );
    await vi.waitFor(() => expect(sessionManagerMocks.getAvailableBots).toHaveBeenCalledTimes(1));

    const stopA = daemonHandleThreadReply(
      makeTextEvent(rootA, 'om_stop_notail_a', OWNER, '/stop'),
      makeCtx(rootA, 'om_stop_notail_a'),
    );
    await vi.waitFor(() => expect(dsA.pendingOpeningStop?.cancelledByMessageIds).toContain('om_stop_notail_a'));

    const updateSpyA = vi.spyOn(sessionStore, 'updateSession').mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY');
    });
    botsGate.resolve([]);
    const commitResA = await commitA;
    await stopA;
    updateSpyA.mockRestore();

    expect(commitResA).toBe(false);
    // The aborted commit leaves a fail-closed tombstone and stop marker; the
    // waiting /stop then retries the durable cancellation and settles idle.
    expect(dsA.pendingRepo).toBe(false);
    expect(dsA.pendingPrompt).toBeUndefined();
    expect(dsA.session.cancelledActivationTurnIds).toContain('om_open_notail_a');
    expect(dsA.session.pendingRepoSetup).toBeUndefined();
    expect(workerPoolMocks.forkWorker).not.toHaveBeenCalled();
    const repliesA = clientMocks.replyMessage.mock.calls.map(c => String(c[2] ?? ''));
    expect(repliesA.some(text => text.includes(stoppedCopy))).toBe(true);

    // Case B: Already-committed stop (during worktreeCreating) with no tail hits SQLITE_BUSY on final pin;
    // in-memory state rolls back to match disk and a subsequent retry cleanly settles idle.
    const rootB = 'om_root_notail_busy_b';
    const dsB = createPendingDaemonSession(rootB, {
      sessionId: 'sess-notail-busy-b',
      turnId: 'om_open_notail_b',
      worktreeCreating: true,
    });
    expect(commitPendingOpeningCancellation(dsB).cancelled).toBe(true);
    dsB.worktreeCreating = false;

    const updateSpyB = vi.spyOn(sessionStore, 'updateSession').mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY');
    });
    await expect(commitRepoSelection(
      {
        ds: dsB, rootId: rootB, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/worktrees/wt-notail-b',
      'wt-notail-b',
      { suppressConfirmReply: true },
    )).rejects.toThrow('SQLITE_BUSY');
    updateSpyB.mockRestore();

    expect(dsB.pendingRepo).toBe(true);
    expect(dsB.workingDir).toBe('/repos/alpha');
    expect(dsB.session.pendingRepoSetup?.mode).toBe('auto_worktree');

    const retryResB = await commitRepoSelection(
      {
        ds: dsB, rootId: rootB, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/worktrees/wt-notail-b',
      'wt-notail-b',
      { suppressConfirmReply: true },
    );
    expect(retryResB).toBe(false);
    expect(dsB.pendingRepo).toBe(false);
    expect(dsB.workingDir).toBe('/worktrees/wt-notail-b');
    expect(dsB.session.pendingRepoSetup).toBeUndefined();
    expect(dsB.session.initialUserTurnPending).toBe(true);
    expect(workerPoolMocks.forkWorker).not.toHaveBeenCalled();
  });

  it('surfaces error and /repo recovery guidance when non-forced default auto-worktree fails with a surviving tail or replacement, while keeping cancelledOnly silent', async () => {
    // 1) Non-forced (force: false) generic failure with cancelled M1 + surviving tail M2
    const rootTail = 'om_root_wt_err_tail';
    const dsTail = createPendingDaemonSession(rootTail, {
      sessionId: 'sess-wt-err-tail',
      turnId: 'om_wt_err_m1',
    });
    let rejectWt1!: (err: Error) => void;
    const wtGate1 = new Promise<{ dir: string }>((_resolve, reject) => { rejectWt1 = reject; });
    wtGate1.catch(() => {});
    defaultWorktreeMocks.maybeCreateDefaultWorktree.mockReturnValueOnce(wtGate1);
    const notifyTail = vi.fn(async () => undefined);

    const runTail = runAutoWorktreeCommit({
      ds: dsTail, anchor: rootTail, larkAppId: APP_ID, baseDir: '/repos/alpha',
      title: 'initial request', prompt: 'initial request', operatorOpenId: OWNER,
      activeSessions: daemonActiveSessions, notify: notifyTail, force: false,
    });
    await vi.waitFor(() => expect(defaultWorktreeMocks.maybeCreateDefaultWorktree).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(clientMocks.replyMessage).toHaveBeenCalledTimes(1));

    await daemonHandleThreadReply(
      makeTextEvent(rootTail, 'om_wt_err_m2', OWNER, 'M2 survives default worktree failure'),
      makeCtx(rootTail, 'om_wt_err_m2'),
    );
    expect(commitPendingOpeningCancellation(dsTail).cancelled).toBe(true);

    rejectWt1(new Error('git worktree lock busy'));
    await runTail;

    expect(dsTail.pendingRepo).toBe(true);
    expect(dsTail.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_wt_err_m2']);
    const tailNotices = notifyTail.mock.calls.map(c => String(c[0]));
    expect(tailNotices.some(msg => msg.includes('git worktree lock busy'))).toBe(true);
    expect(tailNotices.some(msg => msg.includes('/repo'))).toBe(true);

    // Recovery via /repo / commitRepoSelection succeeds for M2.
    workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });
    await commitRepoSelection(
      {
        ds: dsTail, rootId: rootTail, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/repos/alpha',
      'alpha',
      { suppressConfirmReply: true },
    );
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[2]?.turnId).toBe('om_wt_err_m2');

    // 2) Non-forced generic failure where replacement M2 arrives while settling M1's cancelled card
    clientMocks.replyMessage.mockClear();
    const rootRep = 'om_root_wt_err_rep';
    const dsRep = createPendingDaemonSession(rootRep, {
      sessionId: 'sess-wt-err-rep',
      turnId: 'om_wt_rep_m1',
    });
    let rejectWt2!: (err: Error) => void;
    const wtGate2 = new Promise<{ dir: string }>((_resolve, reject) => { rejectWt2 = reject; });
    wtGate2.catch(() => {});
    defaultWorktreeMocks.maybeCreateDefaultWorktree.mockReturnValueOnce(wtGate2);
    const notifyRep = vi.fn(async () => undefined);

    const runRep = runAutoWorktreeCommit({
      ds: dsRep, anchor: rootRep, larkAppId: APP_ID, baseDir: '/repos/alpha',
      title: 'initial request', prompt: 'initial request', operatorOpenId: OWNER,
      activeSessions: daemonActiveSessions, notify: notifyRep, force: false,
    });
    await vi.waitFor(() => expect(defaultWorktreeMocks.maybeCreateDefaultWorktree).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(clientMocks.replyMessage).toHaveBeenCalledTimes(1));
    expect(commitPendingOpeningCancellation(dsRep).cancelled).toBe(true);

    const patchGate = deferred<void>();
    clientMocks.updateMessage.mockImplementationOnce(() => patchGate.promise);
    rejectWt2(new Error('worktree hook failed'));
    await vi.waitFor(() => expect(clientMocks.updateMessage).toHaveBeenCalledTimes(1));

    await daemonHandleThreadReply(
      makeTextEvent(rootRep, 'om_wt_rep_m2', OWNER, 'replacement M2 arrives mid-patch'),
      makeCtx(rootRep, 'om_wt_rep_m2'),
    );
    patchGate.resolve();
    await runRep;

    expect(dsRep.pendingRepo).toBe(true);
    expect(dsRep.pendingPrompt).toBe('replacement M2 arrives mid-patch');
    const repNotices = notifyRep.mock.calls.map(c => String(c[0]));
    expect(repNotices.some(msg => msg.includes('worktree hook failed'))).toBe(true);
    expect(repNotices.some(msg => msg.includes('/repo'))).toBe(true);

    // 3) Negative control: non-forced generic failure with cancelledOnly (no tail, no replacement) stays silent
    clientMocks.replyMessage.mockClear();
    const rootSilent = 'om_root_wt_err_silent';
    const dsSilent = createPendingDaemonSession(rootSilent, {
      sessionId: 'sess-wt-err-silent',
      turnId: 'om_wt_silent_m1',
    });
    let rejectWt3!: (err: Error) => void;
    const wtGate3 = new Promise<{ dir: string }>((_resolve, reject) => { rejectWt3 = reject; });
    wtGate3.catch(() => {});
    defaultWorktreeMocks.maybeCreateDefaultWorktree.mockReturnValueOnce(wtGate3);
    const notifySilent = vi.fn(async () => undefined);

    const runSilent = runAutoWorktreeCommit({
      ds: dsSilent, anchor: rootSilent, larkAppId: APP_ID, baseDir: '/repos/alpha',
      title: 'initial request', prompt: 'initial request', operatorOpenId: OWNER,
      activeSessions: daemonActiveSessions, notify: notifySilent, force: false,
    });
    await vi.waitFor(() => expect(defaultWorktreeMocks.maybeCreateDefaultWorktree).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(clientMocks.replyMessage).toHaveBeenCalledTimes(1));
    expect(commitPendingOpeningCancellation(dsSilent).cancelled).toBe(true);

    rejectWt3(new Error('transient git error'));
    await runSilent;

    expect(dsSilent.pendingRepo).toBe(false);
    expect(dsSilent.session.initialUserTurnPending).toBe(true);
    expect(notifySilent).not.toHaveBeenCalled();
  });

  it('clears staged pendingFollowUpInput on cancellation without affecting SQLITE_BUSY rollback or queued tail', async () => {
    const rootId = 'om_root_raw_followup_cancel';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-raw-followup-cancel',
      turnId: 'om_raw_open_m1',
      worktreeCreating: true,
    });
    ds.pendingRawInput = '/status';
    ds.pendingRawTurnId = 'om_raw_open_m1';
    ds.pendingFollowUpInput = {
      userPrompt: 'stale raw follow-up',
      cliInput: '<user_message>stale raw follow-up</user_message>',
      turnId: 'om_raw_fu_1',
    };
    ds.session.queuedActivationTail = [{
      id: 'tail-after-raw',
      order: 1,
      turnId: 'om_after_raw_m2',
      userPrompt: 'legitimate queued M2',
      enqueuedAt: Date.now(),
      cliInput: { content: '<followup>legitimate queued M2</followup>', isFollowUp: true },
      openingSource: { sender: { openId: OWNER, type: 'user' } },
    }];
    sessionStore.updateSession(ds.session);

    // Persistence failure stays fail-closed: tombstone + stop marker survive
    // and buffers are cleared while the retry remains possible.
    const updateSpy = vi.spyOn(sessionStore, 'updateSession').mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY');
    });
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(false);
    updateSpy.mockRestore();
    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingFollowUpInput).toBeUndefined();
    expect(ds.session.cancelledActivationTurnIds).toContain('om_raw_open_m1');
    expect(ds.session.cancelledPreparationTurnIds).toContain('om_raw_open_m1');
    expect(ds.pendingOpeningStop).toMatchObject({ turnId: 'om_raw_open_m1', committed: false });
    expect(ds.activationCancellationPending).toBe(true);
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_after_raw_m2']);
    expect(sessionCloseBusyState(ds)?.queuedInput).toBe(true);

    // Successful cancellation atomically clears pendingRawInput AND pendingFollowUpInput
    // while keeping queuedActivationTail intact and unblocked.
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingFollowUpInput).toBeUndefined();
    expect(ds.session.cancelledPreparationTurnIds).toEqual(['om_raw_open_m1']);
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_after_raw_m2']);

    // Next commit launches M2 with zero stale pendingFollowUpInput residue.
    workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });
    await commitRepoSelection(
      {
        ds, rootId, larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      '/repos/alpha',
      'alpha',
      { suppressConfirmReply: true },
    );
    expect(ds.pendingFollowUpInput).toBeUndefined();
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[2]?.turnId).toBe('om_after_raw_m2');
  });

  it('releases active identity turn, snapshots, delegation, and prompt sidecar on pre-start cancellation without touching another turn or SQLITE_BUSY rollback', async () => {
    const dir = tempDirs[tempDirs.length - 1]!;
    const rootId = 'om_root_identity_cleanup';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-identity-cleanup',
      turnId: 'om_prep_cancel_m1',
      pendingRepoCommitInFlight: true,
    });
    const sid = ds.session.sessionId;
    ds.session.queuedActivationTail = [{
      id: 'tail-keep-identity-m2',
      order: 1,
      turnId: 'om_prep_keep_m2',
      userPrompt: 'M2 must keep its own prepared materials',
      enqueuedAt: Date.now(),
      cliInput: { content: '<followup>M2 must keep its own prepared materials</followup>', isFollowUp: true },
      openingSource: { sender: { openId: OWNER, type: 'user' } },
    }];
    sessionStore.updateSession(ds.session);

    // Seed purely synthetic local identity + sidecar state for BOTH cancelled M1 and surviving M2
    registerActiveIdentityTurn(dir, sid, 'om_prep_cancel_m1');
    registerActiveIdentityTurn(dir, sid, 'om_prep_keep_m2');
    writeSessionIdentity(dir, sid, {
      tool: 'lark-cli', turnId: 'om_prep_cancel_m1', mode: 'denied', message: 'synthetic-m1',
    } as any, 'proven');
    writeSessionIdentity(dir, sid, {
      tool: 'lark-cli', turnId: 'om_prep_keep_m2', mode: 'denied', message: 'synthetic-m2',
    } as any, 'proven');
    // Single-snapshot file stamped with M2 MUST NOT be clobbered when cancelling M1
    writeSessionIdentity(dir, sid, {
      tool: 'lark-cli', turnId: 'om_prep_keep_m2', mode: 'denied', message: 'synthetic-single-m2',
    } as any, 'single');
    // Single-snapshot file for bytedcli stamped with M1 MUST be cleared when cancelling M1
    writeSessionIdentity(dir, sid, {
      tool: 'bytedcli', turnId: 'om_prep_cancel_m1', mode: 'denied', message: 'synthetic-single-m1',
    } as any, 'single');
    rememberLarkToolDelegation(dir, sid, 'om_prep_cancel_m1', {
      credentialOpenId: OWNER, unionId: 'on_synth_m1', tools: ['lark-cli'], dispatchRoot: rootId,
    });
    rememberLarkToolDelegation(dir, sid, 'om_prep_keep_m2', {
      credentialOpenId: OWNER, unionId: 'on_synth_m2', tools: ['lark-cli'], dispatchRoot: rootId,
    });
    writePromptContext(sid, 'om_prep_cancel_m1', 'initial request', '<sender open_id="ou_owner_daemon" />', { dataDir: dir });
    writePromptContext(sid, 'om_prep_keep_m2', 'M2 text', '<sender open_id="ou_owner_daemon" />', { dataDir: dir });

    try {
      // Simulate pre-admission /stop arriving while prepareTurn runs inside commitRepoSelection
      const prepareGate = deferred<void>();
      const prepareTurn = vi.fn(async (_session: DaemonSession, turnId: string) => {
        if (turnId === 'om_prep_cancel_m1') await prepareGate.promise;
      });
      workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
        target.worker = { killed: false, send: vi.fn() } as any;
        return true;
      });

      const commit = commitRepoSelection(
        {
          ds, rootId, larkAppId: APP_ID, operatorOpenId: OWNER,
          activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
          prepareTurn,
        },
        '/worktrees/wt-identity-clean',
        'wt-identity-clean',
        { suppressConfirmReply: true },
      );
      await vi.waitFor(() => expect(prepareTurn).toHaveBeenCalledWith(ds, 'om_prep_cancel_m1'));

      const stopM1 = daemonHandleThreadReply(
        makeTextEvent(rootId, 'om_stop_after_prepare', OWNER, '/stop'),
        makeCtx(rootId, 'om_stop_after_prepare'),
      );
      await vi.waitFor(() => expect(ds.pendingOpeningStop?.cancelledByMessageIds).toContain('om_stop_after_prepare'));

      prepareGate.resolve();
      await Promise.all([commit, stopM1]);

      // M1's active identity, proven & single snapshots, delegation, and sidecar are ALL retired.
      expect(activeIdentityTurns(dir, sid)).toEqual(['om_prep_keep_m2']);
      expect(readSessionIdentityBodyForInvalidation(dir, sid, 'lark-cli', 'om_prep_cancel_m1', 'proven')).toBeUndefined();
      expect(readSessionIdentityBodyForInvalidation(dir, sid, 'bytedcli', 'om_prep_cancel_m1', 'single')).toBeUndefined();
      expect(getLarkToolDelegation(dir, sid, 'om_prep_cancel_m1')).toBeUndefined();
      expect(claimPromptContext(sid, 'om_prep_cancel_m1', fingerprintPromptText('initial request'))).toBeUndefined();

      // Negative control: M2's identity, single-model snapshot, and delegation were NOT clobbered.
      expect(readSessionIdentityBodyForInvalidation(dir, sid, 'lark-cli', 'om_prep_keep_m2', 'proven')).toContain('om_prep_keep_m2');
      expect(readSessionIdentityBodyForInvalidation(dir, sid, 'lark-cli', 'om_prep_keep_m2', 'single')).toContain('om_prep_keep_m2');
      expect(getLarkToolDelegation(dir, sid, 'om_prep_keep_m2')?.unionId).toBe('on_synth_m2');
    } finally {
      clearActiveIdentityTurns(dir, sid);
    }
  });

  it('settles a cancelled preparation card after daemon restart using display-only cancelledCardTurnId without turning display metadata into execution authority', async () => {
    const dir = tempDirs[tempDirs.length - 1]!;
    const rootId = 'om_root_restart_card_settle';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-restart-card-settle',
      turnId: 'om_restart_card_m1',
      worktreeCreating: true,
    });
    const sid = ds.session.sessionId;
    const store = new TurnReplyCardStore(dir);

    // 1) Publish preparation card for M1, then durably cancel M1 and simulate crash before PATCH.
    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_restart_1');
    await updateTurnReplyPreparationStage(ds, 'om_restart_card_m1', 'worktree_preparing', rootId);
    expect(store.read({ larkAppId: APP_ID, sessionId: sid, turnId: 'om_restart_card_m1' })?.phase).toBe('working');

    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    expect(ds.session.pendingRepoSetup?.turnId).toBeUndefined();
    expect(ds.session.pendingRepoSetup?.cancelledCardTurnId).toBe('om_restart_card_m1');

    // Simulate daemon restart from SQLite (in-memory pendingOpeningStop is gone).
    sessionStore.init(APP_ID);
    const reloaded = sessionStore.getSession(sid)!;
    const restoredDs: DaemonSession = {
      session: reloaded, worker: null, workerPort: null, workerToken: null,
      larkAppId: APP_ID, chatId: CHAT_ID, chatType: 'group', scope: 'thread',
      spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(),
      hasHistory: false, pendingRepo: false, workingDir: '/repos/alpha', ownerOpenId: OWNER,
    } as DaemonSession;
    expect(restorePendingRepoRuntime(restoredDs)).toBe(true);

    // Security invariant: display-only cancelledCardTurnId MUST NOT populate execution/auth turn IDs.
    expect(restoredDs.pendingTurnId).toBeUndefined();
    expect(restoredDs.pendingRawTurnId).toBeUndefined();
    expect(restoredDs.openingDisplayTurnId).toBeUndefined();
    expect(pendingOpeningTurnId(restoredDs)).toBeUndefined();
    expect(persistedCancelledCardTurnId(restoredDs.session)).toBe('om_restart_card_m1');

    // Negative control: a forged cancelledCardTurnId NOT in cancelledActivationTurnIds is rejected.
    expect(persistedCancelledCardTurnId({
      pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: '', cancelledCardTurnId: 'om_forged_active' },
      cancelledActivationTurnIds: ['om_restart_card_m1'],
    })).toBeUndefined();
    expect(shouldSettleCancelledOpeningInCommit(
      {
        ...restoredDs,
        session: {
          ...restoredDs.session,
          pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: '', cancelledCardTurnId: 'om_forged_active' },
          cancelledActivationTurnIds: ['om_restart_card_m1'],
          queuedActivationTail: undefined,
        },
      } as DaemonSession,
      false,
      undefined,
    )).toBe(false);

    // Restored auto-worktree execution must not wait for the old display PATCH.
    const activeMap = new Map([[sessionKey(rootId, APP_ID), restoredDs]]);
    defaultWorktreeMocks.maybeCreateDefaultWorktree.mockResolvedValueOnce({ dir: '/worktrees/wt-restart-card' });
    let releasePatch!: () => void;
    const patchGate = new Promise<void>(resolve => { releasePatch = resolve; });
    clientMocks.updateMessage.mockImplementationOnce(() => patchGate as any);
    const commit = runAutoWorktreeCommit({
      ds: restoredDs, anchor: rootId, larkAppId: APP_ID, baseDir: '/repos/alpha',
      title: 'initial request', prompt: '', operatorOpenId: OWNER,
      activeSessions: activeMap, notify: vi.fn(async () => undefined), force: false,
    });
    await vi.waitFor(() => {
      expect(clientMocks.updateMessage).toHaveBeenCalled();
      expect(restoredDs.pendingRepo).toBe(false);
    });
    expect(defaultWorktreeMocks.maybeCreateDefaultWorktree).toHaveBeenCalled();
    expect(workerPoolMocks.forkWorker).not.toHaveBeenCalled();
    expect(restoredDs.session.initialUserTurnPending).toBe(true);

    releasePatch();
    await commit;
    await vi.waitFor(() => expect(
      store.read({ larkAppId: APP_ID, sessionId: sid, turnId: 'om_restart_card_m1' })?.phase,
    ).toBe('cancelled'));
  });

  it('retains a legacy cancelled card key when restored auto-worktree fails before settlement', async () => {
    const rootId = 'om_root_legacy_worktree_failure_journal';
    const oldTurnId = 'om_legacy_worktree_failure_card';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-legacy-worktree-failure-journal',
      turnId: oldTurnId,
      worktreeCreating: true,
    });
    ds.session.pendingRepoSetup = {
      mode: 'auto_worktree', linkRefMode: 'disabled', prompt: '',
      baseDir: '/repos/alpha', cancelledCardTurnId: oldTurnId,
    };
    ds.session.queuedPrompt = undefined;
    ds.session.cancelledActivationTurnIds = [oldTurnId];
    ds.pendingPrompt = undefined;
    ds.pendingTurnId = undefined;
    ds.pendingOpeningStop = undefined;
    defaultWorktreeMocks.maybeCreateDefaultWorktree.mockRejectedValueOnce(new Error('worktree create failed'));

    await runAutoWorktreeCommit({
      ds, anchor: rootId, larkAppId: APP_ID, baseDir: '/repos/alpha',
      title: 'legacy cancelled opening', prompt: '', operatorOpenId: OWNER,
      activeSessions: daemonActiveSessions, notify: vi.fn(async () => undefined), force: false,
    });

    const durable = sessionStore.getSession(ds.session.sessionId)!;
    expect(durable.pendingRepoSetup).toBeUndefined();
    expect(durable.cancelledPreparationTurnIds).toEqual([oldTurnId]);
  });

  it('migrates an older nested card key when a buffered replacement is cancelled directly', () => {
    const rootId = 'om_root_direct_replacement_nested_migration';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-direct-replacement-nested-migration',
      turnId: 'om_replacement_m2',
      worktreeCreating: true,
    });
    ds.session.pendingRepoSetup!.cancelledCardTurnId = 'om_cancelled_m1_legacy';
    ds.session.cancelledActivationTurnIds = ['om_cancelled_m1_legacy'];

    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);

    const durable = sessionStore.getSession(ds.session.sessionId)!;
    expect(durable.cancelledActivationTurnIds).toEqual(['om_cancelled_m1_legacy', 'om_replacement_m2']);
    expect(durable.cancelledPreparationTurnIds).toEqual(['om_cancelled_m1_legacy', 'om_replacement_m2']);
  });

  it('retires a wrapped raw follow-up on cancel and starts a later raw command without it', async () => {
    const { __testOnly_forkReservedInitialRawSession: forkRaw } = await import('../src/daemon.js');
    const rootId = 'om_root_raw_followup_cold_restart';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-raw-followup-cold-restart',
      turnId: 'om_raw_old',
    });
    ds.pendingRawInput = '/old raw opening';
    ds.pendingRawTurnId = 'om_raw_old';
    ds.pendingFollowUpInput = {
      userPrompt: 'stale follow-up', cliInput: '<user_message>stale follow-up</user_message>',
    } as any;
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    expect(ds.pendingFollowUpInput).toBeUndefined();

    ds.pendingRawInput = '/new raw opening';
    ds.pendingRawTurnId = 'om_raw_new';
    forkRaw(ds, []);

    expect(ds.pendingFollowUpInput).toBeUndefined();
    expect(ds.lastCliInput).toBe('/new raw opening');
    expect(ds.lastCliInput).not.toContain('stale follow-up');
    expect(ds.session.lastCliInput).not.toContain('stale follow-up');
  });

  it('preserves requiresConfirmation across pre-start stop during topic-start worktree/commit, promoting queued tail in FIFO, keeping replacement confirmable, and settling idle without a bogus failure toast', async () => {
    const dir = tempDirs[tempDirs.length - 1]!;
    const userB = 'ou_user_b_topic_start_stop';
    const userC = 'ou_user_c_topic_start_stop';
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER, userB, userC],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      replyCardMode: 'unified',
    } as any);

    // Case 1: requiresConfirmation + worktreeCreating + queued tail [M2, M3] ->
    // /stop cancels M1 while preserving requiresConfirmation so commitRepoSelection({ topicStart })
    // promotes M2 with full opening context and keeps M3 in FIFO.
    const rootTail = 'om_root_topic_start_wt_tail';
    const dsTail = createPendingDaemonSession(rootTail, {
      sessionId: 'sess-topic-start-wt-tail',
      turnId: 'om_ts_m1',
      worktreeCreating: true,
    });
    dsTail.workingDir = dir;
    dsTail.session.workingDir = dir;
    dsTail.repoCardMessageId = 'om_ts_card_tail';
    dsTail.session.pendingRepoSetup = {
      mode: 'picker',
      requiresConfirmation: true,
      repoCardMessageId: 'om_ts_card_tail',
      linkRefMode: 'disabled',
      prompt: 'initial request',
      turnId: 'om_ts_m1',
    };
    dsTail.session.queuedActivationTail = [
      {
        id: 'ts-tail-m2',
        order: 1,
        turnId: 'om_ts_m2',
        userPrompt: 'M2 promoted after topic-start stop',
        enqueuedAt: Date.now(),
        cliInput: {
          content: '<followup>M2 promoted after topic-start stop</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: userB, senderType: 'user' },
        },
        openingSource: { sender: { openId: userB, type: 'user' } },
      },
      {
        id: 'ts-tail-m3',
        order: 2,
        turnId: 'om_ts_m3',
        userPrompt: 'M3 remains strictly behind M2',
        enqueuedAt: Date.now() + 1,
        cliInput: {
          content: '<followup>M3 remains strictly behind M2</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: userC, senderType: 'user' },
        },
        openingSource: { sender: { openId: userC, type: 'user' } },
      },
    ];
    sessionStore.updateSession(dsTail.session);

    expect(commitPendingOpeningCancellation(dsTail).cancelled).toBe(true);
    expect(dsTail.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(dsTail.session.pendingRepoSetup?.repoCardMessageId).toBe('om_ts_card_tail');

    workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });
    const promoted = await commitRepoSelection(
      {
        ds: dsTail, rootId: rootTail, cardMessageId: 'om_ts_card_tail',
        larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      dir,
      'wt-topic-start',
      { topicStart: { modelStillAllowed: () => true } },
    );
    expect(promoted).toBe(true);
    expect(dsTail.pendingRepo).toBe(false);
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[1]?.isFollowUp).not.toBe(true);
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[1]?.content).toContain('<user_message>');
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[1]?.content).toContain('M2 promoted after topic-start stop');
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[1]?.content).toContain(userB);
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[1]?.content).not.toContain('<followup>');
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[2]?.turnId).toBe('om_ts_m2');
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[2]?.trustedCaller?.requestUserOpenId).toBe(userB);
    expect(dsTail.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['om_ts_m3']);

    // Case 2: requiresConfirmation + worktreeCreating + NO tail + replacement M2 arrives ->
    // replacement preserves requiresConfirmation & repoCardMessageId so topicStart launches M2 with modelPin.
    const rootRep = 'om_root_topic_start_wt_rep';
    const dsRep = createPendingDaemonSession(rootRep, {
      sessionId: 'sess-topic-start-wt-rep',
      turnId: 'om_ts_rep_m1',
      worktreeCreating: true,
    });
    dsRep.workingDir = dir;
    dsRep.session.workingDir = dir;
    dsRep.repoCardMessageId = 'om_ts_card_rep';
    dsRep.session.pendingRepoSetup = {
      mode: 'picker',
      requiresConfirmation: true,
      repoCardMessageId: 'om_ts_card_rep',
      linkRefMode: 'disabled',
      prompt: 'initial request',
      turnId: 'om_ts_rep_m1',
    };
    sessionStore.updateSession(dsRep.session);

    expect(commitPendingOpeningCancellation(dsRep).cancelled).toBe(true);
    expect(dsRep.session.pendingRepoSetup?.requiresConfirmation).toBe(true);

    await daemonHandleThreadReply(
      makeTextEvent(rootRep, 'om_ts_rep_m2', OWNER, 'replacement task after stop'),
      makeCtx(rootRep, 'om_ts_rep_m2'),
    );
    expect(dsRep.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(dsRep.session.pendingRepoSetup?.repoCardMessageId).toBe('om_ts_card_rep');
    expect(dsRep.pendingTurnId).toBe('om_ts_rep_m2');

    workerPoolMocks.forkWorker.mockImplementationOnce((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });
    const repStarted = await commitRepoSelection(
      {
        ds: dsRep, rootId: rootRep, cardMessageId: 'om_ts_card_rep',
        larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      dir,
      'wt-topic-start-rep',
      { topicStart: { model: 'claude-sonnet-4-6', modelStillAllowed: () => true } },
    );
    expect(repStarted).toBe(true);
    expect(dsRep.pendingRepo).toBe(false);
    expect(dsRep.session.modelPin?.model).toBe('claude-sonnet-4-6');
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[2]?.turnId).toBe('om_ts_rep_m2');

    // Case 3: confirmTopicStart (non-worktree) cancelled via pre-admission /stop while awaiting
    // getAvailableBots -> settles idle cleanly and returns stopped info toast, not error failure toast.
    const rootIdle = 'om_root_topic_start_stop_idle';
    const dsIdle = createPendingDaemonSession(rootIdle, {
      sessionId: 'sess-topic-start-stop-idle',
      turnId: 'om_ts_idle_m1',
    });
    dsIdle.workingDir = dir;
    dsIdle.session.workingDir = dir;
    dsIdle.repoCardMessageId = 'om_ts_card_idle';
    dsIdle.session.pendingRepoSetup = {
      mode: 'picker',
      requiresConfirmation: true,
      repoCardMessageId: 'om_ts_card_idle',
      linkRefMode: 'disabled',
      prompt: 'initial request',
      turnId: 'om_ts_idle_m1',
    };
    sessionStore.updateSession(dsIdle.session);

    const botsGate = deferred<any[]>();
    sessionManagerMocks.getAvailableBots.mockClear();
    sessionManagerMocks.getAvailableBots.mockReturnValueOnce(botsGate.promise);
    const cardPromise = handleCardAction(
      {
        context: { open_message_id: 'om_ts_card_idle' },
        operator: { open_id: OWNER },
        action: {
          value: { action: 'topic_start_submit', root_id: rootIdle, session_id: dsIdle.session.sessionId },
          form_value: { topic_start_repo: dir, topic_start_model: '__default__' },
        },
      },
      {
        activeSessions: daemonActiveSessions,
        sessionReply: vi.fn(async () => 'om_reply'),
        getActiveCount: () => daemonActiveSessions.size,
        lastRepoScan: new Map(),
      },
      APP_ID,
    );
    await vi.waitFor(() => expect(sessionManagerMocks.getAvailableBots).toHaveBeenCalledTimes(1));

    const stopIdle = daemonHandleThreadReply(
      makeTextEvent(rootIdle, 'om_ts_stop_idle', OWNER, '/stop'),
      makeCtx(rootIdle, 'om_ts_stop_idle'),
    );
    await vi.waitFor(() => expect(dsIdle.pendingOpeningStop?.cancelledByMessageIds).toContain('om_ts_stop_idle'));

    botsGate.resolve([]);
    const [cardRes] = await Promise.all([cardPromise, stopIdle]);

    expect(dsIdle.pendingRepo).toBe(false);
    expect(dsIdle.session.initialUserTurnPending).toBe(true);
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    expect(cardRes?.toast?.type).toBe('info');
    expect(cardRes?.toast?.content).toBe(t('cmd.stop.stopped', undefined, localeForBot(APP_ID)));
  });

  it('enforces topic-start modelStillAllowed and card/operator boundaries at entry and across prepareTurn during cancelled-opening promotion, preserving FIFO tail for exact retry without persisting invalid modelPin', async () => {
    const dir = tempDirs[tempDirs.length - 1]!;
    const selectedDir = mkdtempSync(join(tmpdir(), 'botmux-ts-model-selected-'));
    tempDirs.push(selectedDir);
    const userB = 'ou_user_b_ts_model_check';
    const userC = 'ou_user_c_ts_model_check';
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER, userB, userC],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      replyCardMode: 'unified',
    } as any);

    const makeTopicStartCancelledSession = (rootId: string, cardId: string, prefix: string) => {
      const ds = createPendingDaemonSession(rootId, {
        sessionId: `sess-${prefix}`,
        turnId: `${prefix}_m1`,
        worktreeCreating: true,
      });
      ds.workingDir = dir;
      ds.session.workingDir = dir;
      ds.repoCardMessageId = cardId;
      ds.session.pendingRepoSetup = {
        mode: 'picker',
        requiresConfirmation: true,
        repoCardMessageId: cardId,
        linkRefMode: 'disabled',
        prompt: 'cancelled M1',
        turnId: `${prefix}_m1`,
      };
      ds.session.queuedActivationTail = [
        {
          id: `${prefix}-tail-m2`,
          order: 1,
          turnId: `${prefix}_m2`,
          userPrompt: `M2 exact text (${prefix})`,
          enqueuedAt: Date.now(),
          cliInput: {
            content: `<followup>M2 exact text (${prefix})</followup>`,
            isFollowUp: true,
            trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: userB, senderType: 'user' },
          },
          openingSource: { sender: { openId: userB, type: 'user' } },
        },
        {
          id: `${prefix}-tail-m3`,
          order: 2,
          turnId: `${prefix}_m3`,
          userPrompt: `M3 FIFO follower (${prefix})`,
          enqueuedAt: Date.now() + 1,
          cliInput: {
            content: `<followup>M3 FIFO follower (${prefix})</followup>`,
            isFollowUp: true,
            trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: userC, senderType: 'user' },
          },
          openingSource: { sender: { openId: userC, type: 'user' } },
        },
      ];
      sessionStore.updateSession(ds.session);
      expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
      return ds;
    };

    // Case A: modelStillAllowed is already false at entry -> refuses launch, persists no invalid
    // modelPin/workingDir, preserves [M2, M3] and active card, then retries cleanly once valid.
    const rootEntry = 'om_root_ts_model_entry_invalid';
    const dsEntry = makeTopicStartCancelledSession(rootEntry, 'om_card_ts_entry', 'ts_entry');
    workerPoolMocks.forkWorker.mockImplementation((target: DaemonSession) => {
      target.worker = { killed: false, send: vi.fn() } as any;
      return true;
    });

    const entryRes = await commitRepoSelection(
      {
        ds: dsEntry, rootId: rootEntry, cardMessageId: 'om_card_ts_entry',
        larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      selectedDir,
      'selected-entry',
      { topicStart: { model: 'claude-revoked-model', modelStillAllowed: () => false } },
    );
    expect(entryRes).toBe(false);
    expect(workerPoolMocks.forkWorker).not.toHaveBeenCalled();
    expect(dsEntry.pendingRepo).toBe(true);
    expect(dsEntry.repoCardMessageId).toBe('om_card_ts_entry');
    expect(dsEntry.workingDir).toBe(dir);
    expect(dsEntry.session.workingDir).toBe(dir);
    expect(dsEntry.session.modelPin).toBeUndefined();
    expect(sessionStore.getSession(dsEntry.session.sessionId)?.modelPin).toBeUndefined();
    expect(dsEntry.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(dsEntry.session.queuedActivationTail?.map(e => ({ turnId: e.turnId, prompt: e.userPrompt }))).toEqual([
      { turnId: 'ts_entry_m2', prompt: 'M2 exact text (ts_entry)' },
      { turnId: 'ts_entry_m3', prompt: 'M3 FIFO follower (ts_entry)' },
    ]);

    const entryRetry = await commitRepoSelection(
      {
        ds: dsEntry, rootId: rootEntry, cardMessageId: 'om_card_ts_entry',
        larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      selectedDir,
      'selected-entry',
      { topicStart: { model: 'claude-sonnet-4-6', modelStillAllowed: () => true } },
    );
    expect(entryRetry).toBe(true);
    expect(dsEntry.pendingRepo).toBe(false);
    expect(dsEntry.workingDir).toBe(selectedDir);
    expect(dsEntry.session.workingDir).toBe(selectedDir);
    expect(dsEntry.session.modelPin?.model).toBe('claude-sonnet-4-6');
    expect(sessionStore.getSession(dsEntry.session.sessionId)?.modelPin?.model).toBe('claude-sonnet-4-6');
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[1]?.isFollowUp).not.toBe(true);
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[1]?.content).toContain('M2 exact text (ts_entry)');
    expect(workerPoolMocks.forkWorker.mock.calls[0]?.[2]?.turnId).toBe('ts_entry_m2');
    expect(dsEntry.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['ts_entry_m3']);

    // Case B: modelStillAllowed flips true -> false during async prepareTurn -> aborts before
    // promotion/fork, does not mutate workingDir or persist invalid modelPin, preserves [M2, M3]
    // and active card, then retries cleanly once valid.
    const rootMid = 'om_root_ts_model_mid_prepare';
    const dsMid = makeTopicStartCancelledSession(rootMid, 'om_card_ts_mid', 'ts_mid');
    let midAllowed = true;
    const midRes = await commitRepoSelection(
      {
        ds: dsMid, rootId: rootMid, cardMessageId: 'om_card_ts_mid',
        larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
        prepareTurn: async (_target, turnId) => {
          if (turnId === 'ts_mid_m2') midAllowed = false;
        },
      },
      selectedDir,
      'selected-mid',
      { topicStart: { model: 'claude-revoked-mid', modelStillAllowed: () => midAllowed } },
    );
    expect(midRes).toBe(false);
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1); // unchanged from Case A
    expect(dsMid.pendingRepo).toBe(true);
    expect(dsMid.repoCardMessageId).toBe('om_card_ts_mid');
    expect(dsMid.workingDir).toBe(dir);
    expect(dsMid.session.workingDir).toBe(dir);
    expect(dsMid.session.modelPin).toBeUndefined();
    expect(sessionStore.getSession(dsMid.session.sessionId)?.modelPin).toBeUndefined();
    expect(dsMid.session.queuedActivationPending).toBeUndefined();
    expect(dsMid.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(dsMid.session.queuedActivationTail?.map(e => ({ turnId: e.turnId, prompt: e.userPrompt }))).toEqual([
      { turnId: 'ts_mid_m2', prompt: 'M2 exact text (ts_mid)' },
      { turnId: 'ts_mid_m3', prompt: 'M3 FIFO follower (ts_mid)' },
    ]);

    midAllowed = true;
    const midRetry = await commitRepoSelection(
      {
        ds: dsMid, rootId: rootMid, cardMessageId: 'om_card_ts_mid',
        larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      selectedDir,
      'selected-mid',
      { topicStart: { model: 'claude-opus-4-6', modelStillAllowed: () => midAllowed } },
    );
    expect(midRetry).toBe(true);
    expect(dsMid.pendingRepo).toBe(false);
    expect(dsMid.workingDir).toBe(selectedDir);
    expect(dsMid.session.modelPin?.model).toBe('claude-opus-4-6');
    expect(sessionStore.getSession(dsMid.session.sessionId)?.modelPin?.model).toBe('claude-opus-4-6');
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[1]?.isFollowUp).not.toBe(true);
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[1]?.content).toContain('M2 exact text (ts_mid)');
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[2]?.turnId).toBe('ts_mid_m2');
    expect(dsMid.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['ts_mid_m3']);

    // Case C: Negative control — card replaced mid-prepareTurn or unauthorized stranger operator
    // also aborts cleanly without forking or writing modelPin.
    const rootAuth = 'om_root_ts_model_auth_guard';
    const dsAuth = makeTopicStartCancelledSession(rootAuth, 'om_card_ts_auth', 'ts_auth');
    const strangerRes = await commitRepoSelection(
      {
        ds: dsAuth, rootId: rootAuth, cardMessageId: 'om_card_ts_auth',
        larkAppId: APP_ID, operatorOpenId: STRANGER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      selectedDir,
      'selected-auth',
      { topicStart: { model: 'claude-sonnet-4-6', modelStillAllowed: () => true } },
    );
    expect(strangerRes).toBe(false);
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    expect(dsAuth.pendingRepo).toBe(true);
    expect(dsAuth.session.modelPin).toBeUndefined();

    const replacedCardRes = await commitRepoSelection(
      {
        ds: dsAuth, rootId: rootAuth, cardMessageId: 'om_card_ts_auth',
        larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
        prepareTurn: async () => {
          dsAuth.repoCardMessageId = 'om_card_ts_auth_newer';
        },
      },
      selectedDir,
      'selected-auth',
      { topicStart: { model: 'claude-sonnet-4-6', modelStillAllowed: () => true } },
    );
    expect(replacedCardRes).toBe(false);
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    expect(dsAuth.pendingRepo).toBe(true);
    expect(dsAuth.session.modelPin).toBeUndefined();
    expect(dsAuth.workingDir).toBe(dir);
    expect(dsAuth.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['ts_auth_m2', 'ts_auth_m3']);
  });

  it('keeps the original topic-start card retryable via real handleCardAction when promoted-tail forkWorker returns false, re-checking auth/model and guaranteeing single exact delivery without re-wrapping', async () => {
    const dir = tempDirs[tempDirs.length - 1]!;
    const selectedDir = mkdtempSync(join(tmpdir(), 'botmux-ts-retry-false-'));
    tempDirs.push(selectedDir);
    const userB = 'ou_user_b_retry_false';
    const userC = 'ou_user_c_retry_false';
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER, userB, userC],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      customModels: ['choose-me'],
      customModelsOnly: true,
      replyCardMode: 'unified',
    } as any);

    const rootId = 'om_root_ts_card_retry_false';
    const cardId = 'om_card_ts_retry_false';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-ts-card-retry-false',
      turnId: 'ts_rf_m1',
      worktreeCreating: true,
    });
    ds.workingDir = dir;
    ds.session.workingDir = dir;
    ds.repoCardMessageId = cardId;
    ds.session.pendingRepoSetup = {
      mode: 'picker',
      requiresConfirmation: true,
      repoCardMessageId: cardId,
      linkRefMode: 'disabled',
      prompt: 'cancelled M1',
      turnId: 'ts_rf_m1',
    };
    ds.session.queuedActivationTail = [
      {
        id: 'rf-tail-m2',
        order: 1,
        turnId: 'ts_rf_m2',
        userPrompt: 'M2 exact retry on false',
        enqueuedAt: Date.now(),
        cliInput: {
          content: '<followup>M2 exact retry on false</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: userB, senderType: 'user' },
        },
        openingSource: { sender: { openId: userB, type: 'user' } },
      },
      {
        id: 'rf-tail-m3',
        order: 2,
        turnId: 'ts_rf_m3',
        userPrompt: 'M3 FIFO stays behind M2',
        enqueuedAt: Date.now() + 1,
        cliInput: {
          content: '<followup>M3 FIFO stays behind M2</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: userC, senderType: 'user' },
        },
        openingSource: { sender: { openId: userC, type: 'user' } },
      },
    ];
    sessionStore.updateSession(ds.session);
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    ds.worktreeCreating = false;

    const submitSameCard = (operatorOpenId = OWNER, model = 'choose-me') => handleCardAction(
      {
        context: { open_message_id: cardId },
        operator: { open_id: operatorOpenId },
        action: {
          value: { action: 'topic_start_submit', root_id: rootId, session_id: ds.session.sessionId },
          form_value: { topic_start_repo: selectedDir, topic_start_model: model },
        },
      },
      {
        activeSessions: daemonActiveSessions,
        sessionReply: vi.fn(async () => 'om_reply'),
        getActiveCount: () => daemonActiveSessions.size,
        lastRepoScan: new Map(),
      },
      APP_ID,
    );

    // 1st attempt: forkWorker declines (returns false) -> card NOT consumed/withdrawn,
    // pendingRepo & requiresConfirmation retained, workingDir & modelPin rolled back.
    workerPoolMocks.forkWorker
      .mockReturnValueOnce(false)
      .mockImplementationOnce((target: DaemonSession) => {
        target.worker = { killed: false, send: vi.fn() } as any;
        return true;
      });
    const loc = localeForBot(APP_ID);
    const firstRes = await submitSameCard();
    expect(firstRes?.toast?.type).toBe('error');
    expect(firstRes?.toast?.content).toBe(t('card.topic_start.failed', undefined, loc));
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    const firstPayload = workerPoolMocks.forkWorker.mock.calls[0]?.[1];
    expect(firstPayload?.content).toContain('M2 exact retry on false');
    expect(firstPayload?.isFollowUp).not.toBe(true);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.repoCardMessageId).toBe(cardId);
    expect(ds.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(ds.session.pendingRepoSetup?.prompt).toBe('');
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup?.prompt).toBe('');
    expect(ds.workingDir).toBe(dir);
    expect(ds.session.workingDir).toBe(dir);
    expect(ds.session.modelPin).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.modelPin).toBeUndefined();
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationTurnId).toBe('ts_rf_m2');
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['ts_rf_m3']);
    expect(clientMocks.deleteMessage).not.toHaveBeenCalled();

    // Negative control A: stranger cannot trigger retry on the retained card.
    const strangerRes = await submitSameCard(STRANGER);
    expect(strangerRes).toBeUndefined();
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.repoCardMessageId).toBe(cardId);

    // Negative control B: revoking the selected model blocks retry without writing modelPin.
    getBot(APP_ID).config.customModels = ['other-model'];
    const revokedRes = await submitSameCard(OWNER, 'choose-me');
    expect(revokedRes?.toast?.type).toBe('warning');
    expect(revokedRes?.toast?.content).toBe(t('card.topic_start.model_changed', undefined, loc));
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.modelPin).toBeUndefined();

    // Restore valid model -> exact same-card retry succeeds with identical M2 payload & modelPin.
    getBot(APP_ID).config.customModels = ['choose-me'];
    const retryRes = await submitSameCard(OWNER, 'choose-me');
    expect(retryRes).toBeUndefined();
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    const secondPayload = workerPoolMocks.forkWorker.mock.calls[1]?.[1];
    const secondOpts = workerPoolMocks.forkWorker.mock.calls[1]?.[2];
    expect(secondPayload?.content).toBe(firstPayload?.content);
    expect(secondPayload?.content).not.toContain('cancelled M1');
    expect(secondPayload?.content).not.toContain('<followup>');
    expect(secondOpts?.turnId).toBe('ts_rf_m2');
    expect(secondOpts?.trustedCaller?.requestUserOpenId).toBe(userB);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.workingDir).toBe(selectedDir);
    expect(ds.session.workingDir).toBe(selectedDir);
    expect(ds.session.modelPin?.model).toBe('choose-me');
    expect(sessionStore.getSession(ds.session.sessionId)?.modelPin?.model).toBe('choose-me');
    expect(ds.session.pendingRepoSetup).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup).toBeUndefined();
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['ts_rf_m3']);

    // Negative control C: 3rd click on the same card after successful start is rejected (single delivery).
    const replayRes = await submitSameCard(OWNER, 'choose-me');
    expect(replayRes?.toast?.type).toBe('warning');
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
  });

  it('keeps the original topic-start card retryable via real handleCardAction when promoted-tail forkWorker throws, while leaving non-topic-start false-fork semantics unchanged', async () => {
    const dir = tempDirs[tempDirs.length - 1]!;
    const selectedDir = mkdtempSync(join(tmpdir(), 'botmux-ts-retry-throw-'));
    tempDirs.push(selectedDir);
    const userB = 'ou_user_b_retry_throw';
    const userC = 'ou_user_c_retry_throw';
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER, userB, userC],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      customModels: ['choose-me'],
      customModelsOnly: true,
      replyCardMode: 'unified',
    } as any);

    const rootId = 'om_root_ts_card_retry_throw';
    const cardId = 'om_card_ts_retry_throw';
    const ds = createPendingDaemonSession(rootId, {
      sessionId: 'sess-ts-card-retry-throw',
      turnId: 'ts_rt_m1',
      worktreeCreating: true,
    });
    ds.workingDir = dir;
    ds.session.workingDir = dir;
    ds.repoCardMessageId = cardId;
    ds.session.pendingRepoSetup = {
      mode: 'picker',
      requiresConfirmation: true,
      repoCardMessageId: cardId,
      linkRefMode: 'disabled',
      prompt: 'cancelled M1',
      turnId: 'ts_rt_m1',
    };
    ds.session.queuedActivationTail = [
      {
        id: 'rt-tail-m2',
        order: 1,
        turnId: 'ts_rt_m2',
        userPrompt: 'M2 exact retry on throw',
        enqueuedAt: Date.now(),
        cliInput: {
          content: '<followup>M2 exact retry on throw</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: userB, senderType: 'user' },
        },
        openingSource: { sender: { openId: userB, type: 'user' } },
      },
      {
        id: 'rt-tail-m3',
        order: 2,
        turnId: 'ts_rt_m3',
        userPrompt: 'M3 FIFO stays behind M2 on throw',
        enqueuedAt: Date.now() + 1,
        cliInput: {
          content: '<followup>M3 FIFO stays behind M2 on throw</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: userC, senderType: 'user' },
        },
        openingSource: { sender: { openId: userC, type: 'user' } },
      },
    ];
    sessionStore.updateSession(ds.session);
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    ds.worktreeCreating = false;

    const submitSameCard = () => handleCardAction(
      {
        context: { open_message_id: cardId },
        operator: { open_id: OWNER },
        action: {
          value: { action: 'topic_start_submit', root_id: rootId, session_id: ds.session.sessionId },
          form_value: { topic_start_repo: selectedDir, topic_start_model: 'choose-me' },
        },
      },
      {
        activeSessions: daemonActiveSessions,
        sessionReply: vi.fn(async () => 'om_reply'),
        getActiveCount: () => daemonActiveSessions.size,
        lastRepoScan: new Map(),
      },
      APP_ID,
    );

    workerPoolMocks.forkWorker
      .mockImplementationOnce(() => { throw new Error('forced fork throw'); })
      .mockImplementationOnce((target: DaemonSession) => {
        target.worker = { killed: false, send: vi.fn() } as any;
        return true;
      });
    const loc = localeForBot(APP_ID);
    const firstRes = await submitSameCard();
    expect(firstRes?.toast?.type).toBe('error');
    expect(firstRes?.toast?.content).toBe(t('card.topic_start.failed', undefined, loc));
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(1);
    const firstPayload = workerPoolMocks.forkWorker.mock.calls[0]?.[1];
    expect(ds.pendingRepo).toBe(true);
    expect(ds.repoCardMessageId).toBe(cardId);
    expect(ds.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(ds.session.pendingRepoSetup?.prompt).toBe('');
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup?.prompt).toBe('');
    expect(ds.workingDir).toBe(dir);
    expect(ds.session.workingDir).toBe(dir);
    expect(ds.session.modelPin).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.modelPin).toBeUndefined();
    expect(ds.session.queuedActivationPending).toBe(true);
    expect(ds.session.queuedActivationTurnId).toBe('ts_rt_m2');
    expect(clientMocks.deleteMessage).not.toHaveBeenCalled();

    // Exact same-card retry succeeds with identical M2 payload, valid modelPin, and single delivery.
    const retryRes = await submitSameCard();
    expect(retryRes).toBeUndefined();
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[1]?.content).toBe(firstPayload?.content);
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[1]?.content).toContain('M2 exact retry on throw');
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[1]?.content).not.toContain('cancelled M1');
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[1]?.content).not.toContain('<followup>');
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[2]?.turnId).toBe('ts_rt_m2');
    expect(workerPoolMocks.forkWorker.mock.calls[1]?.[2]?.trustedCaller?.requestUserOpenId).toBe(userB);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.workingDir).toBe(selectedDir);
    expect(ds.session.modelPin?.model).toBe('choose-me');
    expect(sessionStore.getSession(ds.session.sessionId)?.modelPin?.model).toBe('choose-me');
    expect(ds.session.pendingRepoSetup).toBeUndefined();
    expect(sessionStore.getSession(ds.session.sessionId)?.pendingRepoSetup).toBeUndefined();
    expect(ds.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['ts_rt_m3']);

    const replayRes = await submitSameCard();
    expect(replayRes?.toast?.type).toBe('warning');
    expect(workerPoolMocks.forkWorker).toHaveBeenCalledTimes(2);

    // Negative control: non-topic-start picker with forkWorker=false keeps original semantics.
    const rootPlain = 'om_root_plain_picker_false';
    const dsPlain = createPendingDaemonSession(rootPlain, {
      sessionId: 'sess-plain-picker-false',
      turnId: 'plain_m1',
      worktreeCreating: true,
    });
    dsPlain.workingDir = dir;
    dsPlain.session.workingDir = dir;
    dsPlain.repoCardMessageId = 'om_plain_card';
    dsPlain.session.pendingRepoSetup = {
      mode: 'picker',
      linkRefMode: 'disabled',
      prompt: 'cancelled M1',
      turnId: 'plain_m1',
    };
    dsPlain.session.queuedActivationTail = [{
      id: 'plain-m2', order: 1, turnId: 'plain_m2',
      userPrompt: 'M2 plain picker', enqueuedAt: Date.now(),
      cliInput: { content: '<followup>M2 plain picker</followup>', isFollowUp: true },
      openingSource: { sender: { openId: userB, type: 'user' } },
    }];
    sessionStore.updateSession(dsPlain.session);
    expect(commitPendingOpeningCancellation(dsPlain).cancelled).toBe(true);
    dsPlain.worktreeCreating = false;

    workerPoolMocks.forkWorker.mockReturnValueOnce(false);
    const plainRes = await commitRepoSelection(
      {
        ds: dsPlain, rootId: rootPlain, cardMessageId: 'om_plain_card',
        larkAppId: APP_ID, operatorOpenId: OWNER,
        activeSessions: daemonActiveSessions, sessionReply: vi.fn(async () => 'om_reply'),
      },
      selectedDir,
      'plain-selected',
    );
    expect(plainRes).toBe(false);
    expect(dsPlain.pendingRepo).toBe(false);
    expect(dsPlain.repoCardMessageId).toBeUndefined();
  });
});
