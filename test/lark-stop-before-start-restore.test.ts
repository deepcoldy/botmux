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

import { getBot, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import { restoreActiveSessions } from '../src/core/session-manager.js';
import { commitPendingOpeningCancellation, settleCancelledPendingOpeningInCommit } from '../src/core/pending-opening-stop.js';
import { hasProtectedSessionMutationOwnership } from '../src/core/session-mutation-guard.js';
import { handleCardAction } from '../src/im/lark/card-handler.js';
import { localeForBot, t } from '../src/i18n/index.js';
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
    await vi.waitFor(() => expect(
      store.read({ larkAppId: APP_ID, sessionId: sCancelled.sessionId, turnId: 'om_picker_m1_cancel' })?.phase,
    ).toBe('cancelled'));
    expect(clientMocks.deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_old_picker_card_cancel');

    // (2) Cancelled + no tail: stayed idle with ZERO worker spawn; M1 card cancelled
    expect(workersBySession.get(sIdle.sessionId)).toBeUndefined();
    expect(dsIdle.pendingRepo).toBe(false);
    expect(dsIdle.session.pendingRepoSetup).toBeUndefined();
    expect(dsIdle.session.initialUserTurnPending).toBe(true);
    await vi.waitFor(() => expect(
      store.read({ larkAppId: APP_ID, sessionId: sIdle.sessionId, turnId: 'om_picker_idle_m1' })?.phase,
    ).toBe('cancelled'));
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

  it('settles a tombstoned picker opening on restore before re-posting the picker card', async () => {
    const projectsRoot = join(dir, 'projects-recalled');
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

    const rootId = 'om_root_restore_tombstoned_picker';
    const turnId = 'om_recalled_picker_m1';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'recalled picker opening', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    session.queued = true;
    session.queuedPrompt = 'RECALLED OPENING';
    session.pendingRepoSetup = {
      mode: 'picker',
      linkRefMode: 'disabled',
      prompt: 'RECALLED OPENING',
      turnId,
      repoCardMessageId: 'om_old_recalled_picker_card',
    };
    session.cancelledActivationTurnIds = [turnId];
    sessionStore.updateSession(session);

    let spawnCount = 0;
    workerPool.__testOnly_setWorkerSpawner(() => {
      spawnCount += 1;
      return makeFakeWorker();
    });
    const restoredMap = new Map<string, DaemonSession>();
    await restoreActiveSessions(restoredMap);

    const ds = restoredMap.get(sessionKey(rootId, APP_ID))!;
    expect(ds.pendingRepo).toBe(false);
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.session.pendingRepoSetup).toBeUndefined();
    expect(ds.session.queued).toBe(false);
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(sessionStore.getSession(session.sessionId)?.cancelledActivationTurnIds).toContain(turnId);
    expect(clientMocks.replyMessage).not.toHaveBeenCalled();
    expect(clientMocks.sendMessage).not.toHaveBeenCalled();
    expect(spawnCount).toBe(0);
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
    session.cancelledActivationTurnIds = ['om_withproj_previous_card', 'om_withproj_m1_cancel'];
    session.cancelledPreparationTurnIds = ['om_withproj_previous_card', 'om_withproj_m1_cancel'];
    sessionStore.updateSession(session);

    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_withproj_previous');
    await updateTurnReplyPreparationStage(
      { session, larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread' } as DaemonSession,
      'om_withproj_previous_card',
      'worktree_preparing',
      rootId,
    );
    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_withproj');
    await updateTurnReplyPreparationStage(
      { session, larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread' } as DaemonSession,
      'om_withproj_m1_cancel',
      'worktree_preparing',
      rootId,
    );
    expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId: 'om_withproj_previous_card' })?.phase).toBe('working');
    expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId: 'om_withproj_m1_cancel' })?.phase).toBe('working');

    workerPool.__testOnly_setWorkerSpawner(() => makeFakeWorker());
    const restoredMap = new Map<string, DaemonSession>();
    await restoreActiveSessions(restoredMap);

    const ds = restoredMap.get(sessionKey(rootId, APP_ID))!;
    expect(ds.pendingRepo).toBe(true);
    expect(ds.worker).toBeNull();
    await vi.waitFor(() => {
      expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId: 'om_withproj_previous_card' })?.phase).toBe('cancelled');
      expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId: 'om_withproj_m1_cancel' })?.phase).toBe('cancelled');
      expect(sessionStore.getSession(session.sessionId)?.cancelledPreparationTurnIds).toBeUndefined();
    });
    // The nested picker setup remains pending; older independent cards must
    // still be recovered in this same restore pass, not a later restart.
    expect(ds.session.pendingRepoSetup?.cancelledCardTurnId).toBe('om_withproj_m1_cancel');
  });

  it('recovers a preparation card when a crash follows durable no-tail settlement before its terminal PATCH', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      workingDirs: [join(dir, 'no-projects-here')],
      replyCardMode: 'unified',
    } as any);

    const rootId = 'om_root_restore_no_tail_crash';
    const turnId = 'om_no_tail_crash_m1';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'cancel before card patch', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    session.queued = true;
    session.queuedPrompt = 'cancel this opening';
    session.pendingRepoSetup = {
      mode: 'picker', linkRefMode: 'disabled', prompt: 'cancel this opening', turnId,
    };
    sessionStore.updateSession(session);
    const ds = {
      session, worker: null, workerPort: null, workerToken: null,
      larkAppId: APP_ID, chatId: CHAT_ID, chatType: 'group', scope: 'thread',
      spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(),
      hasHistory: false, pendingRepo: true, pendingRepoCommitInFlight: true,
      pendingPrompt: 'cancel this opening', pendingTurnId: turnId,
      workingDir: dir, ownerOpenId: OWNER,
    } as DaemonSession;
    const store = new TurnReplyCardStore(dir);
    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_no_tail_crash');
    await updateTurnReplyPreparationStage(ds, turnId, 'worktree_preparing', rootId);

    const outcome = await settleCancelledPendingOpeningInCommit(ds, {
      expectedTurnId: turnId,
      pinWorkingDir: () => {},
      ensureSessionWhiteboard: () => {},
      canPrepareTurn: () => true,
      isStillCurrent: () => true,
      isCodexApp: false,
      promoteQueuedActivationTail: () => false,
      forkWorker: () => { throw new Error('cancelled opening must not fork'); },
      markInitialUserTurnPending: () => {},
      publishAttentionPatch: () => {},
    });
    expect(outcome).toEqual({ kind: 'cancelled_idle', cancelledTurnId: turnId });

    // Crash boundary: cancellation and setup removal are durable, but the caller
    // has not yet PATCHed the preparing card. The independent journal is the
    // only remaining recovery owner; it must not become a replay/execution id.
    const durable = sessionStore.getSession(session.sessionId)!;
    expect(durable.pendingRepoSetup).toBeUndefined();
    expect(durable.cancelledPreparationTurnIds).toEqual([turnId]);
    expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId })?.phase).toBe('working');

    sessionStore.init(APP_ID);
    let spawnCount = 0;
    workerPool.__testOnly_setWorkerSpawner(() => {
      spawnCount += 1;
      return makeFakeWorker();
    });
    const restoredMap = new Map<string, DaemonSession>();
    await restoreActiveSessions(restoredMap);

    await vi.waitFor(() => {
      expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId })?.phase).toBe('cancelled');
      expect(sessionStore.getSession(session.sessionId)?.cancelledPreparationTurnIds).toBeUndefined();
    });
    const restored = restoredMap.get(sessionKey(rootId, APP_ID));
    expect(restored).toBeDefined();
    expect(restored?.pendingTurnId).toBeUndefined();
    expect(restored?.pendingRawTurnId).toBeUndefined();
    expect(spawnCount).toBe(0);
  });

  it('migrates a nested cancelled card key in the same durable write as no-tail setup removal', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      workingDirs: [join(dir, 'no-projects-here')],
      replyCardMode: 'unified',
    } as any);

    const rootId = 'om_root_nested_key_no_tail_migration';
    const oldTurnId = 'om_nested_key_no_tail_old';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'nested key no-tail migration', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    session.queued = true;
    session.pendingRepoSetup = {
      mode: 'picker', linkRefMode: 'disabled', prompt: '', cancelledCardTurnId: oldTurnId,
    };
    session.cancelledActivationTurnIds = [oldTurnId];
    sessionStore.updateSession(session);
    const ds = {
      session, worker: null, workerPort: null, workerToken: null,
      larkAppId: APP_ID, chatId: CHAT_ID, chatType: 'group', scope: 'thread',
      spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(),
      hasHistory: false, pendingRepo: true, pendingRepoCommitInFlight: true,
      workingDir: dir, ownerOpenId: OWNER,
    } as DaemonSession;

    const outcome = await settleCancelledPendingOpeningInCommit(ds, {
      pinWorkingDir: () => {},
      ensureSessionWhiteboard: () => {},
      canPrepareTurn: () => true,
      isStillCurrent: () => true,
      isCodexApp: false,
      promoteQueuedActivationTail: () => false,
      forkWorker: () => { throw new Error('cancelled idle session must not fork'); },
      markInitialUserTurnPending: () => {},
      publishAttentionPatch: () => {},
    });

    expect(outcome).toEqual({ kind: 'cancelled_idle', cancelledTurnId: oldTurnId });
    const durable = sessionStore.getSession(session.sessionId)!;
    expect(durable.pendingRepoSetup).toBeUndefined();
    expect(durable.cancelledPreparationTurnIds).toEqual([oldTurnId]);
  });

  it('migrates a nested cancelled card key in the same durable write as tail promotion', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      allowedUsers: [OWNER, USER_B],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      workingDirs: [join(dir, 'no-projects-here')],
      replyCardMode: 'unified',
    } as any);

    const rootId = 'om_root_nested_key_tail_migration';
    const oldTurnId = 'om_nested_key_tail_old';
    const successorTurnId = 'om_nested_key_tail_successor';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'nested key migration', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    session.queued = true;
    session.pendingRepoSetup = {
      mode: 'picker', linkRefMode: 'disabled', prompt: '', cancelledCardTurnId: oldTurnId,
    };
    session.cancelledActivationTurnIds = [oldTurnId];
    session.queuedActivationTail = [{
      id: 'tail-nested-key-migration', order: 1, turnId: successorTurnId,
      userPrompt: 'successor survives migration', enqueuedAt: Date.now(),
      cliInput: { content: '<followup>successor survives migration</followup>', isFollowUp: true },
      openingSource: { sender: { openId: USER_B, type: 'user' } },
    }];
    sessionStore.updateSession(session);
    const ds = {
      session, worker: null, workerPort: null, workerToken: null,
      larkAppId: APP_ID, chatId: CHAT_ID, chatType: 'group', scope: 'thread',
      spawnedAt: Date.now(), cliVersion: '1.0.0', lastMessageAt: Date.now(),
      hasHistory: false, pendingRepo: true, pendingRepoCommitInFlight: true,
      workingDir: dir, ownerOpenId: OWNER,
    } as DaemonSession;
    workerPool.__testOnly_setWorkerSpawner(() => makeFakeWorker());

    const outcome = await settleCancelledPendingOpeningInCommit(ds, {
      pinWorkingDir: () => {},
      ensureSessionWhiteboard: () => {},
      canPrepareTurn: workerPool.canPrepareQueuedActivationTailTurn,
      isStillCurrent: () => true,
      isCodexApp: false,
      promoteQueuedActivationTail: (target, opts) => workerPool.promoteQueuedActivationTail(target, opts),
      forkWorker: (target, prompt, turnOpts, forkOptions) => workerPool.forkWorker(target, prompt, turnOpts, forkOptions),
      markInitialUserTurnPending: () => {},
      publishAttentionPatch: () => {},
    });

    expect(outcome).toEqual({ kind: 'promoted_tail', cancelledTurnId: oldTurnId, forkAccepted: true });
    const durable = sessionStore.getSession(session.sessionId)!;
    expect(durable.pendingRepoSetup).toBeUndefined();
    expect(durable.cancelledPreparationTurnIds).toEqual([oldTurnId]);
    expect(durable.queuedActivationTurnId).toBe(successorTurnId);
    expect((ds.worker as any).sent.find((message: any) => message.type === 'init')?.prompt)
      .toContain('successor survives migration');
  });

  it('restores a live successor before awaiting an old cancelled card PATCH', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'codex',
      allowedUsers: [OWNER],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      workingDirs: [join(dir, 'no-projects-here')],
      replyCardMode: 'unified',
    } as any);

    const rootId = 'om_root_restore_old_card_live_successor';
    const oldTurnId = 'om_old_card_live_successor';
    const successorTurnId = 'om_live_successor_after_old_card';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'old card must not block successor', dir, 'thread', APP_ID, 'group', OWNER, 'codex',
    );
    session.cancelledActivationTurnIds = [oldTurnId];
    session.cancelledPreparationTurnIds = [oldTurnId];
    const store = new TurnReplyCardStore(dir);
    clientMocks.replyMessage.mockResolvedValueOnce('om_prep_card_old_live_successor');
    await updateTurnReplyPreparationStage(
      { session, larkAppId: APP_ID, chatId: CHAT_ID, scope: 'thread' } as DaemonSession,
      oldTurnId,
      'worktree_preparing',
      rootId,
    );

    session.queued = false;
    session.queuedActivationPending = true;
    session.queuedActivationToken = 'token-live-successor';
    session.queuedActivationTurnId = successorTurnId;
    session.queuedActivationInput = { content: 'live successor opening', isFollowUp: false };
    session.queuedActivationResume = false;
    sessionStore.updateSession(session);

    let releasePatch!: () => void;
    const patchGate = new Promise<void>(resolve => { releasePatch = resolve; });
    clientMocks.updateMessage.mockImplementationOnce(() => patchGate as any);
    let spawnCount = 0;
    workerPool.__testOnly_setWorkerSpawner(() => {
      spawnCount += 1;
      return makeFakeWorker();
    });
    const restoredMap = new Map<string, DaemonSession>();
    const restore = restoreActiveSessions(restoredMap);

    // The old card PATCH is still pending, but execution recovery must already
    // have registered and forked the non-cancelled successor.
    await vi.waitFor(() => expect(spawnCount).toBe(1));
    await restore;
    const restored = restoredMap.get(sessionKey(rootId, APP_ID));
    expect(restored?.worker).toBeDefined();
    expect(restored?.session.queuedActivationTurnId).toBe(successorTurnId);
    await vi.waitFor(() => expect(clientMocks.updateMessage).toHaveBeenCalled());
    // The local card phase is optimistic; the durable journal proves the remote
    // PATCH has not completed yet. Neither may hold back successor execution.
    expect(sessionStore.getSession(session.sessionId)?.cancelledPreparationTurnIds).toEqual([oldTurnId]);

    releasePatch();
    await vi.waitFor(() => {
      expect(store.read({ larkAppId: APP_ID, sessionId: session.sessionId, turnId: oldTurnId })?.phase).toBe('cancelled');
      expect(sessionStore.getSession(session.sessionId)?.cancelledPreparationTurnIds).toBeUndefined();
    });
    expect(sessionStore.getSession(session.sessionId)?.cancelledActivationTurnIds).toEqual([oldTurnId]);
  });

  it('persists confirmation-form retry metadata atomically with tail promotion so a crash before launch-selection commit does not silently auto-start M2 without confirmed model', async () => {
    const selectedDir = mkdtempSync(join(tmpdir(), 'botmux-stop-pre-restore-sel-'));
    tempDirs.push(selectedDir);
    const stranger = 'ou_stranger_crash_restore';
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER, USER_B, USER_C],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      customModels: ['choose-me'],
      customModelsOnly: true,
      replyCardMode: 'unified',
    } as any);
    workerPool.initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: (target: DaemonSession) => target.workingDir || dir,
      getActiveCount: () => 0,
      closeSession: vi.fn(),
    });

    const rootId = 'om_root_crash_after_promote';
    const preCrashCardId = 'om_card_pre_crash_promote';
    const postRestartCardId = 'om_card_post_restart_promote';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'crash after promote', 'group', 'thread', { larkAppId: APP_ID, ownerOpenId: OWNER },
    );
    session.cliId = 'claude-code';
    session.workingDir = dir;
    session.queued = true;
    session.pendingRepoSetup = {
      mode: 'picker',
      requiresConfirmation: true,
      repoCardMessageId: preCrashCardId,
      linkRefMode: 'disabled',
      prompt: 'cancelled M1 opening',
      turnId: 'turn_cw1_m1',
    };
    session.queuedActivationTail = [
      {
        id: 'tail-cw1-m2',
        order: 1,
        turnId: 'turn_cw1_m2',
        userPrompt: 'M2 crash-safe opening',
        enqueuedAt: Date.now(),
        cliInput: {
          content: '<followup>M2 crash-safe opening</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: USER_B, senderType: 'user' },
        },
        openingSource: { sender: { openId: USER_B, type: 'user' } },
      },
      {
        id: 'tail-cw1-m3',
        order: 2,
        turnId: 'turn_cw1_m3',
        userPrompt: 'M3 stays behind in FIFO',
        enqueuedAt: Date.now() + 1,
        cliInput: {
          content: '<followup>M3 stays behind in FIFO</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: USER_C, senderType: 'user' },
        },
        openingSource: { sender: { openId: USER_C, type: 'user' } },
      },
    ];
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
      workingDir: dir,
      ownerOpenId: OWNER,
      pendingRepo: true,
      repoCardMessageId: preCrashCardId,
      pendingPrompt: 'cancelled M1 opening',
      pendingTurnId: 'turn_cw1_m1',
      worktreeCreating: true,
    };
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    ds.worktreeCreating = false;

    // Simulate process exit right AFTER promoteQueuedActivationTail persisted,
    // BEFORE commitLaunchSelection commits dir/model or forkWorker runs.
    let diskAfterPromote: ReturnType<typeof sessionStore.getSessionFresh>;
    await expect(settleCancelledPendingOpeningInCommit(ds, {
      pinWorkingDir: () => { ds.workingDir = selectedDir; ds.session.workingDir = selectedDir; },
      commitLaunchSelection: () => {
        diskAfterPromote = sessionStore.getSessionFresh(session.sessionId);
        throw new Error('simulated process exit before launch commit');
      },
      retainTopicStartRetry: true,
      ensureSessionWhiteboard: () => {},
      canPrepareTurn: workerPool.canPrepareQueuedActivationTailTurn,
      isStillCurrent: () => true,
      isCodexApp: false,
      promoteQueuedActivationTail: workerPool.promoteQueuedActivationTail,
      forkWorker: workerPool.forkWorker,
      markInitialUserTurnPending: () => {},
      publishAttentionPatch: () => {},
    })).rejects.toThrow('simulated process exit before launch commit');

    // Fresh SQLite snapshot proves confirmation gate and activation journal
    // were persisted together while dir/model remain uncommitted.
    expect(diskAfterPromote?.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(diskAfterPromote?.pendingRepoSetup?.prompt).toBe('');
    expect(diskAfterPromote?.pendingRepoSetup?.repoCardMessageId).toBe(preCrashCardId);
    expect(diskAfterPromote?.queuedActivationPending).toBe(true);
    expect(diskAfterPromote?.queuedActivationTurnId).toBe('turn_cw1_m2');
    expect(diskAfterPromote?.queuedActivationTail?.map(e => e.turnId)).toEqual(['turn_cw1_m3']);
    expect(diskAfterPromote?.modelPin).toBeUndefined();
    expect(diskAfterPromote?.workingDir).toBe(dir);

    // Cold daemon restart from SQLite: must NOT auto-fork M2 without model confirmation.
    sessionStore.init(APP_ID);
    clientMocks.replyMessage.mockResolvedValue(postRestartCardId);
    const restoredActive = new Map<string, DaemonSession>();
    let spawnCount = 0;
    let spawnedWorker: ReturnType<typeof makeFakeWorker> | undefined;
    workerPool.__testOnly_setWorkerSpawner(() => {
      spawnCount += 1;
      spawnedWorker = makeFakeWorker();
      return spawnedWorker;
    });

    await restoreActiveSessions(restoredActive, new Set());
    expect(spawnCount).toBe(0);
    const restoredDs = restoredActive.get(sessionKey(rootId, APP_ID))!;
    expect(restoredDs.pendingRepo).toBe(true);
    expect(restoredDs.repoCardMessageId).toBe(postRestartCardId);
    expect(restoredDs.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(restoredDs.session.modelPin).toBeUndefined();
    expect(restoredDs.workingDir).toBe(dir);
    expect(clientMocks.deleteMessage).toHaveBeenCalledWith(APP_ID, preCrashCardId);

    const submitCard = (cardMessageId: string, operatorOpenId = OWNER, model = 'choose-me') => handleCardAction(
      {
        context: { open_message_id: cardMessageId },
        operator: { open_id: operatorOpenId },
        action: {
          value: { action: 'topic_start_submit', root_id: rootId, session_id: restoredDs.session.sessionId },
          form_value: { topic_start_repo: selectedDir, topic_start_model: model },
        },
      },
      {
        activeSessions: restoredActive,
        sessionReply: vi.fn(async () => 'om_reply'),
        getActiveCount: () => restoredActive.size,
        lastRepoScan: new Map(),
      },
      APP_ID,
    );

    const loc = localeForBot(APP_ID);
    // Negative controls: stale pre-crash card, unauthorized user, revoked model.
    expect((await submitCard(preCrashCardId))?.toast?.type).toBe('warning');
    expect(await submitCard(postRestartCardId, stranger)).toBeUndefined();
    getBot(APP_ID).config.customModels = ['other-model'];
    const revokedRes = await submitCard(postRestartCardId, OWNER, 'choose-me');
    expect(revokedRes?.toast?.type).toBe('warning');
    expect(revokedRes?.toast?.content).toBe(t('card.topic_start.model_changed', undefined, loc));
    expect(spawnCount).toBe(0);
    expect(restoredDs.session.modelPin).toBeUndefined();

    // Valid confirmation launches exact M2 with confirmed dir + model, preserving M3 FIFO.
    getBot(APP_ID).config.customModels = ['choose-me'];
    expect(await submitCard(postRestartCardId, OWNER, 'choose-me')).toBeUndefined();
    expect(spawnCount).toBe(1);
    const initMsg = spawnedWorker?.sent.find((m: any) => m?.type === 'init');
    expect(initMsg?.model).toBe('choose-me');
    expect(initMsg?.workingDir).toBe(selectedDir);
    expect(initMsg?.resume).toBe(false);
    expect(initMsg?.prompt).toContain('M2 crash-safe opening');
    expect(initMsg?.prompt).not.toContain('cancelled M1 opening');
    expect(initMsg?.prompt).not.toContain('<followup>');
    expect(restoredDs.pendingRepo).toBe(false);
    expect(restoredDs.session.modelPin?.model).toBe('choose-me');
    expect(restoredDs.session.queuedActivationTail?.map(e => e.turnId)).toEqual(['turn_cw1_m3']);
    const afterStartDisk = sessionStore.getSessionFresh(session.sessionId)!;
    expect(afterStartDisk.pendingRepoSetup).toBeUndefined();
    expect(afterStartDisk.modelPin?.model).toBe('choose-me');
    expect(afterStartDisk.workingDir).toBe(selectedDir);

    // Single delivery: 2nd click on the restored card is rejected.
    expect((await submitCard(postRestartCardId, OWNER, 'choose-me'))?.toast?.type).toBe('warning');
    expect(spawnCount).toBe(1);

    // Real worker ACK clears the activation journal with zero pendingRepoSetup leak.
    const ackToken = restoredDs.session.queuedActivationToken!;
    expect(ackToken).toBeTruthy();
    spawnedWorker!.emit('message', {
      type: 'queued_activation_submitted',
      sessionId: session.sessionId,
      activationToken: ackToken,
      sessionContract: {
        version: 2,
        session: initMsg.sessionContract.session,
        producer: initMsg.sessionContract.worker,
        sequence: 1,
        eventId: `${initMsg.sessionContract.worker.workerId}:1`,
        scope: {},
      },
    });
    await vi.waitFor(() => {
      const settled = sessionStore.getSessionFresh(session.sessionId)!;
      expect(settled.queuedActivationPending).toBeUndefined();
      expect(settled.pendingRepoSetup).toBeUndefined();
    });
  });

  it('does not auto-start M2 without modelPin when daemon restarts after a real topic-start fork failure rolled back dir/model', async () => {
    const selectedDir = mkdtempSync(join(tmpdir(), 'botmux-stop-pre-restore-rb-'));
    tempDirs.push(selectedDir);
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER, USER_B, USER_C],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      customModels: ['choose-me'],
      customModelsOnly: true,
      replyCardMode: 'unified',
    } as any);
    workerPool.initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: (target: DaemonSession) => target.workingDir || dir,
      getActiveCount: () => 0,
      closeSession: vi.fn(),
    });

    const rootId = 'om_root_restart_after_rollback';
    const cardId = 'om_card_restart_after_rollback';
    const restoredCardId = 'om_card_after_rollback_restart';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'restart after fork rollback', 'group', 'thread', { larkAppId: APP_ID, ownerOpenId: OWNER },
    );
    session.cliId = 'claude-code';
    session.workingDir = dir;
    session.queued = true;
    session.pendingRepoSetup = {
      mode: 'picker',
      requiresConfirmation: true,
      repoCardMessageId: cardId,
      linkRefMode: 'disabled',
      prompt: 'cancelled M1 rollback',
      turnId: 'turn_rb_m1',
    };
    session.queuedActivationTail = [
      {
        id: 'tail-rb-m2',
        order: 1,
        turnId: 'turn_rb_m2',
        userPrompt: 'M2 waits for confirmed restart retry',
        enqueuedAt: Date.now(),
        cliInput: {
          content: '<followup>M2 waits for confirmed restart retry</followup>',
          isFollowUp: true,
          trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: USER_B, senderType: 'user' },
        },
        openingSource: { sender: { openId: USER_B, type: 'user' } },
      },
    ];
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
      workingDir: dir,
      ownerOpenId: OWNER,
      pendingRepo: true,
      repoCardMessageId: cardId,
      pendingPrompt: 'cancelled M1 rollback',
      pendingTurnId: 'turn_rb_m1',
      worktreeCreating: true,
    };
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    ds.worktreeCreating = false;
    const activeSessions = new Map<string, DaemonSession>([[sessionKey(rootId, APP_ID), ds]]);

    // Real handleCardAction fails during spawn -> onForkFailure rolls back dir/model and keeps confirmation gate.
    workerPool.__testOnly_setWorkerSpawner(() => { throw new Error('spawn ENOMEM'); });
    const failRes = await handleCardAction(
      {
        context: { open_message_id: cardId },
        operator: { open_id: OWNER },
        action: {
          value: { action: 'topic_start_submit', root_id: rootId, session_id: session.sessionId },
          form_value: { topic_start_repo: selectedDir, topic_start_model: 'choose-me' },
        },
      },
      {
        activeSessions,
        sessionReply: vi.fn(async () => 'om_reply'),
        getActiveCount: () => activeSessions.size,
        lastRepoScan: new Map(),
      },
      APP_ID,
    );
    expect(failRes?.toast?.type).toBe('error');
    const diskAfterRollback = sessionStore.getSessionFresh(session.sessionId)!;
    expect(diskAfterRollback.queuedActivationPending).toBe(true);
    expect(diskAfterRollback.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(diskAfterRollback.modelPin).toBeUndefined();
    expect(diskAfterRollback.workingDir).toBe(dir);

    // Cold restart from disk: must stay pending confirmation (zero auto-spawn).
    sessionStore.init(APP_ID);
    clientMocks.replyMessage.mockResolvedValue(restoredCardId);
    const restoredActive = new Map<string, DaemonSession>();
    let spawnCount = 0;
    let spawnedWorker: ReturnType<typeof makeFakeWorker> | undefined;
    workerPool.__testOnly_setWorkerSpawner(() => {
      spawnCount += 1;
      spawnedWorker = makeFakeWorker();
      return spawnedWorker;
    });

    await restoreActiveSessions(restoredActive, new Set());
    expect(spawnCount).toBe(0);
    const restoredDs = restoredActive.get(sessionKey(rootId, APP_ID))!;
    expect(restoredDs.pendingRepo).toBe(true);
    expect(restoredDs.repoCardMessageId).toBe(restoredCardId);
    expect(restoredDs.session.modelPin).toBeUndefined();

    // Confirming the restored card launches M2 with the confirmed model and directory.
    const okRes = await handleCardAction(
      {
        context: { open_message_id: restoredCardId },
        operator: { open_id: OWNER },
        action: {
          value: { action: 'topic_start_submit', root_id: rootId, session_id: session.sessionId },
          form_value: { topic_start_repo: selectedDir, topic_start_model: 'choose-me' },
        },
      },
      {
        activeSessions: restoredActive,
        sessionReply: vi.fn(async () => 'om_reply'),
        getActiveCount: () => restoredActive.size,
        lastRepoScan: new Map(),
      },
      APP_ID,
    );
    expect(okRes).toBeUndefined();
    expect(spawnCount).toBe(1);
    const initMsg = spawnedWorker?.sent.find((m: any) => m?.type === 'init');
    expect(initMsg?.model).toBe('choose-me');
    expect(initMsg?.workingDir).toBe(selectedDir);
    expect(initMsg?.prompt).toContain('M2 waits for confirmed restart retry');
    expect(sessionStore.getSessionFresh(session.sessionId)?.pendingRepoSetup).toBeUndefined();
    // After ACK with empty tail, zero protected ownership remains.
    spawnedWorker!.emit('message', {
      type: 'queued_activation_submitted',
      sessionId: session.sessionId,
      activationToken: restoredDs.session.queuedActivationToken!,
      sessionContract: {
        version: 2,
        session: initMsg.sessionContract.session,
        producer: initMsg.sessionContract.worker,
        sequence: 1,
        eventId: `${initMsg.sessionContract.worker.workerId}:1`,
        scope: {},
      },
    });
    await vi.waitFor(() => {
      const settled = sessionStore.getSessionFresh(session.sessionId)!;
      expect(settled.queuedActivationPending).toBeUndefined();
      expect(settled.pendingRepoSetup).toBeUndefined();
      expect(hasProtectedSessionMutationOwnership(settled)).toBe(false);
    });
  });

  it('recovers M2 with confirmed modelPin when crashing after launch-selection commit and preserves non-topic-start auto-recovery', async () => {
    const selectedDir = mkdtempSync(join(tmpdir(), 'botmux-stop-pre-restore-post-'));
    tempDirs.push(selectedDir);
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER, USER_B],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      customModels: ['choose-me'],
      customModelsOnly: true,
      replyCardMode: 'unified',
    } as any);
    workerPool.initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: (target: DaemonSession) => target.workingDir || dir,
      getActiveCount: () => 0,
      closeSession: vi.fn(),
    });

    // Part 1: Crash AFTER commitLaunchSelection committed (inside forkWorker before onForkFailure).
    const rootId = 'om_root_crash_post_commit';
    const cardId = 'om_card_crash_post_commit';
    const session = sessionStore.createSession(
      CHAT_ID, rootId, 'crash post commit', 'group', 'thread', { larkAppId: APP_ID, ownerOpenId: OWNER },
    );
    session.cliId = 'claude-code';
    session.workingDir = dir;
    session.queued = true;
    session.pendingRepoSetup = {
      mode: 'picker',
      requiresConfirmation: true,
      repoCardMessageId: cardId,
      linkRefMode: 'disabled',
      prompt: 'cancelled M1 post commit',
      turnId: 'turn_pc_m1',
    };
    session.queuedActivationTail = [{
      id: 'tail-pc-m2',
      order: 1,
      turnId: 'turn_pc_m2',
      userPrompt: 'M2 recovers with confirmed pin',
      enqueuedAt: Date.now(),
      cliInput: {
        content: '<followup>M2 recovers with confirmed pin</followup>',
        isFollowUp: true,
        trustedCaller: { requestLarkAppId: APP_ID, requestUserOpenId: USER_B, senderType: 'user' },
      },
      openingSource: { sender: { openId: USER_B, type: 'user' } },
    }];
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
      workingDir: dir,
      ownerOpenId: OWNER,
      pendingRepo: true,
      repoCardMessageId: cardId,
      pendingPrompt: 'cancelled M1 post commit',
      pendingTurnId: 'turn_pc_m1',
      worktreeCreating: true,
    };
    expect(commitPendingOpeningCancellation(ds).cancelled).toBe(true);
    ds.worktreeCreating = false;
    const activeSessions = new Map<string, DaemonSession>([[sessionKey(rootId, APP_ID), ds]]);

    let midForkDisk: ReturnType<typeof sessionStore.getSessionFresh>;
    workerPool.__testOnly_setWorkerSpawner(() => {
      midForkDisk = sessionStore.getSessionFresh(session.sessionId);
      throw new Error('simulated kill during spawn');
    });
    await handleCardAction(
      {
        context: { open_message_id: cardId },
        operator: { open_id: OWNER },
        action: {
          value: { action: 'topic_start_submit', root_id: rootId, session_id: session.sessionId },
          form_value: { topic_start_repo: selectedDir, topic_start_model: 'choose-me' },
        },
      },
      {
        activeSessions,
        sessionReply: vi.fn(async () => 'om_reply'),
        getActiveCount: () => activeSessions.size,
        lastRepoScan: new Map(),
      },
      APP_ID,
    );
    expect(midForkDisk?.pendingRepoSetup).toBeUndefined();
    expect(midForkDisk?.modelPin?.model).toBe('choose-me');
    expect(midForkDisk?.workingDir).toBe(selectedDir);
    expect(midForkDisk?.queuedActivationPending).toBe(true);

    // Restore from that exact mid-fork disk snapshot (before onForkFailure could write).
    sessionStore.updateSession(midForkDisk!, { modelPinWrite: true });
    sessionStore.init(APP_ID);
    const restoredActive = new Map<string, DaemonSession>();
    let spawnCount = 0;
    let spawnedWorker: ReturnType<typeof makeFakeWorker> | undefined;
    workerPool.__testOnly_setWorkerSpawner(() => {
      spawnCount += 1;
      spawnedWorker = makeFakeWorker();
      return spawnedWorker;
    });

    await restoreActiveSessions(restoredActive, new Set());
    expect(spawnCount).toBe(1);
    const initMsg = spawnedWorker?.sent.find((m: any) => m?.type === 'init');
    expect(initMsg?.model).toBe('choose-me');
    expect(initMsg?.workingDir).toBe(selectedDir);
    expect(initMsg?.prompt).toContain('M2 recovers with confirmed pin');
    expect(sessionStore.getSessionFresh(session.sessionId)?.pendingRepoSetup).toBeUndefined();

    // Part 2 (Negative control): Non-topic-start promoted activation without requiresConfirmation still auto-recovers.
    sessionStore.closeSession(session.sessionId);
    const plainRoot = 'om_root_plain_auto_recover';
    const plainSession = sessionStore.createSession(
      CHAT_ID, plainRoot, 'plain auto recover', 'group', 'thread', { larkAppId: APP_ID, ownerOpenId: OWNER },
    );
    plainSession.cliId = 'claude-code';
    plainSession.workingDir = selectedDir;
    plainSession.queued = false;
    plainSession.queuedActivationPending = true;
    plainSession.queuedActivationToken = 'tok-plain-auto';
    plainSession.queuedActivationTurnId = 'turn_plain_m2';
    plainSession.queuedActivationInput = { content: 'plain promoted M2', isFollowUp: false };
    plainSession.queuedActivationResume = false;
    sessionStore.updateSession(plainSession);
    sessionStore.init(APP_ID);

    const restoredPlain = new Map<string, DaemonSession>();
    let plainSpawns = 0;
    workerPool.__testOnly_setWorkerSpawner(() => {
      plainSpawns += 1;
      return makeFakeWorker();
    });
    await restoreActiveSessions(restoredPlain, new Set());
    expect(plainSpawns).toBe(1);
    expect(restoredPlain.get(sessionKey(plainRoot, APP_ID))?.worker).toBeDefined();
  });

  it('settles cancelled promoted topic-start heads to idle or restores the successor confirmation card without auto-forking', async () => {
    registerBot({
      larkAppId: APP_ID,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedUsers: [OWNER],
      defaultWorkingDir: dir,
      defaultWorkingDirAutoWorktree: false,
      customModels: ['choose-me'],
      customModelsOnly: true,
      replyCardMode: 'unified',
    } as any);

    const makeCancelledHead = (rootId: string, withSuccessor: boolean) => {
      const session = sessionStore.createSession(
        CHAT_ID, rootId, 'cancel topic-start promoted head', dir, 'thread', APP_ID, 'group', OWNER, 'claude-code',
      );
      const oldTurnId = `${rootId}_m1`;
      const cancelledHeadTurnId = `${rootId}_m2`;
      session.queued = false;
      session.pendingRepoSetup = {
        mode: 'picker', linkRefMode: 'disabled', prompt: '', requiresConfirmation: true,
        repoCardMessageId: `${rootId}_card`, cancelledCardTurnId: oldTurnId,
      };
      session.cancelledActivationTurnIds = [oldTurnId, cancelledHeadTurnId];
      session.queuedActivationPending = true;
      session.queuedActivationToken = `${rootId}_token`;
      session.queuedActivationTurnId = cancelledHeadTurnId;
      session.queuedActivationInput = { content: 'cancelled promoted M2', isFollowUp: false };
      session.queuedActivationResume = false;
      if (withSuccessor) {
        session.queuedActivationTail = [{
          id: `${rootId}_tail_m3`, order: 1, turnId: `${rootId}_m3`,
          userPrompt: 'eligible M3 after cancelled M2', enqueuedAt: Date.now(),
          cliInput: { content: '<followup>eligible M3 after cancelled M2</followup>', isFollowUp: true },
          openingSource: { sender: { openId: OWNER, type: 'user' } },
        }];
      }
      sessionStore.updateSession(session);
      return session;
    };

    const rootIdle = 'om_restore_cancelled_topic_head_idle';
    makeCancelledHead(rootIdle, false);
    const rootSuccessor = 'om_restore_cancelled_topic_head_successor';
    const successor = makeCancelledHead(rootSuccessor, true);
    let spawnCount = 0;
    workerPool.__testOnly_setWorkerSpawner(() => {
      spawnCount += 1;
      return makeFakeWorker();
    });
    clientMocks.replyMessage.mockResolvedValue('om_restored_topic_confirmation');
    const restoredMap = new Map<string, DaemonSession>();
    await restoreActiveSessions(restoredMap);

    const idle = restoredMap.get(sessionKey(rootIdle, APP_ID))!;
    expect(idle.pendingRepo).toBe(false);
    expect(idle.session.pendingRepoSetup).toBeUndefined();
    expect(idle.session.initialUserTurnPending).toBe(true);
    expect(hasProtectedSessionMutationOwnership(idle)).toBe(false);

    const promoted = restoredMap.get(sessionKey(rootSuccessor, APP_ID))!;
    expect(promoted.pendingRepo).toBe(true);
    expect(promoted.repoCardMessageId).toBe('om_restored_topic_confirmation');
    expect(promoted.session.pendingRepoSetup?.requiresConfirmation).toBe(true);
    expect(promoted.session.queuedActivationTurnId).toBe(`${rootSuccessor}_m3`);
    expect(hasProtectedSessionMutationOwnership(promoted)).toBe(true);
    expect(sessionStore.getSession(successor.sessionId)?.pendingRepoSetup?.repoCardMessageId)
      .toBe('om_restored_topic_confirmation');
    expect(spawnCount).toBe(0);

    // The restored confirmation is executable, not just a durable marker: the
    // same M3 must launch through Path1 without a stale pendingPrompt mirror
    // causing another cancellation or a second promotion.
    let confirmedWorker: ReturnType<typeof makeFakeWorker> | undefined;
    workerPool.__testOnly_setWorkerSpawner(() => {
      spawnCount += 1;
      confirmedWorker = makeFakeWorker();
      return confirmedWorker;
    });
    await handleCardAction({
      context: { open_message_id: 'om_restored_topic_confirmation' },
      operator: { open_id: OWNER },
      action: {
        value: { action: 'topic_start_submit', root_id: rootSuccessor, session_id: successor.sessionId },
        form_value: { topic_start_path: dir, topic_start_model: 'choose-me' },
      },
    }, {
      activeSessions: restoredMap,
      sessionReply: vi.fn(async () => 'om_confirm'),
      getActiveCount: () => restoredMap.size,
      lastRepoScan: new Map(),
    }, APP_ID);

    expect(spawnCount).toBe(1);
    const initMsg = confirmedWorker?.sent.find((message: any) => message?.type === 'init');
    expect(initMsg?.turnId).toBe(`${rootSuccessor}_m3`);
    expect(initMsg?.model).toBe('choose-me');
    expect(initMsg?.resume).toBe(false);
    expect(initMsg?.prompt).toContain('eligible M3 after cancelled M2');
    expect(initMsg?.prompt).not.toContain('<followup>');
    expect(promoted.pendingRepo).toBe(false);
    expect(promoted.session.pendingRepoSetup).toBeUndefined();
    expect(promoted.session.modelPin?.model).toBe('choose-me');
    expect(promoted.session.queuedActivationTurnId).toBe(`${rootSuccessor}_m3`);
    expect(promoted.session.queuedActivationTail).toBeUndefined();
  });
});
