import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const larkMocks = vi.hoisted(() => ({
  addReaction: vi.fn(),
  removeReaction: vi.fn(),
  sendSubstituteOwnerFinalOverride: undefined as ((input: any) => Promise<any>) | undefined,
}));

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

vi.mock('../src/im/lark/client.js', async () => {
  const actual = await vi.importActual<any>('../src/im/lark/client.js');
  return { ...actual, addReaction: larkMocks.addReaction, removeReaction: larkMocks.removeReaction };
});

vi.mock('../src/core/substitute-owner-reply.js', async () => {
  const actual = await vi.importActual<any>('../src/core/substitute-owner-reply.js');
  return {
    ...actual,
    sendSubstituteOwnerFinal: (...args: any[]) =>
      larkMocks.sendSubstituteOwnerFinalOverride
        ? larkMocks.sendSubstituteOwnerFinalOverride(args[0])
        : actual.sendSubstituteOwnerFinal(...args),
  };
});

import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as ownerBotUserSend from '../src/core/owner-bot-user-send.js';
import {
  addOwnerReactionViaPrivateBot,
  type OwnerBotUserDeps,
} from '../src/core/owner-bot-user-send.js';
import { personalSubstituteReactions } from '../src/core/personal-substitute-reactions.js';
import { replyTargetPinnedTurnIds } from '../src/core/reply-target.js';
import { SubstituteOwnerSendError } from '../src/core/substitute-owner-reply.js';
import {
  cleanupPendingNativeAckReactions,
  observeAutoWorktreeOpeningReaction,
  privateBotP2pReactionPolicy,
  startTurnReceivedReaction,
} from '../src/core/turn-reaction-receipt.js';
import type { DaemonSession } from '../src/core/types.js';
import {
  __testOnly_deliverFinalOutput as deliverFinalOutput,
  __testOnly_finishTurnReactions as finishTurnReactions,
  __testOnly_setupWorkerHandlers as setupWorkerHandlers,
  initWorkerPool,
  killWorker,
  retireWorkerProcessOnly,
} from '../src/core/worker-pool.js';
import { noteTurnReceived } from '../src/daemon.js';
import * as sessionStore from '../src/services/session-store.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';
import { PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';

const APP = 'cli_native_done_fixture';
const OWNER_OPEN_ID = 'ou_owner_native_done';
const OWNER_UNION_ID = 'on_owner_native_done';

const baseBot = {
  larkAppId: APP,
  larkAppSecret: 'fixture-secret',
  brand: 'feishu' as const,
  cliId: 'traex' as const,
  allowedUsers: [OWNER_OPEN_ID],
  workingDir: '/tmp',
};

let tmpDir = '';
let prevDataDir = '';
let prevSessionDataDir: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  tmpDir = mkdtempSync(join(tmpdir(), 'botmux-native-done-rx-'));
  prevDataDir = config.session.dataDir;
  prevSessionDataDir = process.env.SESSION_DATA_DIR;
  config.session.dataDir = tmpDir;
  process.env.SESSION_DATA_DIR = tmpDir;
  registerBot({ ...baseBot });
});

afterEach(() => {
  larkMocks.sendSubstituteOwnerFinalOverride = undefined;
  vi.restoreAllMocks();
  config.session.dataDir = prevDataDir;
  if (prevSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevSessionDataDir;
  rmSync(tmpDir, { recursive: true, force: true });
});

function makePolicy(patch: Partial<SubstituteOwnerTurnPolicy> = {}, scene: 'p2p' | 'group' = 'p2p'): SubstituteOwnerTurnPolicy {
  return {
    personal: true,
    transport: 'platform',
    personalOwner: { openId: OWNER_OPEN_ID, unionId: OWNER_UNION_ID },
    personalReaction: { enabled: true, processingEmoji: 'Get', doneEmoji: 'DONE' },
    privateBotReactionEmoji: 'Get',
    privateBotDoneReactionEmoji: 'DONE',
    personalBridge: {
      providerChatId: scene === 'p2p' ? 'oc_dm_native' : 'oc_grp_native',
      source: {
        chatId: scene === 'p2p' ? 'oc_dm_native' : 'oc_grp_native',
        chatType: scene,
        chatMode: scene === 'p2p' ? 'direct' : 'group',
        messageId: 'om_trigger',
        senderOpenId: OWNER_OPEN_ID,
        internal: true,
        ...(scene === 'p2p' ? { nativeP2p: true as const } : { nativeGroup: true as const }),
      },
    },
    ...patch,
  };
}

function makeNativeDs(policy: SubstituteOwnerTurnPolicy, turnId = 'om_trigger'): DaemonSession {
  const scene = policy.personalBridge?.source?.chatType ?? 'p2p';
  const chatId = policy.personalBridge?.providerChatId ?? 'oc_dm_native';
  return {
    larkAppId: APP,
    chatId,
    chatType: scene,
    scope: scene === 'p2p' ? 'chat' : 'thread',
    worker: null,
    workerPort: null,
    workerToken: null,
    workerReady: true,
    cliReady: true,
    session: {
      sessionId: `sess_${turnId}`,
      larkAppId: APP,
      chatId,
      chatType: scene,
      scope: scene === 'p2p' ? 'chat' : 'thread',
      rootMessageId: turnId,
      status: 'active',
      createdAt: new Date().toISOString(),
      cliId: 'traex',
      workingDir: '/tmp',
      substitutePersonalBridge: true,
      replyTargets: {
        [turnId]: {
          updatedAt: new Date().toISOString(),
          substitute: true,
          substituteOwnerDelivery: true,
          substituteOwnerPolicy: policy,
        },
      },
    },
  } as unknown as DaemonSession;
}

function readyDeps(events: Array<[string, string]>): OwnerBotUserDeps {
  return {
    checkScopes: () => ({ state: 'ready', missingScopes: [] }),
    resolveToken: async () => ({
      accessToken: 'fixture-owner-user-token',
      scopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES],
    }),
    post: async (url, body: any) => {
      const emoji = String(body?.reaction_type?.emoji_type ?? '');
      events.push(['add', `${url.split('/messages/')[1]}:${emoji}`]);
      return { status: 200, json: { code: 0, data: { reaction_id: `rx_${emoji}` } } };
    },
    del: async url => {
      events.push(['del', String(url.split('/reactions/')[1])]);
      return { status: 200, json: { code: 0, data: {} } };
    },
  };
}

describe('native personal-substitute Worker lane DONE reactions and teardown cleanup', () => {
  it.each(['p2p', 'group'] as const)('adds Get then removes Get and adds DONE via private Bot user token on confirmed %s delivery', async scene => {
    const events: Array<[string, string]> = [];
    const deps = readyDeps(events);
    const ds = makeNativeDs(makePolicy({}, scene));

    const rxId = await startTurnReceivedReaction(ds, 'om_trigger', 'om_trigger', undefined, deps);
    expect(rxId).toBe('rx_Get');
    ds.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger', reactionId: rxId }];

    await finishTurnReactions(ds, { turnId: 'om_trigger', delivered: true, owns: () => true }, deps);

    expect(events).toEqual([
      ['add', 'om_trigger/reactions:Get'],
      ['del', 'rx_Get'],
      ['add', 'om_trigger/reactions:DONE'],
    ]);
    // Hard red line: never fall back to Bot tenant_access_token reactions.
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
    expect(larkMocks.removeReaction).not.toHaveBeenCalled();
  });

  it('defaults legacy native turns without personalReaction to DONE on confirmed delivery', async () => {
    const events: Array<[string, string]> = [];
    const deps = readyDeps(events);
    const legacyPolicy = makePolicy({
      personalReaction: undefined,
      privateBotReactionEmoji: 'Get',
      privateBotDoneReactionEmoji: undefined,
    });
    const ds = makeNativeDs(legacyPolicy);
    expect(privateBotP2pReactionPolicy(ds, 'om_trigger')).toMatchObject({
      emojiType: 'Get',
      doneEmojiType: 'DONE',
    });

    ds.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger', reactionId: 'rx_legacy' }];
    await finishTurnReactions(ds, { turnId: 'om_trigger', delivered: true, owns: () => true }, deps);
    expect(events).toEqual([
      ['del', 'rx_legacy'],
      ['add', 'om_trigger/reactions:DONE'],
    ]);
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
  });

  it('removes processing emoji without adding DONE when doneEmoji is explicitly disabled (null / "")', async () => {
    const events: Array<[string, string]> = [];
    const deps = readyDeps(events);
    const policy = makePolicy({
      personalReaction: { enabled: true, processingEmoji: 'OnIt', doneEmoji: null },
      privateBotReactionEmoji: 'OnIt',
      privateBotDoneReactionEmoji: '',
    });
    const ds = makeNativeDs(policy);
    ds.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger', reactionId: 'rx_OnIt' }];

    await finishTurnReactions(ds, { turnId: 'om_trigger', delivered: true, owns: () => true }, deps);
    expect(events).toEqual([['del', 'rx_OnIt']]);
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
  });

  it('retains existing reaction when processingEmoji === doneEmoji, and adds once if processing was missed', async () => {
    const samePolicy = makePolicy({
      personalReaction: { enabled: true, processingEmoji: 'Get', doneEmoji: 'Get' },
      privateBotReactionEmoji: 'Get',
      privateBotDoneReactionEmoji: 'Get',
    });

    // Already placed -> keep without delete or re-add.
    const keepEvents: Array<[string, string]> = [];
    const keepDs = makeNativeDs(samePolicy);
    keepDs.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger', reactionId: 'rx_Get' }];
    await finishTurnReactions(keepDs, { turnId: 'om_trigger', delivered: true, owns: () => true }, readyDeps(keepEvents));
    expect(keepEvents).toEqual([]);

    // Opening add missed/skipped -> add doneEmoji once on confirmed delivery.
    const missedEvents: Array<[string, string]> = [];
    const missedDs = makeNativeDs(samePolicy);
    missedDs.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger' }];
    await finishTurnReactions(missedDs, { turnId: 'om_trigger', delivered: true, owns: () => true }, readyDeps(missedEvents));
    expect(missedEvents).toEqual([['add', 'om_trigger/reactions:Get']]);
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
  });

  it.each([
    ['failed/empty/suppressed', { delivered: false, owns: () => true }],
    ['ownership lost', { delivered: true, owns: () => false }],
  ] as const)('removes only the processing reaction without DONE on %s', async (_label, terminal) => {
    const events: Array<[string, string]> = [];
    const deps = readyDeps(events);
    const ds = makeNativeDs(makePolicy());
    ds.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger', reactionId: 'rx_Get' }];

    await finishTurnReactions(ds, { turnId: 'om_trigger', ...terminal }, deps);
    if (terminal.owns()) {
      expect(events).toEqual([['del', 'rx_Get']]);
    } else {
      // finishTurnReactions exits early before draining if terminal already lost ownership.
      expect(events).toEqual([]);
    }
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
  });

  it('requires proven delivery on legacy screen-only idle edges before adding native DONE', async () => {
    registerBot({ ...baseBot, cliId: 'claude-code' });
    const noDeliveryEvents: Array<[string, string]> = [];
    const dsUndelivered = makeNativeDs(makePolicy());
    dsUndelivered.session.cliId = 'claude-code';
    dsUndelivered.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger', reactionId: 'rx_Get' }];
    await finishTurnReactions(dsUndelivered, undefined, readyDeps(noDeliveryEvents));
    expect(noDeliveryEvents).toEqual([['del', 'rx_Get']]);

    const deliveredEvents: Array<[string, string]> = [];
    const dsDelivered = makeNativeDs(makePolicy());
    dsDelivered.session.cliId = 'claude-code';
    dsDelivered.deliveredNativeOwnerTurns = new Set(['om_trigger']);
    dsDelivered.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger', reactionId: 'rx_Get' }];
    await finishTurnReactions(dsDelivered, undefined, readyDeps(deliveredEvents));
    expect(deliveredEvents).toEqual([
      ['del', 'rx_Get'],
      ['add', 'om_trigger/reactions:DONE'],
    ]);
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
  });

  it('skips cleanly when total toggle is off, Bot is silentTurnReactions, or private-Bot scope is missing', async () => {
    const disabledDs = makeNativeDs(makePolicy({
      personalReaction: { enabled: false, processingEmoji: 'Get', doneEmoji: 'DONE' },
      privateBotReactionEmoji: undefined,
    }));
    const events: Array<[string, string]> = [];
    const deps = readyDeps(events);
    expect(startTurnReceivedReaction(disabledDs, 'om_trigger', 'om_trigger', undefined, deps)).toBeUndefined();
    expect(events).toEqual([]);

    registerBot({ ...baseBot, silentTurnReactions: true });
    const silentDs = makeNativeDs(makePolicy());
    expect(startTurnReceivedReaction(silentDs, 'om_trigger', 'om_trigger', undefined, deps)).toBeUndefined();
    silentDs.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger', reactionId: 'rx_old' }];
    await finishTurnReactions(silentDs, { turnId: 'om_trigger', delivered: true, owns: () => true }, deps);
    expect(events).toEqual([['del', 'rx_old']]);

    // Missing private-Bot reaction scope: fail-closed locally with zero HTTP calls and zero Bot fallback.
    registerBot({ ...baseBot, silentTurnReactions: false });
    const post = vi.fn();
    const del = vi.fn();
    const unauthDeps: OwnerBotUserDeps = {
      checkScopes: () => ({ state: 'missing_scopes', missingScopes: ['im:message.reactions:write_only'] }),
      resolveToken: vi.fn(),
      post,
      del,
    };
    const unauthDs = makeNativeDs(makePolicy());
    await expect(startTurnReceivedReaction(unauthDs, 'om_trigger', 'om_trigger', undefined, unauthDeps))
      .resolves.toBeUndefined();
    unauthDs.pendingAckReactions = [{ messageId: 'om_trigger', turnId: 'om_trigger' }];
    await finishTurnReactions(unauthDs, { turnId: 'om_trigger', delivered: true, owns: () => true }, unauthDeps);
    expect(post).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
  });

  it('cleans up pending native reactions (including in-flight promises) on crash/close/retire without touching Bot acks', async () => {
    const events: Array<[string, string]> = [];
    const deps = readyDeps(events);
    let resolveInFlight!: (value: string | undefined) => void;
    const inFlight = new Promise<string | undefined>(resolve => { resolveInFlight = resolve; });

    const ds = makeNativeDs(makePolicy());
    ds.pendingAckReactions = [
      { messageId: 'om_trigger', turnId: 'om_trigger', reactionId: 'rx_settled' },
      { messageId: 'om_trigger', turnId: 'om_trigger', pendingReactionId: inFlight },
      { messageId: 'om_trigger', turnId: 'om_trigger' }, // no reactionId -> must not guess-delete
      { messageId: 'om_bot_ordinary', turnId: 'om_bot_ordinary', reactionId: 'rx_bot_keep' },
    ];

    cleanupPendingNativeAckReactions(ds, deps);
    // Synchronously drained native entries; ordinary Bot entry preserved.
    expect(ds.pendingAckReactions).toEqual([
      { messageId: 'om_bot_ordinary', turnId: 'om_bot_ordinary', reactionId: 'rx_bot_keep' },
    ]);
    // Second call is idempotent (no duplicate deletes).
    cleanupPendingNativeAckReactions(ds, deps);
    resolveInFlight('rx_inflight');
    await vi.waitFor(() => expect(events).toEqual([
      ['del', 'rx_settled'],
      ['del', 'rx_inflight'],
    ]));
    expect(larkMocks.removeReaction).not.toHaveBeenCalled();

    // Verify real worker exit, retireWorkerProcessOnly, and killWorker all drain native pendingAckReactions.
    sessionStore.init(APP);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });
    const session = sessionStore.createSession('oc_dm_native', 'om_root', 'exit-clean', 'p2p', 'chat');
    session.substitutePersonalBridge = true;
    session.replyTargets = {
      om_exit: {
        updatedAt: new Date().toISOString(),
        substitute: true,
        substituteOwnerDelivery: true,
        substituteOwnerPolicy: makePolicy(),
      },
    };
    const fakeWorker = Object.assign(new EventEmitter(), {
      killed: false,
      pid: 999999,
      send: vi.fn(),
      kill: vi.fn(() => true),
      stdout: null,
      stderr: null,
    }) as any;
    const liveDs = {
      ...makeNativeDs(makePolicy(), 'om_exit'),
      session,
      worker: fakeWorker,
      workerPort: 9999,
      pendingAckReactions: [{ messageId: 'om_exit', turnId: 'om_exit', reactionId: 'rx_exit' }],
    } as DaemonSession;
    setupWorkerHandlers(liveDs, fakeWorker);
    fakeWorker.emit('exit', 1, null);
    expect(liveDs.pendingAckReactions).toEqual([]);

    const retireDs = makeNativeDs(makePolicy(), 'om_retire');
    retireDs.pendingAckReactions = [{ messageId: 'om_retire', turnId: 'om_retire', reactionId: 'rx_retire' }];
    retireWorkerProcessOnly(retireDs, 'test_retire');
    expect(retireDs.pendingAckReactions).toEqual([]);

    const killDs = makeNativeDs(makePolicy(), 'om_kill');
    killDs.pendingAckReactions = [{ messageId: 'om_kill', turnId: 'om_kill', reactionId: 'rx_kill' }];
    killWorker(killDs);
    expect(killDs.pendingAckReactions).toEqual([]);
  });

  it('confirms addOwnerReactionViaPrivateBot posts with owner user_access_token and no chatId/bot-membership restriction', async () => {
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { reaction_id: 'rx_botless_group' } } }));
    const outcome = await addOwnerReactionViaPrivateBot({
      bot: baseBot,
      openId: OWNER_OPEN_ID,
      messageId: 'om_in_botless_group',
      emojiType: 'Get',
    }, {
      checkScopes: () => ({ state: 'ready', missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'owner-user-token', scopes: ['im:message.reactions:write_only'] }),
      post,
    });
    expect(outcome).toEqual({ ok: true, reactionId: 'rx_botless_group' });
    expect(post).toHaveBeenCalledWith(
      'https://open.feishu.cn/open-apis/im/v1/messages/om_in_botless_group/reactions',
      { reaction_type: { emoji_type: 'Get' } },
      expect.objectContaining({ headers: { authorization: 'Bearer owner-user-token' } }),
    );
  });

  it.each(['claude-code', 'antigravity'] as const)(
    'P0-1: %s screen_update(idle) racing ahead of deferred sendOwner() preserves same-emoji, adds DONE on success, and omits DONE on failure',
    async cliId => {
      registerBot({ ...baseBot, cliId });
      sessionStore.init(APP);
      initWorkerPool({
        sessionReply: vi.fn(async () => 'om_reply'),
        getSessionWorkingDir: () => '/tmp',
        getActiveCount: () => 1,
        closeSession: vi.fn(),
      });

      async function runRace(opts: {
        turnId: string;
        doneEmoji: string | null;
        outcome: 'succeed' | 'fail';
        idleBeforeDeliverCall?: boolean;
      }) {
        const ops: Array<[string, string]> = [];
        let rxSeq = 0;
        const addSpy = vi.spyOn(ownerBotUserSend, 'addOwnerReactionViaPrivateBot').mockImplementation(async input => {
          rxSeq += 1;
          ops.push(['add', input.emojiType]);
          return { ok: true, reactionId: `rx_${opts.turnId}_${rxSeq}` };
        });
        const delSpy = vi.spyOn(ownerBotUserSend, 'deleteOwnerReactionViaPrivateBot').mockImplementation(async input => {
          ops.push(['del', input.reactionId]);
          return { ok: true };
        });
        try {
          const policy = makePolicy({
            personalReaction: { enabled: true, processingEmoji: 'Get', doneEmoji: opts.doneEmoji },
            privateBotDoneReactionEmoji: opts.doneEmoji ?? '',
            personalBridge: {
              providerChatId: 'oc_dm_native',
              source: {
                chatId: 'oc_dm_native',
                chatType: 'p2p',
                chatMode: 'direct',
                messageId: opts.turnId,
                senderOpenId: OWNER_OPEN_ID,
                internal: true,
                nativeP2p: true,
              },
            },
          });
          const session = sessionStore.createSession('oc_dm_native', 'om_root', `race-${opts.turnId}`, 'p2p', 'chat');
          session.cliId = cliId;
          session.substitutePersonalBridge = true;
          session.substitutePersonalSession = true;
          session.substituteOwnerSession = true;
          session.replyTargets = {
            [opts.turnId]: {
              rootMessageId: opts.turnId,
              updatedAt: new Date().toISOString(),
              substitute: true,
              substituteOwnerDelivery: true,
              substituteOwnerPolicy: policy,
            },
          };
          const fakeWorker = Object.assign(new EventEmitter(), {
            killed: false, pid: 10001, send: vi.fn(), kill: vi.fn(() => true), stdout: null, stderr: null,
          }) as any;
          const ds = {
            ...makeNativeDs(policy, opts.turnId),
            session,
            worker: fakeWorker,
            workerGeneration: 1,
            workerPort: 9999,
            currentTurnId: opts.turnId,
            lastScreenStatus: 'working',
          } as DaemonSession;
          setupWorkerHandlers(ds, fakeWorker);

          let resolveSend!: (val: { messageId: string }) => void;
          let rejectSend!: (err: Error) => void;
          const sendPromise = new Promise<{ messageId: string }>((resolve, reject) => {
            resolveSend = resolve;
            rejectSend = reject;
          });
          larkMocks.sendSubstituteOwnerFinalOverride = () => sendPromise;

          personalSubstituteReactions.begin(APP, 'oc_dm_native', opts.turnId, policy, session.sessionId, opts.turnId);
          await vi.waitFor(() => expect(ops).toEqual([['add', 'Get']]));

          let deliveredDone = false;
          if (opts.idleBeforeDeliverCall) {
            // Extreme ordering: screen_update(idle) (plus turn_terminal for claude-code)
            // arrives strictly BEFORE deliverFinalOutput starts.
            fakeWorker.emit('message', { type: 'screen_update', status: 'idle', turnId: opts.turnId });
            if (cliId === 'claude-code') {
              fakeWorker.emit('message', {
                type: 'turn_terminal',
                sessionId: session.sessionId,
                turnId: opts.turnId,
                status: 'completed',
              });
            }
            await vi.waitFor(() => expect(ops).toEqual([['add', 'Get'], ['del', `rx_${opts.turnId}_1`]]));
            deliverFinalOutput(ds, {
              type: 'final_output',
              sessionId: session.sessionId,
              turnId: opts.turnId,
              content: 'final answer',
            } as any, 'race', 0, () => { deliveredDone = true; });
          } else {
            // Standard non-outcome-based CLI race: deliverFinalOutput is awaiting sendOwner()
            // when screen_update(idle) (and turn_terminal for claude-code) arrives first.
            deliverFinalOutput(ds, {
              type: 'final_output',
              sessionId: session.sessionId,
              turnId: opts.turnId,
              content: 'final answer',
            } as any, 'race', 0, () => { deliveredDone = true; });
            fakeWorker.emit('message', { type: 'screen_update', status: 'idle', turnId: opts.turnId });
            if (cliId === 'claude-code') {
              fakeWorker.emit('message', {
                type: 'turn_terminal',
                sessionId: session.sessionId,
                turnId: opts.turnId,
                status: 'completed',
              });
            }
            await new Promise(resolve => setTimeout(resolve, 15));
            // Processing reaction must NOT have been prematurely deleted while sendOwner() is in flight!
            expect(ops).toEqual([['add', 'Get']]);
          }

          if (opts.outcome === 'succeed') {
            resolveSend({ messageId: `om_sent_${opts.turnId}` });
          } else {
            rejectSend(new SubstituteOwnerSendError('lark_send_rejected'));
          }
          await vi.waitFor(() => expect(deliveredDone).toBe(true));
          await new Promise(resolve => setTimeout(resolve, 15));
          return ops;
        } finally {
          addSpy.mockRestore();
          delSpy.mockRestore();
          larkMocks.sendSubstituteOwnerFinalOverride = undefined;
        }
      }

      // Normal config (Get -> DONE) with screen_update(idle) racing ahead of sendOwner()
      expect(await runRace({ turnId: `om_${cliId}_norm`, doneEmoji: 'DONE', outcome: 'succeed' })).toEqual([
        ['add', 'Get'],
        ['del', `rx_om_${cliId}_norm_1`],
        ['add', 'DONE'],
      ]);
      // Same-emoji config (Get === Get): zero delete and zero re-add!
      expect(await runRace({ turnId: `om_${cliId}_same`, doneEmoji: 'Get', outcome: 'succeed' })).toEqual([
        ['add', 'Get'],
      ]);
      // Failed sendOwner(): removes Get, zero DONE!
      expect(await runRace({ turnId: `om_${cliId}_fail`, doneEmoji: 'DONE', outcome: 'fail' })).toEqual([
        ['add', 'Get'],
        ['del', `rx_om_${cliId}_fail_1`],
      ]);
      // Extreme ordering (idle strictly BEFORE deliverFinalOutput starts): DONE is still added on success!
      expect(await runRace({
        turnId: `om_${cliId}_early_idle`, doneEmoji: 'DONE', outcome: 'succeed', idleBeforeDeliverCall: true,
      })).toEqual([
        ['add', 'Get'],
        ['del', `rx_om_${cliId}_early_idle_1`],
        ['add', 'DONE'],
      ]);
      expect(larkMocks.addReaction).not.toHaveBeenCalled();
      expect(larkMocks.removeReaction).not.toHaveBeenCalled();
    },
  );

  it('P0-2: retracts late in-flight add reactionId when worker exits or admission fails before add resolves, and skips noteTurnReceived pendingAck for personal sessions', async () => {
    sessionStore.init(APP);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    // 1. noteTurnReceived does not await or enqueue pendingAckReactions for personal-substitute turns.
    const personalDs = makeNativeDs(makePolicy(), 'om_note_skip');
    personalDs.session.substitutePersonalSession = true;
    personalDs.session.substitutePersonalBridge = true;
    await noteTurnReceived(personalDs, 'om_note_skip', 'hello', undefined, 'om_note_skip', 'Get');
    expect(personalDs.pendingAckReactions).toBeUndefined();
    expect(larkMocks.addReaction).not.toHaveBeenCalled();

    // 2. Real worker.on('exit') during in-flight addOwnerReactionViaPrivateBot -> late rx_late is deleted with zero DONE.
    for (const mode of ['worker_exit', 'admission_failure'] as const) {
      let resolveAdd!: (val: { ok: true; reactionId: string }) => void;
      const deletedIds: string[] = [];
      const addedEmojis: string[] = [];
      const addSpy = vi.spyOn(ownerBotUserSend, 'addOwnerReactionViaPrivateBot').mockImplementation(async input => {
        addedEmojis.push(input.emojiType);
        return new Promise(resolve => { resolveAdd = resolve; });
      });
      const delSpy = vi.spyOn(ownerBotUserSend, 'deleteOwnerReactionViaPrivateBot').mockImplementation(async input => {
        deletedIds.push(input.reactionId);
        return { ok: true };
      });
      try {
        const turnId = mode === 'worker_exit' ? 'om_inflight_exit' : 'om_inflight_admit_fail';
        const policy = makePolicy({
          personalBridge: {
            providerChatId: 'oc_dm_native',
            source: {
              chatId: 'oc_dm_native', chatType: 'p2p', chatMode: 'direct',
              messageId: turnId, senderOpenId: OWNER_OPEN_ID, internal: true, nativeP2p: true,
            },
          },
        });
        const session = sessionStore.createSession('oc_dm_native', 'om_root', `inflight-${mode}`, 'p2p', 'chat');
        session.substitutePersonalBridge = true;
        session.substitutePersonalSession = true;
        const fakeWorker = Object.assign(new EventEmitter(), {
          killed: false, pid: 22222, send: vi.fn(), kill: vi.fn(() => true), stdout: null, stderr: null,
        }) as any;
        const liveDs = { ...makeNativeDs(policy, turnId), session, worker: fakeWorker, workerPort: 9999 } as DaemonSession;
        setupWorkerHandlers(liveDs, fakeWorker);

        personalSubstituteReactions.begin(APP, 'oc_dm_native', turnId, policy, session.sessionId, turnId);
        await vi.waitFor(() => expect(addedEmojis).toEqual(['Get']));

        if (mode === 'worker_exit') {
          fakeWorker.emit('exit', 1, null);
        } else {
          personalSubstituteReactions.end(APP, 'oc_dm_native', turnId);
        }
        // Now the in-flight add finally returns rx_late -> must immediately delete rx_late and never add DONE!
        resolveAdd({ ok: true, reactionId: `rx_late_${mode}` });
        await vi.waitFor(() => expect(deletedIds).toEqual([`rx_late_${mode}`]));
        expect(addedEmojis).toEqual(['Get']);
      } finally {
        addSpy.mockRestore();
        delSpy.mockRestore();
      }
    }
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
    expect(larkMocks.removeReaction).not.toHaveBeenCalled();
  });

  it('P0-3A: pins pendingAckReactions in replyTargetPinnedTurnIds and fails closed without Bot token fallback when replyTargets evicted', async () => {
    registerBot({ ...baseBot, cliId: 'traex', disableStreamingCard: true });
    const ds = makeNativeDs(makePolicy(), 'om_evicted');
    ds.session.substitutePersonalSession = true;
    ds.pendingAckReactions = [{ messageId: 'om_evicted', turnId: 'om_evicted', reactionId: 'rx_evicted' }];
    expect(replyTargetPinnedTurnIds(ds).has('om_evicted')).toBe(true);

    // Even if replyTargets was evicted externally, swapAckReactionBatch must NEVER call Bot addReaction/removeReaction
    // on either a substitutePersonalBridge-only or substitutePersonalSession-only session!
    ds.session.replyTargets = {};
    ds.session.substitutePersonalSession = undefined;
    await finishTurnReactions(ds, { turnId: 'om_evicted', delivered: true, owns: () => true });

    const sessionOnlyDs = makeNativeDs(makePolicy(), 'om_evicted_ws');
    sessionOnlyDs.session.substitutePersonalBridge = undefined;
    sessionOnlyDs.session.substitutePersonalSession = true;
    sessionOnlyDs.session.replyTargets = {};
    sessionOnlyDs.pendingAckReactions = [{ messageId: 'om_evicted_ws', turnId: 'om_evicted_ws', reactionId: 'rx_evicted_ws' }];
    await finishTurnReactions(sessionOnlyDs, { turnId: 'om_evicted_ws', delivered: true, owns: () => true });
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
    expect(larkMocks.removeReaction).not.toHaveBeenCalled();

    // When nativePolicy snapshot is frozen on the ack, eviction still cleans up strictly via private Bot owner token!
    const events: Array<[string, string]> = [];
    const deps = readyDeps(events);
    const snapDs = makeNativeDs(makePolicy(), 'om_snap');
    snapDs.session.replyTargets = {};
    snapDs.pendingAckReactions = [{
      messageId: 'om_snap',
      turnId: 'om_snap',
      reactionId: 'rx_snap',
      nativePolicy: { openId: OWNER_OPEN_ID, emojiType: 'Get', doneEmojiType: 'DONE' },
    }];
    await finishTurnReactions(snapDs, { turnId: 'om_snap', delivered: true, owns: () => true }, deps);
    expect(events).toEqual([
      ['del', 'rx_snap'],
      ['add', 'om_snap/reactions:DONE'],
    ]);
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
    expect(larkMocks.removeReaction).not.toHaveBeenCalled();
  });

  it('P0-3B: Bot WS personal-substitute non-tiered Worker lane uses private Bot owner token (never Bot tenant_access_token)', async () => {
    registerBot({ ...baseBot, cliId: 'claude-code', disableStreamingCard: true });
    sessionStore.init(APP);
    initWorkerPool({
      sessionReply: vi.fn(async () => 'om_reply'),
      getSessionWorkingDir: () => '/tmp',
      getActiveCount: () => 1,
      closeSession: vi.fn(),
    });

    const botWsPolicy: SubstituteOwnerTurnPolicy = {
      personal: true,
      transport: 'platform',
      personalOwner: { openId: OWNER_OPEN_ID, unionId: OWNER_UNION_ID },
      personalReaction: { enabled: true, processingEmoji: 'Get', doneEmoji: 'DONE' },
    };
    const session = sessionStore.createSession('oc_bot_ws_group', 'om_ws_root', 'bot-ws-personal', 'group', 'thread');
    session.cliId = 'claude-code';
    // Bot WS personal substitute sets substitutePersonalSession (NOT substitutePersonalBridge).
    session.substitutePersonalSession = true;
    session.substituteOwnerSession = true;
    session.replyTargets = {
      om_ws_turn: {
        rootMessageId: 'om_ws_turn',
        updatedAt: new Date().toISOString(),
        senderOpenId: OWNER_OPEN_ID,
        substitute: true,
        substituteOwnerDelivery: true,
        substituteOwnerPolicy: botWsPolicy,
      },
    };
    const ds = {
      session,
      larkAppId: APP,
      chatId: 'oc_bot_ws_group',
      chatType: 'group',
      scope: 'thread',
      worker: Object.assign(new EventEmitter(), { killed: false }) as any,
    } as DaemonSession;

    // Legacy Bot reaction entry points MUST NOT fall back to Bot tenant_access_token.
    await noteTurnReceived(ds, 'om_ws_turn', '/ai hello', undefined, 'om_ws_turn', 'Get');
    expect(startTurnReceivedReaction(ds, 'om_ws_turn', 'om_ws_turn', 'Get')).toBeUndefined();
    observeAutoWorktreeOpeningReaction(ds, 'om_ws_turn', 'om_ws_turn', () => true).onAdmission?.('accepted');
    expect(ds.pendingAckReactions).toBeUndefined();
    expect(larkMocks.addReaction).not.toHaveBeenCalled();

    // Unified PersonalSubstituteReactions drives Bot WS Worker lane via private Bot owner token!
    const ops: Array<[string, string]> = [];
    const addSpy = vi.spyOn(ownerBotUserSend, 'addOwnerReactionViaPrivateBot').mockImplementation(async input => {
      ops.push(['add', input.emojiType]);
      return { ok: true, reactionId: 'rx_ws_get' };
    });
    const delSpy = vi.spyOn(ownerBotUserSend, 'deleteOwnerReactionViaPrivateBot').mockImplementation(async input => {
      ops.push(['del', input.reactionId]);
      return { ok: true };
    });
    larkMocks.sendSubstituteOwnerFinalOverride = async () => ({ messageId: 'om_ws_sent' });
    try {
      personalSubstituteReactions.begin(APP, 'oc_bot_ws_group', 'om_ws_turn', botWsPolicy, session.sessionId, 'om_ws_turn');
      await vi.waitFor(() => expect(ops).toEqual([['add', 'Get']]));
      let done = false;
      deliverFinalOutput(ds, {
        type: 'final_output',
        sessionId: session.sessionId,
        turnId: 'om_ws_turn',
        content: 'ws answer',
      } as any, 'ws', 0, () => { done = true; });
      await vi.waitFor(() => expect(done).toBe(true));
      await vi.waitFor(() => expect(ops).toEqual([
        ['add', 'Get'],
        ['del', 'rx_ws_get'],
        ['add', 'DONE'],
      ]));
    } finally {
      addSpy.mockRestore();
      delSpy.mockRestore();
      larkMocks.sendSubstituteOwnerFinalOverride = undefined;
    }

    // Missing scope on Bot WS personal-substitute skips silently with zero Bot fallback.
    const unauthPolicy: SubstituteOwnerTurnPolicy = {
      ...botWsPolicy,
      personalReaction: { enabled: true, processingEmoji: 'Get', doneEmoji: null },
    };
    const missSpy = vi.spyOn(ownerBotUserSend, 'addOwnerReactionViaPrivateBot').mockResolvedValue({
      ok: false, code: 'missing_bot_user_scope', providerAttempted: false,
    });
    try {
      personalSubstituteReactions.begin(APP, 'oc_bot_ws_group', 'om_ws_no_scope', unauthPolicy, session.sessionId, 'om_ws_no_scope');
      personalSubstituteReactions.delivered(APP, 'oc_bot_ws_group', unauthPolicy, 'om_ws_no_scope');
      await new Promise(resolve => setTimeout(resolve, 15));
    } finally {
      missSpy.mockRestore();
    }
    expect(larkMocks.addReaction).not.toHaveBeenCalled();
    expect(larkMocks.removeReaction).not.toHaveBeenCalled();
  });
});
