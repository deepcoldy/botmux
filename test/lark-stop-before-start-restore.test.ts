/**
 * Real daemon restore integration tests (`restoreActiveSessions` + real `forkWorker`
 * with `__testOnly_setWorkerSpawner`) for cancelled pre-worker pending-repo openings:
 *  - Settling cancelled picker sessions when no selectable projects exist (promoting
 *    the queued tail with full opening context + FIFO preservation, or keeping idle)
 *  - Preserving uncancelled openings and bare `/repo` pickers (negative controls)
 *  - Settling stale preparation cards after restart using display-only
 *    `cancelledCardTurnId` across no-project and selectable-project restore paths
 */
import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const clientMocks = vi.hoisted(() => ({
  replyMessage: vi.fn(async () => 'om_reply'),
  sendMessage: vi.fn(async () => 'om_msg'),
  updateMessage: vi.fn(async () => undefined),
  deleteMessage: vi.fn(async () => true),
  addReaction: vi.fn(async () => 'r1'),
  deleteReaction: vi.fn(async () => undefined),
  listChatBotMembers: vi.fn(async () => [] as Array<{
    name: string;
    displayName: string;
    openId: string;
    larkAppId?: string;
    mentionable?: boolean;
  }>),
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
    listChatBotMembers: clientMocks.listChatBotMembers,
  };
});

import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import { restoreActiveSessions } from '../src/core/session-manager.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { updateTurnReplyPreparationStage } from '../src/core/turn-reply-card.js';

const APP_ID = 'cli_stop_pre_restore';
const CHAT_ID = 'oc_stop_pre_restore_chat';
const OWNER = 'ou_owner_restore';
const USER_B = 'ou_user_b_restore';
const USER_C = 'ou_user_c_restore';

const tempDirs: string[] = [];
const originalDataDir = config.session.dataDir;
const originalProjectsDir = config.daemon.projectsDir;

function makeFakeWorker() {
  const worker = new EventEmitter() as any;
  worker.killed = false;
  worker.connected = true;
  worker.pid = 424242;
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  worker.sent = [] as any[];
  worker.send = vi.fn((msg: any) => {
    worker.sent.push(msg);
    return true;
  });
  worker.kill = vi.fn(() => {
    worker.killed = true;
    return true;
  });
  return worker;
}

describe('daemon restore for cancelled pre-worker pending-repo openings', () => {
  let dir = '';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botmux-stop-pre-restore-'));
    tempDirs.push(dir);
    config.session.dataDir = dir;
    sessionStore.init(APP_ID);
    vi.clearAllMocks();
    clientMocks.replyMessage.mockResolvedValue('om_reply');
    clientMocks.sendMessage.mockResolvedValue('om_msg');
    clientMocks.updateMessage.mockResolvedValue(undefined);
    clientMocks.deleteMessage.mockResolvedValue(true);
    clientMocks.listChatBotMembers.mockResolvedValue([
      {
        name: 'PeerBot',
        displayName: 'PeerBot',
        openId: 'ou_peer_restore',
        larkAppId: 'cli_peer_other',
        mentionable: true,
      },
    ]);
    workerPool.initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => dir,
      getActiveCount: () => 0,
      closeSession: vi.fn(),
    });
  });

  afterEach(() => {
    workerPool.__testOnly_setWorkerSpawner(undefined);
    config.session.dataDir = originalDataDir;
    config.daemon.projectsDir = originalProjectsDir;
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('settles cancelled picker sessions on restore when no selectable projects exist (promoting queued tail with full opening context or keeping idle) while preserving uncancelled openings and bare /repo', async () => {
    const emptyScanDir = join(dir, 'no-projects-here');
    config.daemon.projectsDir = emptyScanDir;
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      allowedUsers: [OWNER, USER_B, USER_C],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      workingDirs: [emptyScanDir],
      replyCardMode: 'unified',
    } as any);

    const store = new TurnReplyCardStore(dir);

    // 1) Cancelled picker M1 with [M2, M3] in tail + stale M1 preparation card still 'working'
    const rootCancelled = 'om_root_restore_noproj_cancel';
    const sCancelled = sessionStore.createSession(
      CHAT_ID, rootCancelled, 'M1 cancelled picker', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    sCancelled.queued = true;
    sCancelled.pendingRepoSetup = {
      mode: 'picker',
      linkRefMode: 'disabled',
      prompt: '',
      repoCardMessageId: 'om_old_picker_card_cancel',
      cancelledCardTurnId: 'om_picker_m1_cancel',
    };
    sCancelled.cancelledActivationTurnIds = ['om_picker_m1_cancel'];
    sCancelled.queuedActivationTail = [
      {
        id: 'tail-noproj-m2',
        order: 1,
        turnId: 'om_picker_m2_promote',
        userPrompt: 'M2 becomes full opening on no-project restore',
        enqueuedAt: Date.now(),
        cliInput: {
          content: '<followup>M2 becomes full opening on no-project restore</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: USER_B, senderType: 'user' },
        },
        openingSource: {
          sender: { openId: USER_B, type: 'user' },
          attachments: [{ type: 'image', name: 'restore.png', path: '/tmp/restore.png' }],
        },
      },
      {
        id: 'tail-noproj-m3',
        order: 2,
        turnId: 'om_picker_m3_fifo',
        userPrompt: 'M3 stays follow-up behind M2',
        enqueuedAt: Date.now() + 1,
        cliInput: {
          content: '<followup>M3 stays follow-up behind M2</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: USER_C, senderType: 'user' },
        },
        openingSource: { sender: { openId: USER_C, type: 'user' } },
      },
    ];
    sessionStore.updateSession(sCancelled);
    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_noproj_cancel');
    await updateTurnReplyPreparationStage(
      { session: sCancelled, larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread' } as DaemonSession,
      'om_picker_m1_cancel',
      'worktree_preparing',
      rootCancelled,
    );
    expect(store.read({ larkAppId: APP_ID, sessionId: sCancelled.sessionId, turnId: 'om_picker_m1_cancel' })?.phase).toBe('working');

    // 2) Cancelled picker M1 with NO tail settles idle without spawning a worker
    const rootIdle = 'om_root_restore_noproj_idle';
    const sIdle = sessionStore.createSession(
      CHAT_ID, rootIdle, 'cancelled empty picker', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    sIdle.queued = true;
    sIdle.pendingRepoSetup = {
      mode: 'picker',
      linkRefMode: 'disabled',
      prompt: '',
      repoCardMessageId: 'om_old_picker_card_idle',
      cancelledCardTurnId: 'om_picker_idle_m1',
    };
    sIdle.cancelledActivationTurnIds = ['om_picker_idle_m1'];
    sessionStore.updateSession(sIdle);
    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_noproj_idle');
    await updateTurnReplyPreparationStage(
      { session: sIdle, larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread' } as DaemonSession,
      'om_picker_idle_m1',
      'worktree_preparing',
      rootIdle,
    );
    expect(store.read({ larkAppId: APP_ID, sessionId: sIdle.sessionId, turnId: 'om_picker_idle_m1' })?.phase).toBe('working');

    // 3) Negative control: uncancelled normal picker opening with real prompt MUST still launch M1
    const rootNormal = 'om_root_restore_noproj_normal';
    const sNormal = sessionStore.createSession(
      CHAT_ID, rootNormal, 'normal picker opening', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    sNormal.queued = true;
    sNormal.queuedPrompt = 'legitimate uncancelled opening';
    sNormal.pendingRepoSetup = {
      mode: 'picker',
      linkRefMode: 'disabled',
      prompt: 'legitimate uncancelled opening',
      turnId: 'om_picker_normal_m1',
    };
    sessionStore.updateSession(sNormal);

    // 4) Negative control: bare /repo picker (empty prompt, NOT cancelled) MUST NOT be misclassified as cancelled
    const rootBare = 'om_root_restore_noproj_bare';
    const sBare = sessionStore.createSession(
      CHAT_ID, rootBare, 'bare repo picker', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    sBare.queued = true;
    sBare.pendingRepoSetup = {
      mode: 'picker',
      linkRefMode: 'disabled',
      prompt: '',
    };
    sessionStore.updateSession(sBare);

    const workersBySession = new Map<string, ReturnType<typeof makeFakeWorker>>();
    workerPool.__testOnly_setWorkerSpawner(() => makeFakeWorker());
    const restoredMap = new Map<string, DaemonSession>();
    await restoreActiveSessions(restoredMap);

    const dsCancelled = restoredMap.get(sessionKey(rootCancelled, APP_ID))!;
    const dsIdle = restoredMap.get(sessionKey(rootIdle, APP_ID))!;
    const dsNormal = restoredMap.get(sessionKey(rootNormal, APP_ID))!;
    const dsBare = restoredMap.get(sessionKey(rootBare, APP_ID))!;
    for (const ds of [dsCancelled, dsIdle, dsNormal, dsBare]) {
      if (ds.worker) workersBySession.set(ds.session.sessionId, ds.worker as any);
    }

    // (1) Cancelled + tail: M2 promoted with full opening context; M3 strictly behind in FIFO; M1 card cancelled
    expect(dsCancelled.pendingRepo).toBe(false);
    expect(dsCancelled.session.pendingRepoSetup).toBeUndefined();
    expect(dsCancelled.session.queuedActivationTail?.map(e => ({
      turnId: e.turnId,
      isFollowUp: e.cliInput.isFollowUp,
    }))).toEqual([{ turnId: 'om_picker_m3_fifo', isFollowUp: true }]);
    const cancelledWorker = workersBySession.get(sCancelled.sessionId);
    expect(cancelledWorker).toBeDefined();
    const cancelledInit = cancelledWorker!.sent.find((m: any) => m.type === 'init');
    expect(cancelledInit).toBeDefined();
    expect(cancelledInit.resume).toBe(false);
    expect(cancelledInit.prompt).toContain('<botmux_routing>');
    expect(cancelledInit.prompt).toContain('M2 becomes full opening on no-project restore');
    expect(cancelledInit.prompt).toContain('PeerBot');
    expect(cancelledInit.prompt).toContain('/tmp/restore.png');
    expect(dsCancelled.session.queuedActivationTurnId).toBe('om_picker_m2_promote');
    expect(dsCancelled.session.queuedActivationInput?.trustedCaller?.requestUserOpenId).toBe(USER_B);
    expect(store.read({ larkAppId: APP_ID, sessionId: sCancelled.sessionId, turnId: 'om_picker_m1_cancel' })?.phase).toBe('cancelled');
    expect(clientMocks.deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_old_picker_card_cancel');

    // (2) Cancelled + no tail: stayed idle with ZERO worker spawn; M1 card cancelled
    expect(workersBySession.get(sIdle.sessionId)).toBeUndefined();
    expect(dsIdle.pendingRepo).toBe(false);
    expect(dsIdle.session.pendingRepoSetup).toBeUndefined();
    expect(dsIdle.session.initialUserTurnPending).toBe(true);
    expect(store.read({ larkAppId: APP_ID, sessionId: sIdle.sessionId, turnId: 'om_picker_idle_m1' })?.phase).toBe('cancelled');
    expect(clientMocks.deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_old_picker_card_idle');

    // (3) Uncancelled normal opening: spawned M1 normally with its original prompt and turnId
    const normalWorker = workersBySession.get(sNormal.sessionId);
    expect(normalWorker).toBeDefined();
    const normalInit = normalWorker!.sent.find((m: any) => m.type === 'init');
    expect(normalInit?.prompt).toContain('legitimate uncancelled opening');
    expect(dsNormal.session.queuedActivationTurnId).toBe('om_picker_normal_m1');

    // (4) Bare /repo picker (uncancelled): NOT settled as cancelled idle; followed normal fallback
    expect(workersBySession.get(sBare.sessionId)).toBeDefined();
    expect(dsBare.session.initialUserTurnPending).not.toBe(true);
  });

  it('settles stale cancelled preparation cards when restoring a picker session with selectable projects', async () => {
    const projectsRoot = join(dir, 'projects-with-git');
    const repoAlpha = join(projectsRoot, 'repo-alpha');
    mkdirSync(repoAlpha, { recursive: true });
    execFileSync('git', ['init', '-q', repoAlpha], { stdio: 'ignore' });
    config.daemon.projectsDir = projectsRoot;
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      workingDirs: [projectsRoot],
      replyCardMode: 'unified',
    } as any);

    const store = new TurnReplyCardStore(dir);
    const rootId = 'om_root_restore_withproj_card';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'cancelled picker with projects', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    session.queued = true;
    session.pendingRepoSetup = {
      mode: 'picker',
      linkRefMode: 'disabled',
      prompt: '',
      cancelledCardTurnId: 'om_withproj_m1_cancel',
    };
    session.cancelledActivationTurnIds = ['om_withproj_m1_cancel'];
    sessionStore.updateSession(session);

    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_withproj');
    await updateTurnReplyPreparationStage(
      { session, larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread' } as DaemonSession,
      'om_withproj_m1_cancel',
      'worktree_preparing',
      rootId,
    );
    expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId: 'om_withproj_m1_cancel' })?.phase).toBe('working');

    workerPool.__testOnly_setWorkerSpawner(() => makeFakeWorker());
    const restoredMap = new Map<string, DaemonSession>();
    await restoreActiveSessions(restoredMap);

    const ds = restoredMap.get(sessionKey(rootId, APP_ID))!;
    expect(ds.pendingRepo).toBe(true);
    expect(ds.worker).toBeNull();
    expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId: 'om_withproj_m1_cancel' })?.phase).toBe('cancelled');
  });
});
