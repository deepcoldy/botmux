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

import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import { withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { commitPendingOpeningCancellation } from '../src/core/pending-opening-stop.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import {
  __testOnly_activeSessions as daemonActiveSessions,
  __testOnly_handleThreadReply as daemonHandleThreadReply,
} from '../src/daemon.js';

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
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret',
    cliId: 'claude-code',
    allowedUsers: [OWNER],
    defaultWorkingDir: '/repos/alpha',
    defaultWorkingDirAutoWorktree: true,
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
    await vi.waitFor(() => expect(ds.pendingOpeningStop?.cancelledByMessageId).toBe('om_stop_owner'));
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
});
