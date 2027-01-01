import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  create: vi.fn(),
  reply: vi.fn(),
  patch: vi.fn(),
  delete: vi.fn(),
  upload: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {
    request = mocks.request;
    im = {
      v1: {
        message: {
          create: mocks.create,
          reply: mocks.reply,
          patch: mocks.patch,
          delete: mocks.delete,
        },
        file: { create: mocks.upload },
        chat: { get: async () => ({ code: 0, data: { chat_mode: 'group' } }) },
      },
    };
  },
}));

import {
  CARD_POSTING_SENTINEL,
  __testOnly_setupWorkerHandlers as setupWorkerHandlers,
  buildStreamingCardJson,
  cachedStreamingCardStatus,
  closeSession,
  deliverSubstituteControlCard,
  getActiveSessionsRegistry,
  initWorkerPool,
  markPersonalSubstituteOwnerDmDelivery,
  parkStreamCard,
  postFreshStreamingCard,
  postTurnStartingCard,
  publishLiveStreamingCard,
  recallFrozenCards,
  reconcileRestoredStreamingCardStatus,
  refreshStreamingCardUsage,
  restorePersonalSubstituteOwnerDmDeliverySettlement,
  scheduleCardPatch,
  screenshotSourceSuppressed,
  setActiveSessionsRegistry,
  streamingCardDisabled,
} from '../src/core/worker-pool.js';
import { isGroupJoinStatusTurn, publishGroupJoinStatus, settleGroupJoinStatus, settleGroupJoinStatusForTerminal } from '../src/core/group-join-status-card.js';
import { authorizePersonalSubstituteOwnerDmCardAction, personalSubstituteOwnerDmRequired, personalSubstituteOwnerDmTarget } from '../src/core/personal-substitute-owner-dm-card.js';
import { streamingCardDisabledFor } from '../src/core/turn-reaction-receipt.js';
import { beginReplyTargetTurn, replyTargetPinnedTurnIds } from '../src/core/reply-target.js';
import { reconcileResumedStreamingCard } from '../src/core/resume-streaming-card.js';
import { getBot, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { writePersonalSubstituteConfig } from '../src/global-config.js';
import { resetTerminalProxy, setTerminalProxyPort } from '../src/core/terminal-url.js';
import { clearPlatformBinding, writePlatformBinding } from '../src/platform/binding.js';
import * as sessionStore from '../src/services/session-store.js';
import { activeSessionKey, sessionAnchorId, type DaemonSession } from '../src/core/types.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';
import { frozenIdleLabel } from '../src/im/lark/card-builder.js';
import { loadFrozenCards } from '../src/services/frozen-card-store.js';
import { __testOnly_activeSessions as activeSessions, __testOnly_sessionReply as sessionReply, beginNewTurn } from '../src/daemon.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import { STREAM_STATUS_TEMPLATE_MAP } from '../src/im/lark/stream-status-palette.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import {
  FEISHU_UUID_MAX_LEN,
  FEISHU_UUID_PATTERN,
  invalidateTurnStreamingCardPostSlot,
} from '../src/core/streaming-card-post-slot.js';

const APP = 'cli_streamcarduuidint';
const OWNER = 'ou_stream_card_owner';
const CHAT = 'oc_stream_uuid_chat';
const ROOT = 'om_stream_uuid_root';

const oldDataDir = config.session.dataDir;
const originalRegistry = getActiveSessionsRegistry();

type StoredFeishuMessage = {
  messageId: string;
  endpoint: 'create' | 'reply';
  destination: string;
  replyInThread?: boolean;
  uuid: string;
  content: string;
  deleted: boolean;
};

type WireAttempt = {
  endpoint: 'create' | 'reply';
  destination: string;
  replyInThread?: boolean;
  uuid: string;
  content: string;
  cardNonce?: string;
  outcome: 'ok' | 'dedup_ok' | 'http500_after_commit' | 'http400' | 'withdrawn';
  messageId?: string;
};

function extractCardNonce(cardJson: string): string | undefined {
  const m = /"card_nonce":"([^"]+)"/.exec(cardJson);
  return m?.[1];
}

function extractCardTemplate(cardJson: string): string | undefined {
  try {
    return JSON.parse(cardJson)?.header?.template;
  } catch {
    return undefined;
  }
}

function cardButtons(cardJson: string): any[] {
  const buttons: any[] = [];
  const walk = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'button') buttons.push(node);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  };
  walk(JSON.parse(cardJson));
  return buttons;
}

function expectDirectOwnerTerminal(cardJson: string, sessionId: string, turnId: string): void {
  const buttons = cardButtons(cardJson);
  const direct = buttons.filter(button => button.multi_url);
  expect(direct).toHaveLength(1);
  expect(buttons[0]).toBe(direct[0]);
  expect(direct[0].value).toBeUndefined();
  const href = direct[0].multi_url.url as string;
  expect(new URL(href).searchParams.get('next')).toBe(`/s/${sessionId}?twinTurn=${turnId}`);
  expect(href).not.toContain('viewToken');
  expect(href).not.toContain('token=');
}

function makeAxios500Code2200(): Error {
  return Object.assign(new Error('Request failed with status code 500'), {
    isAxiosError: true,
    response: {
      status: 500,
      data: { code: 2200, msg: 'internal error' },
    },
  });
}

function makeAxios400Deterministic(): Error {
  return Object.assign(new Error('Request failed with status code 400'), {
    isAxiosError: true,
    response: {
      status: 400,
      data: { code: 230099, msg: 'card build failed' },
    },
  });
}

function makeAxiosWithdrawn(code = 230011): Error {
  return Object.assign(new Error(`lark code ${code}`), {
    isAxiosError: true,
    response: {
      status: 400,
      data: { code, msg: code === 230031 ? 'update expired' : 'message withdrawn' },
    },
  });
}

class FeishuDedupeSimulator {
  private seq = 0;
  readonly byUuid = new Map<string, StoredFeishuMessage>();
  readonly byId = new Map<string, StoredFeishuMessage>();
  readonly wireAttempts: WireAttempt[] = [];
  readonly patches: Array<{ messageId: string; content: string }> = [];
  readonly deletes: string[] = [];

  /** Per-attempt error injector for create/reply: '500_commit' commits server-side THEN throws HTTP 500 code=2200. */
  nextPostMode: (uuid: string, cardNonce?: string) => 'ok' | '500_commit' | '400_fail' | 'withdrawn' = () => 'ok';
  nextPatchMode: (messageId: string) => 'ok' | '500_fail' | 'withdrawn' | 'expired' = () => 'ok';
  withdrawnTargets = new Set<string>();

  handlePost(endpoint: 'create' | 'reply', destination: string, data: Record<string, any>): Promise<any> {
    const uuid = String(data?.uuid ?? '');
    expect(uuid.length).toBeGreaterThan(0);
    expect(uuid.length).toBeLessThanOrEqual(FEISHU_UUID_MAX_LEN);
    expect(uuid).toMatch(FEISHU_UUID_PATTERN);

    const content = String(data?.content ?? '');
    const replyInThread = data?.reply_in_thread;
    const cardNonce = extractCardNonce(content);
    const mode = this.nextPostMode(uuid, cardNonce);

    if (mode === 'withdrawn' || this.withdrawnTargets.has(destination)) {
      this.wireAttempts.push({ endpoint, destination, replyInThread, uuid, content, cardNonce, outcome: 'withdrawn' });
      return Promise.reject(makeAxiosWithdrawn(230011));
    }
    if (mode === '400_fail') {
      this.wireAttempts.push({ endpoint, destination, replyInThread, uuid, content, cardNonce, outcome: 'http400' });
      return Promise.reject(makeAxios400Deterministic());
    }

    // Feishu server-side UUID dedupe: returns original message_id WITHOUT replacing body,
    // and ignores parent_id mismatches (spike Test 3c).
    const existing = this.byUuid.get(uuid);
    let stored: StoredFeishuMessage;
    let isDedup = false;
    if (existing) {
      stored = existing;
      isDedup = true;
    } else {
      const messageId = `om_feishu_${++this.seq}`;
      stored = { messageId, endpoint, destination, replyInThread, uuid, content, deleted: false };
      this.byUuid.set(uuid, stored);
      this.byId.set(messageId, stored);
    }

    if (mode === '500_commit') {
      this.wireAttempts.push({
        endpoint,
        destination,
        replyInThread,
        uuid,
        content,
        cardNonce,
        outcome: 'http500_after_commit',
        messageId: stored.messageId,
      });
      return Promise.reject(makeAxios500Code2200());
    }

    this.wireAttempts.push({
      endpoint,
      destination,
      replyInThread,
      uuid,
      content,
      cardNonce,
      outcome: isDedup ? 'dedup_ok' : 'ok',
      messageId: stored.messageId,
    });
    return Promise.resolve({ code: 0, data: { message_id: stored.messageId } });
  }

  handlePatch(messageId: string, content: string): Promise<any> {
    const mode = this.nextPatchMode(messageId);
    if (mode === 'withdrawn') return Promise.reject(makeAxiosWithdrawn(230011));
    if (mode === 'expired') return Promise.reject(makeAxiosWithdrawn(230031));
    if (mode === '500_fail') return Promise.reject(makeAxios500Code2200());
    const stored = this.byId.get(messageId);
    if (stored?.deleted) return Promise.reject(makeAxiosWithdrawn(230011));
    if (stored) stored.content = content;
    this.patches.push({ messageId, content });
    return Promise.resolve({ code: 0 });
  }

  handleDelete(messageId: string): Promise<any> {
    const stored = this.byId.get(messageId);
    if (stored) stored.deleted = true;
    this.deletes.push(messageId);
    return Promise.resolve({ code: 0 });
  }

  liveMessages(): StoredFeishuMessage[] {
    return [...this.byId.values()].filter(m => !m.deleted);
  }
}

function createFakeWorker(): EventEmitter & { killed: boolean; kill: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> } {
  const worker = Object.assign(new EventEmitter(), {
    killed: false,
    kill: vi.fn(),
    send: vi.fn(),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  return worker;
}

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('streaming status card idempotent UUID (real worker-pool + daemon sessionReply + lark client)', () => {
  let home: string;
  let dataDir: string;
  let sim: FeishuDedupeSimulator;
  let closeSessionSpy: ReturnType<typeof vi.fn>;
  let activeSessionsCreated: DaemonSession[];

  function makeDs(opts: {
    scope?: 'thread' | 'chat';
    rootMessageId?: string;
    chatId?: string;
    title?: string;
  } = {}): DaemonSession {
    const scope = opts.scope ?? 'thread';
    const chatId = opts.chatId ?? CHAT;
    const rootMessageId = opts.rootMessageId ?? ROOT;
    const stored = sessionStore.createSession(chatId, rootMessageId, opts.title ?? 'test-session', 'group', scope);
    const ds = {
      larkAppId: APP,
      chatId,
      scope,
      chatType: 'group',
      workingDir: dataDir,
      workerReady: true,
      workerGeneration: 1,
      displayMode: 'hidden',
      streamCardTurnGeneration: 1,
      session: { ...stored, larkAppId: APP, workingDir: dataDir, cliId: 'claude-code', workerGeneration: 1 },
    } as unknown as DaemonSession;
    sessionStore.updateSession(ds.session);
    activeSessions.set(activeSessionKey(ds), ds);
    activeSessionsCreated.push(ds);
    return ds;
  }

  type PersonalSourceCase = 'native-p2p' | 'native-group' | 'legacy-native-group-session' | 'bridge-p2p' | 'bridge-group'
    | 'bot-ws-p2p' | 'bot-present-group';

  function personalPolicy(kind: PersonalSourceCase, turnId: string): SubstituteOwnerTurnPolicy {
    const chatType = kind === 'native-p2p' || kind === 'bridge-p2p' || kind === 'bot-ws-p2p'
      ? 'p2p' as const : 'group' as const;
    const source = kind === 'bot-present-group' || kind === 'bot-ws-p2p' || kind === 'legacy-native-group-session' ? undefined : {
      chatType,
      chatMode: chatType === 'p2p' ? 'direct' as const : 'group' as const,
      messageId: turnId,
      chatId: CHAT,
      senderOpenId: 'ou_example_sender',
      ...(kind === 'native-p2p' ? { nativeP2p: true as const } : {}),
      ...(kind === 'native-group' ? { nativeGroup: true as const } : {}),
      ...(kind === 'bridge-p2p' ? { prefixedRequest: true as const } : {}),
    };
    return {
      personal: true,
      transport: 'platform',
      personalOwner: { openId: OWNER },
      ...(kind === 'legacy-native-group-session' ? {} : {
        ownerDmCard: {
          chatType,
          ...(chatType === 'group' ? { chatName: 'Example Project Group' } : {}),
          senderName: 'Example Sender',
          questionSummary: 'Summarize the current task',
        },
      }),
      ...(source ? { personalBridge: { providerChatId: CHAT, openChatId: CHAT, source } } : {}),
    };
  }

  function armPersonalTurn(ds: DaemonSession, kind: PersonalSourceCase, turnId: string): void {
    const chatType = kind === 'native-p2p' || kind === 'bridge-p2p' || kind === 'bot-ws-p2p' ? 'p2p' : 'group';
    ds.chatType = chatType;
    ds.session.chatType = chatType;
    if (kind === 'legacy-native-group-session') ds.session.nativeGroupSubstitute = true;
    ds.currentTurnId = turnId;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = turnId;
    beginReplyTargetTurn(ds, undefined, turnId, undefined, {
      substitute: true,
      substituteReplyAsOwner: true,
      substituteOwnerPolicy: personalPolicy(kind, turnId),
      sourceMessageId: turnId,
    });
  }

  function enablePersonalCards(overrides: { disableControlCard?: boolean; ownerDmStreamingCard?: boolean } = {}): void {
    writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: APP,
      transport: 'platform',
      targets: [{ openId: OWNER }],
      ...overrides,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    __testOnly_resetLarkGate();
    vi.stubEnv('BOTMUX_LARK_QPS', '100000');
    // Disable internal api-gate sleep retries here (api-gate retries with caller uuid are tested
    // separately with fake timers in test/lark-outbound-hook.test.ts) so outer retries across
    // postTurnStartingCard / ready / screen_update run deterministically and fast.
    vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '0');
    vi.stubEnv('BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD', '50');
    home = mkdtempSync(join(tmpdir(), 'botmux-stream-uuid-int-'));
    dataDir = join(home, 'data');
    mkdirSync(dataDir, { mode: 0o700 });
    config.session.dataDir = dataDir;
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(home, 'config.json'));
    sim = new FeishuDedupeSimulator();
    activeSessionsCreated = [];
    activeSessions.clear();
    setActiveSessionsRegistry(activeSessions);
    registerBot({
      larkAppId: APP,
      larkAppSecret: 'test-secret',
      cliId: 'claude-code',
      topicUnavailablePolicy: 'legacy',
      replyCardMode: 'legacy',
    });
    sessionStore.init(APP);
    closeSessionSpy = vi.fn(async (target: DaemonSession) => {
      target.session.status = 'closed';
      return true;
    });
    initWorkerPool({
      sessionReply,
      getSessionWorkingDir: () => dataDir,
      getActiveCount: () => activeSessions.size,
      closeSession: closeSessionSpy,
    });

    mocks.request.mockReset().mockImplementation(async ({ method, url }: any) => {
      if (method === 'GET' && String(url).includes('/im/v1/chats/')) {
        return { code: 0, data: { chat_mode: 'group' } };
      }
      if (method === 'GET' && String(url).includes('/im/v1/messages/')) {
        const id = String(url).split('/').at(-1)!;
        const stored = sim.byId.get(id);
        return {
          code: 0,
          data: {
            items: [{
              message_id: id,
              chat_id: CHAT,
              deleted: sim.withdrawnTargets.has(id) || stored?.deleted === true,
              ...(stored ? { msg_type: 'interactive', body: { content: stored.content } } : {}),
            }],
          },
        };
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    });
    mocks.create.mockReset().mockImplementation((req: any) =>
      sim.handlePost('create', req.data.receive_id, req.data),
    );
    mocks.reply.mockReset().mockImplementation((req: any) =>
      sim.handlePost('reply', req.path.message_id, req.data),
    );
    mocks.patch.mockReset().mockImplementation((req: any) =>
      sim.handlePatch(req.path.message_id, req.data.content),
    );
    mocks.delete.mockReset().mockImplementation((req: any) =>
      sim.handleDelete(req.path.message_id),
    );
    mocks.upload.mockReset().mockResolvedValue({ file_key: 'file_dummy' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    for (const ds of activeSessionsCreated) {
      clearTimeout(ds.groupJoinStatusCard?.retryTimer);
      ds.session.status = 'closed';
    }
    activeSessions.clear();
    setActiveSessionsRegistry(originalRegistry);
    sessionStore.init(APP, { owner: false });
    config.session.dataDir = oldDataDir;
    rmSync(home, { recursive: true, force: true });
    resetTerminalProxy();
    clearPlatformBinding();
    vi.unstubAllEnvs();
    __testOnly_resetLarkGate();
  });

  it.each([
    ['native-p2p', '私聊 · Example Sender'],
    ['native-group', '群聊 · Example Project Group（Example Sender）'],
    ['bridge-p2p', '私聊 · Example Sender'],
    ['bridge-group', '群聊 · Example Project Group（Example Sender）'],
    ['bot-ws-p2p', '私聊 · Example Sender'],
  ] as const)('posts and patches only the owner DM card for %s', async (kind, sourceLabel) => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = `om_personal_${kind}`;
    armPersonalTurn(ds, kind, turnId);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const attempt = sim.wireAttempts.at(-1)!;
    expect(attempt.endpoint).toBe('create');
    expect(attempt.destination).toBe(OWNER);
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(attempt.content).toContain(sourceLabel);
    expect(attempt.content).toContain('提问：Summarize the current task');
    expect(attempt.content).toContain('personal_substitute_owner_dm');

    const cardId = ds.streamCardId!;
    ds.lastScreenStatus = 'idle';
    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();
    const terminalPatch = sim.patches.at(-1)!;
    expect(terminalPatch.messageId).toBe(cardId);
    expect(terminalPatch.content).toContain('已以本人身份回复');
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('uses the native-group session marker only for a legacy turn without frozen source context', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_personal_legacy_native_group';
    armPersonalTurn(ds, 'legacy-native-group-session', turnId);

    expect(ds.session.replyTargets![turnId]!.substituteOwnerPolicy!.ownerDmCard).toBeUndefined();
    expect(personalSubstituteOwnerDmRequired(ds, turnId)).toBe(true);
    expect(personalSubstituteOwnerDmTarget(ds, turnId)?.openId).toBe(OWNER);
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    expect(sim.wireAttempts).toHaveLength(1);
    expect(sim.wireAttempts[0]).toMatchObject({ endpoint: 'create', destination: OWNER });
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('posts one ordinary source-group card for a Bot-present personal turn without owner-DM side effects', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_personal_bot_present_group';
    armPersonalTurn(ds, 'bot-present-group', turnId);
    // A previous native-group session must not override this turn's frozen
    // Bot-WS source evidence after the target Bot joins the group.
    ds.session.nativeGroupSubstitute = true;

    expect(personalSubstituteOwnerDmRequired(ds, turnId)).toBe(false);
    expect(personalSubstituteOwnerDmTarget(ds, turnId)).toBeUndefined();
    expect(streamingCardDisabled(ds, turnId)).toBe(false);
    expect(streamingCardDisabledFor(ds, turnId)).toBe(false);
    expect(screenshotSourceSuppressed(ds, turnId)).toBe(false);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    expect(sim.wireAttempts).toHaveLength(1);
    expect(sim.wireAttempts[0]).toMatchObject({ endpoint: 'create', destination: CHAT });
    expect(sim.wireAttempts[0]!.content).not.toContain('personal_substitute_owner_dm');
    expect(ds.session.ownerDmStreamCard).toBeUndefined();
    expect(ds.session.replyTargets![turnId]!.ownerDmCardPublication).toBeUndefined();
    const cardId = ds.streamCardId!;

    scheduleCardPatch(ds, buildStreamingCardJson(ds, 'idle'), turnId);
    await flush();
    expect(sim.patches).toHaveLength(1);
    expect(sim.patches[0]).toMatchObject({ messageId: cardId });

    await expect(deliverSubstituteControlCard(ds)).resolves.toEqual({ sent: 0, total: 0 });
    const patchesBeforeOwnerOutcome = sim.patches.length;
    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();
    expect(sim.wireAttempts).toHaveLength(1);
    expect(sim.patches).toHaveLength(1);
    expect(ds.personalOwnerDmDelivery).toBeUndefined();
    expect(ds.session.replyTargets![turnId]!.ownerDmCardSettlement).toBeUndefined();
    expect(sim.patches.slice(patchesBeforeOwnerOutcome).filter(patch => patch.messageId === cardId)).toHaveLength(0);
  });

  it('settles an old owner-DM card after a newer Bot-WS group publication without repainting the group card', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const oldTurn = 'om_old_owner_before_bot_ws_group';
    armPersonalTurn(ds, 'native-group', oldTurn);
    ds.session.replyTargets![oldTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = 'OLD PRIVATE OWNER QUESTION';
    beginNewTurn(ds, 'OLD OWNER TITLE', oldTurn);
    await flush();
    const oldCard = ds.streamCardId!;
    expect(sim.byId.get(oldCard)?.destination).toBe(OWNER);
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardPublication).toMatchObject({
      messageId: oldCard, ownerOpenId: OWNER,
    });

    const newTurn = 'om_new_bot_ws_group_after_owner_card';
    armPersonalTurn(ds, 'bot-present-group', newTurn);
    ds.session.nativeGroupSubstitute = true;
    ds.session.replyTargets![newTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = 'NEW PRIVATE CONTEXT MUST NOT LEAK';
    mocks.delete.mockImplementation(async () => { throw new Error('delete unavailable'); });
    beginNewTurn(ds, 'NEW GROUP TITLE', newTurn);
    await flush();
    const newCard = ds.streamCardId!;
    expect(newCard).not.toBe(oldCard);
    expect(sim.byId.get(newCard)?.destination).toBe(CHAT);
    expect(ds.session.ownerDmStreamCard).toBeUndefined();
    expect(ds.session.replyTargets![newTurn]!.ownerDmCardPublication).toBeUndefined();
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardPublication).toMatchObject({ messageId: oldCard });

    const patchesBeforeOldSettlement = sim.patches.length;
    const newCardContentBeforeOldSettlement = sim.byId.get(newCard)!.content;
    markPersonalSubstituteOwnerDmDelivery(ds, oldTurn, 'delivered');
    await flush();
    const oldTurnPatches = sim.patches.slice(patchesBeforeOldSettlement)
      .filter(patch => patch.messageId === oldCard);
    expect(oldTurnPatches).toHaveLength(1);
    const oldTerminal = oldTurnPatches[0]!;
    expect(oldTerminal.content).toContain('OLD PRIVATE OWNER QUESTION');
    expect(oldTerminal.content).not.toContain('NEW PRIVATE CONTEXT MUST NOT LEAK');
    expect(oldTerminal.content).not.toContain('NEW GROUP TITLE');
    expect(sim.byId.get(newCard)?.content).toBe(newCardContentBeforeOldSettlement);
    expect(sim.byId.get(newCard)?.content).not.toContain('OLD PRIVATE OWNER QUESTION');
    expect(sim.byId.get(newCard)?.content).not.toContain('NEW PRIVATE CONTEXT MUST NOT LEAK');
    expect(ds.personalOwnerDmDelivery).toBeUndefined();
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardSettlement).toBeUndefined();
    expect(sim.wireAttempts.filter(attempt => attempt.destination === OWNER)).toHaveLength(1);
  });

  it.each([
    { proof: 'publication', deleteFails: true, persistFails: false, earlyPersistFails: false },
    { proof: 'settlement', deleteFails: true, persistFails: false, earlyPersistFails: false },
    { proof: 'current-only', deleteFails: true, persistFails: false, earlyPersistFails: false },
    { proof: 'orphaned-current', deleteFails: true, persistFails: false, earlyPersistFails: false },
    { proof: 'orphaned-current', deleteFails: false, persistFails: false, earlyPersistFails: false },
    { proof: 'orphaned-current', deleteFails: false, persistFails: true, earlyPersistFails: false },
    { proof: 'orphaned-current', deleteFails: false, persistFails: false, earlyPersistFails: true },
  ] as const)(
    'skips ordinary repaint for a retained owner-DM $proof after an owner change (deleteFails=$deleteFails, persistFails=$persistFails, earlyPersistFails=$earlyPersistFails)',
    async ({ proof, deleteFails, persistFails, earlyPersistFails }) => {
      let restoreUpdateSession: (() => void) | undefined;
      if (earlyPersistFails) {
        const spy = vi.spyOn(sessionStore, 'updateSession');
        restoreUpdateSession = () => spy.mockRestore();
      }
      enablePersonalCards();
      const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
      const oldTurn = `om_old_owner_with_${proof}_${deleteFails}`;
      armPersonalTurn(ds, 'native-group', oldTurn);
      beginNewTurn(ds, 'OLD OWNER TITLE', oldTurn);
      await flush();
      const oldCard = ds.streamCardId!;
      expect(sim.byId.get(oldCard)?.destination).toBe(OWNER);
      const oldEntry = ds.session.replyTargets![oldTurn]!;
      if (proof === 'settlement') {
        oldEntry.ownerDmCardPublication = undefined;
        oldEntry.ownerDmCardSettlement = { status: 'delivered', cardId: oldCard, ownerOpenId: OWNER };
      } else if (proof === 'current-only') {
        oldEntry.ownerDmCardPublication = undefined;
      } else if (proof === 'orphaned-current') {
        delete ds.session.replyTargets![oldTurn];
      }
      const oldContent = sim.byId.get(oldCard)!.content;
      const oldPatchCount = sim.patches.filter(patch => patch.messageId === oldCard).length;

      const replacementOwner = 'ou_replacement_owner';
      writePersonalSubstituteConfig({
        enabled: true,
        targetBotAppId: APP,
        transport: 'platform',
        targets: [{ openId: replacementOwner }],
      });
      const newTurn = `om_new_group_with_old_${proof}_${deleteFails}`;
      armPersonalTurn(ds, 'bot-present-group', newTurn);
      ds.session.replyTargets![newTurn]!.substituteOwnerPolicy!.personalOwner = { openId: replacementOwner };
      ds.session.nativeGroupSubstitute = true;
      if (deleteFails) mocks.delete.mockImplementation(async () => { throw new Error('delete unavailable'); });
      else if (persistFails) mocks.delete.mockImplementation((req: any) => {
        sessionStore.__testOnly_setBeforeRowPersist(sessionId => {
          if (sessionId === ds.session.sessionId) throw new Error('injected orphan proof persist failure');
        });
        return sim.handleDelete(req.path.message_id);
      });
      else if (earlyPersistFails) mocks.delete.mockImplementation((req: any) => {
        vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
          throw new Error('injected pre-persist update failure');
        });
        return sim.handleDelete(req.path.message_id);
      });
      beginNewTurn(ds, 'NEW GROUP TITLE — PRIVATE TO CURRENT TURN', newTurn);
      await flush();
      restoreUpdateSession?.();

      const newCard = ds.streamCardId!;
      expect(newCard).not.toBe(oldCard);
      expect(sim.byId.get(newCard)?.destination).toBe(CHAT);
      expect(sim.byId.get(oldCard)?.destination).toBe(OWNER);
      expect(sim.byId.get(oldCard)?.content).toBe(oldContent);
      expect(sim.patches.filter(patch => patch.messageId === oldCard)).toHaveLength(oldPatchCount);
      const persisted = sessionStore.getSessionFresh(ds.session.sessionId)!;
      if (proof === 'current-only') {
        expect(persisted.replyTargets?.[oldTurn]?.ownerDmCardPublication).toMatchObject({
          messageId: oldCard, ownerOpenId: OWNER,
        });
      }
      if (proof === 'orphaned-current') {
        if (deleteFails) {
          expect(persisted.ownerDmStreamCard).toMatchObject({
            messageId: oldCard, turnId: oldTurn, ownerOpenId: OWNER,
          });
        } else {
          expect(sim.byId.get(oldCard)?.deleted).toBe(true);
          if (persistFails || earlyPersistFails) {
            expect(ds.session.ownerDmStreamCard).toMatchObject({ messageId: oldCard, turnId: oldTurn });
            expect(persisted.ownerDmStreamCard).toMatchObject({ messageId: oldCard, turnId: oldTurn });
          } else {
            expect(persisted.ownerDmStreamCard).toBeUndefined();
          }
        }
      }
    },
  );

  it('keeps an exact restored Bot-WS owner-DM publication private until withdrawal', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_pre_upgrade_bot_ws_owner_card';
    armPersonalTurn(ds, 'bot-present-group', turnId);
    const cardId = 'om_pre_upgrade_existing_owner_card';
    const nonce = 'nonce_pre_upgrade_existing_owner_card';
    ds.streamCardPending = false;
    ds.streamCardPendingTurnId = undefined;
    ds.streamCardId = cardId;
    ds.streamCardNonce = nonce;
    ds.session.streamCardId = cardId;
    ds.session.streamCardNonce = nonce;
    ds.session.ownerDmStreamCard = { messageId: cardId, turnId, ownerOpenId: OWNER, nonce };
    ds.session.replyTargets![turnId]!.ownerDmCardPublication = {
      messageId: cardId, ownerOpenId: OWNER, nonce,
    };
    sessionStore.updateSession(ds.session);

    const restored = {
      ...ds,
      session: sessionStore.getSessionFresh(ds.session.sessionId)!,
    } as DaemonSession;
    expect(restored.session.ownerDmStreamCard).toMatchObject({ messageId: cardId, turnId, ownerOpenId: OWNER });
    expect(personalSubstituteOwnerDmRequired(restored, turnId)).toBe(true);
    expect(personalSubstituteOwnerDmTarget(restored, turnId)?.openId).toBe(OWNER);
    expect(buildStreamingCardJson(restored, 'working')).toContain('personal_substitute_owner_dm');
    expect(authorizePersonalSubstituteOwnerDmCardAction(restored, {
      operatorOpenId: OWNER,
      cardMessageId: cardId,
      sessionId: restored.session.sessionId,
      cardNonce: nonce,
    })).toBe(true);

    // The per-turn proof outlives replacement of the current live-card proof,
    // so a late outcome still closes the original owner-DM card.
    restored.session.ownerDmStreamCard = undefined;
    expect(personalSubstituteOwnerDmRequired(restored, turnId)).toBe(true);
    expect(personalSubstituteOwnerDmTarget(restored, turnId)?.openId).toBe(OWNER);

    // The current proof alone also preserves an in-flight card across upgrade.
    restored.session.ownerDmStreamCard = { messageId: cardId, turnId, ownerOpenId: OWNER, nonce };
    restored.session.replyTargets![turnId]!.ownerDmCardPublication = undefined;
    expect(personalSubstituteOwnerDmRequired(restored, turnId)).toBe(true);
    expect(personalSubstituteOwnerDmTarget(restored, turnId)?.openId).toBe(OWNER);

    // A matching withdrawal releases the route back to an ordinary new Bot-WS
    // group turn; a stale current proof must not override that durable fact.
    restored.session.replyTargets![turnId]!.ownerDmCardPublication = {
      messageId: cardId, ownerOpenId: OWNER, nonce, withdrawn: true,
    };
    expect(personalSubstituteOwnerDmRequired(restored, turnId)).toBe(false);
    expect(personalSubstituteOwnerDmTarget(restored, turnId)).toBeUndefined();
    expect(streamingCardDisabled(restored, turnId)).toBe(false);
  });

  it('keeps token-free owner terminal SSO isolated across upgrade and a newer group turn', async () => {
    enablePersonalCards();
    setTerminalProxyPort(9123);
    writePlatformBinding({
      platformUrl: 'https://platform.example',
      machineId: 'machine-1',
      machineToken: 'test-token',
    });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_pre_upgrade_bot_ws_with_terminal';
    armPersonalTurn(ds, 'bot-present-group', turnId);
    ds.session.replyTargets![turnId]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';
    const cardId = 'om_pre_upgrade_owner_card_with_terminal';
    const nonce = 'nonce_pre_upgrade_owner_card_with_terminal';
    ds.streamCardPending = false;
    ds.streamCardPendingTurnId = undefined;
    ds.streamCardId = cardId;
    ds.streamCardNonce = nonce;
    ds.session.streamCardId = cardId;
    ds.session.streamCardNonce = nonce;
    ds.session.ownerDmStreamCard = { messageId: cardId, turnId, ownerOpenId: OWNER, nonce };
    ds.session.replyTargets![turnId]!.ownerDmCardPublication = {
      messageId: cardId, ownerOpenId: OWNER, nonce,
    };
    ds.worker = { killed: false } as DaemonSession['worker'];
    ds.workerPort = 9124;
    ds.session.webPort = 9124;
    sessionStore.updateSession(ds.session);
    const restored = {
      ...ds,
      session: sessionStore.getSessionFresh(ds.session.sessionId)!,
    } as DaemonSession;

    const directTerminal = (content: string): { href: string; next: string } => {
      const urls: string[] = [];
      const walk = (node: any): void => {
        if (!node || typeof node !== 'object') return;
        if (typeof node.multi_url?.url === 'string') urls.push(node.multi_url.url);
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) value.forEach(walk);
          else if (value && typeof value === 'object') walk(value);
        }
      };
      walk(JSON.parse(content));
      expect(urls).toHaveLength(1);
      const href = urls[0]!;
      return { href, next: new URL(href).searchParams.get('next')! };
    };
    const expectedNext = `/s/${restored.session.sessionId}?twinTurn=${turnId}`;
    const live = directTerminal(buildStreamingCardJson(restored, 'working'));
    expect(live.next).toBe(expectedNext);
    expect(live.href).not.toContain('viewToken');
    expect(live.href).not.toContain('token=');

    restored.worker = undefined;
    restored.workerPort = undefined;
    const detached = directTerminal(buildStreamingCardJson(restored, 'idle', undefined, {
      turnId, existingOwnerDmCard: true,
    }));
    expect(detached.next).toBe(expectedNext);
    expect(detached.href).not.toContain('viewToken');

    const newTurn = 'om_new_bot_ws_group_after_terminal_restore';
    armPersonalTurn(restored, 'bot-present-group', newTurn);
    restored.worker = { killed: false } as DaemonSession['worker'];
    restored.workerPort = 9124;
    const groupCard = buildStreamingCardJson(restored, 'working', newTurn);
    expect(groupCard).not.toContain('personal_substitute_owner_dm');
    expect(groupCard).not.toContain('twinTurn');
  });

  it.each([
    { name: 'owner-DM toggle off', bot: {}, owner: { ownerDmStreamingCard: false }, posted: true },
    { name: 'ordinary privateCard policy', bot: { privateCard: true }, owner: {}, posted: true },
    { name: 'source-group streaming disabled', bot: { disableStreamingCard: true }, owner: {}, posted: false },
  ] as const)('keeps ordinary group card policy for a Bot-present personal turn: $name', async ({ bot, owner, posted }) => {
    registerBot({
      larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      topicUnavailablePolicy: 'legacy', replyCardMode: 'legacy', ...bot,
    });
    enablePersonalCards(owner);
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = `om_personal_group_policy_${posted}`;
    armPersonalTurn(ds, 'bot-present-group', turnId);

    expect(streamingCardDisabled(ds, turnId)).toBe(!posted);
    expect(streamingCardDisabledFor(ds, turnId)).toBe(!posted);
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(posted);
    expect(sim.wireAttempts).toHaveLength(posted ? 1 : 0);
    expect(sim.wireAttempts.every(attempt => attempt.destination === CHAT)).toBe(true);
  });

  it('keeps an ordinary non-personal chat-scope substitute turn card-free', () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_ordinary_substitute';
    ds.currentTurnId = turnId;
    beginReplyTargetTurn(ds, undefined, turnId, undefined, {
      substitute: true,
      substituteOwnerPolicy: { personal: false },
    });

    expect(personalSubstituteOwnerDmRequired(ds, turnId)).toBe(false);
    expect(streamingCardDisabled(ds, turnId)).toBe(true);
    expect(streamingCardDisabledFor(ds, turnId)).toBe(true);
    expect(screenshotSourceSuppressed(ds, turnId)).toBe(true);
  });

  it('keeps the token-free SSO terminal URL on the owner card across post and patch renders', async () => {
    enablePersonalCards();
    setTerminalProxyPort(9123);
    writePlatformBinding({
      platformUrl: 'https://platform.example',
      machineId: 'machine-1',
      machineToken: 'test-token',
    });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_personal_sso';
    armPersonalTurn(ds, 'native-p2p', turnId);
    ds.session.replyTargets![turnId]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';
    // Live direct entry requires an actual worker and port, not merely SSO.
    ds.worker = { killed: false } as DaemonSession['worker'];
    ds.workerPort = 9124;
    ds.session.webPort = 9124;

    const terminalState = (content: string) => {
      const buttons: any[] = [];
      const walk = (node: any): void => {
        if (!node || typeof node !== 'object') return;
        if (node.tag === 'button') buttons.push(node);
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) value.forEach(walk);
          else if (value && typeof value === 'object') walk(value);
        }
      };
      walk(JSON.parse(content));
      const direct = buttons.filter(button => button.multi_url);
      expect(direct).toHaveLength(1);
      expect(direct[0].value).toBeUndefined();
      const href: string = direct[0].multi_url.url;
      const next = new URL(href).searchParams.get('next')!;
      return { href, next, firstButton: buttons[0] };
    };

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const created = terminalState(sim.wireAttempts.at(-1)!.content);
    expect(created.next).toBe(`/s/${ds.session.sessionId}?twinTurn=${turnId}`);
    expect(created.href).not.toContain('viewToken');
    expect(created.href).not.toContain('token=');
    expect(created.firstButton.multi_url?.url).toBe(created.href);

    // A later delivery-settlement PATCH re-renders the same detached card via
    // the frozen policy path. The live worker is gone, but the persisted webPort
    // is a session-level recovery witness and keeps the token-free SSO entry.
    const cardId = ds.streamCardId!;
    ds.worker = undefined;
    ds.workerPort = undefined;
    ds.session.webPort = 9124;
    ds.lastScreenStatus = 'idle';
    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();
    const patch = sim.patches.filter(entry => entry.messageId === cardId).at(-1)!;
    const patched = terminalState(patch.content);
    expect(patched.next).toBe(`/s/${ds.session.sessionId}?twinTurn=${turnId}`);
    expect(patched.href).not.toContain('viewToken');
    expect(patched.firstButton.multi_url?.url).toBe(patched.href);
  });

  it('keeps the opening ready card actionable and SSO-linked through streaming, settlement, resend, and replacement', async () => {
    enablePersonalCards();
    setTerminalProxyPort(9123);
    writePlatformBinding({
      platformUrl: 'https://platform.example',
      machineId: 'machine-1',
      machineToken: 'test-token',
    });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    const firstTurn = 'om_opening_owner_ready_turn';
    armPersonalTurn(ds, 'native-p2p', firstTurn);
    ds.session.replyTargets![firstTurn]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';
    // A new session's opening turn has a frozen reply target, but no daemon
    // currentTurnId and no pending successor card when worker ready arrives.
    ds.currentTurnId = undefined;
    ds.streamCardPending = false;
    ds.streamCardPendingTurnId = undefined;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    worker.emit('message', {
      type: 'ready', port: 9120, token: 'write-secret', viewToken: 'read-secret', turnId: firstTurn,
    });
    await vi.waitFor(() => expect(ds.session.ownerDmStreamCard?.turnId).toBe(firstTurn));

    const firstCard = ds.streamCardId!;
    const firstNonce = ds.streamCardNonce!;
    const created = sim.wireAttempts.at(-1)!;
    expect(created).toMatchObject({ endpoint: 'create', destination: OWNER, messageId: firstCard });
    expect(created.content).toContain('Example Sender');
    expect(created.content).toContain('Summarize the current task');
    expect(created.content).toContain('personal_substitute_owner_dm');
    expectDirectOwnerTerminal(created.content, ds.session.sessionId, firstTurn);
    expect(ds.currentTurnId).toBeUndefined();
    expect(ds.streamCardPending).toBe(false);
    expect(ds.streamCardDisplayTarget).toMatchObject({
      messageId: firstCard, mode: 'follow-live', turnId: firstTurn,
    });
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: firstCard, sessionId: ds.session.sessionId, cardNonce: firstNonce,
    })).toBe(true);
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: 'ou_not_the_owner', cardMessageId: firstCard, sessionId: ds.session.sessionId, cardNonce: firstNonce,
    })).toBe(false);
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: firstCard, sessionId: ds.session.sessionId, cardNonce: 'tampered-nonce',
    })).toBe(false);

    worker.emit('message', {
      type: 'screen_update', content: 'opening progress', status: 'working', turnId: firstTurn, dispatchAttempt: 1,
    });
    await vi.waitFor(() => expect(sim.patches.some(patch => patch.messageId === firstCard)).toBe(true));
    expectDirectOwnerTerminal(sim.byId.get(firstCard)!.content, ds.session.sessionId, firstTurn);

    // Exercise the actual no-explicit-turn usage repaint, not only the renderer.
    const beforeUsageFlush = sim.patches.length;
    refreshStreamingCardUsage(ds, { stateChange: true });
    await vi.waitFor(() => expect(sim.patches.length).toBeGreaterThan(beforeUsageFlush));
    expectDirectOwnerTerminal(sim.byId.get(firstCard)!.content, ds.session.sessionId, firstTurn);

    ds.lastScreenStatus = 'idle';
    markPersonalSubstituteOwnerDmDelivery(ds, firstTurn, 'delivered');
    // The durable pending settlement is cleared only by the confirmed exact-card
    // PATCH. This pins delivery without coupling the test to localized card copy.
    await vi.waitFor(() => expect(ds.session.replyTargets![firstTurn]!.ownerDmCardSettlement).toBeUndefined());
    expect(ds.personalOwnerDmDelivery).toMatchObject({
      turnId: firstTurn, status: 'delivered', cardId: firstCard, cardNonce: firstNonce,
    });
    expect(sim.patches.at(-1)).toMatchObject({ messageId: firstCard });
    expectDirectOwnerTerminal(sim.byId.get(firstCard)!.content, ds.session.sessionId, firstTurn);
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: firstCard, sessionId: ds.session.sessionId, cardNonce: firstNonce,
    })).toBe(true);

    // A manual resend of the still-opening session is also a follow-live card
    // for the known turn; it must not lose either the direct URL or ownership.
    await expect(postFreshStreamingCard(ds, sessionReply)).resolves.toBe(true);
    const resentCard = ds.streamCardId!;
    const resentNonce = ds.streamCardNonce!;
    expect(resentCard).not.toBe(firstCard);
    expect(sim.wireAttempts.at(-1)).toMatchObject({ endpoint: 'create', destination: OWNER, messageId: resentCard });
    expectDirectOwnerTerminal(sim.byId.get(resentCard)!.content, ds.session.sessionId, firstTurn);
    expect(ds.streamCardDisplayTarget).toMatchObject({
      messageId: resentCard, mode: 'follow-live', turnId: firstTurn,
    });
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: resentCard, sessionId: ds.session.sessionId, cardNonce: resentNonce,
    })).toBe(true);
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: firstCard, sessionId: ds.session.sessionId, cardNonce: firstNonce,
    })).toBe(false);

    const secondTurn = 'om_second_owner_turn_replaces_opening';
    armPersonalTurn(ds, 'native-p2p', secondTurn);
    ds.session.replyTargets![secondTurn]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';
    await expect(postTurnStartingCard(ds, sessionReply, secondTurn)).resolves.toBe(true);
    expect(ds.streamCardId).not.toBe(resentCard);
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: ds.streamCardId,
      sessionId: ds.session.sessionId, cardNonce: ds.streamCardNonce,
    })).toBe(true);
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: resentCard, sessionId: ds.session.sessionId, cardNonce: resentNonce,
    })).toBe(false);
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: 'ou_not_the_owner', cardMessageId: ds.streamCardId,
      sessionId: ds.session.sessionId, cardNonce: ds.streamCardNonce,
    })).toBe(false);
    ds.session.status = 'closed';
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: ds.streamCardId,
      sessionId: ds.session.sessionId, cardNonce: ds.streamCardNonce,
    })).toBe(false);
  });

  it('posts an opening owner-DM card from screen_update with a follow-live exact turn', async () => {
    enablePersonalCards();
    setTerminalProxyPort(9123);
    writePlatformBinding({
      platformUrl: 'https://platform.example',
      machineId: 'machine-1',
      machineToken: 'test-token',
    });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerReady = true;
    ds.workerPort = 9120;
    ds.workerViewToken = 'read-secret';
    ds.workerCardViewToken = 'read-secret';
    const turnId = 'om_opening_owner_screen_turn';
    armPersonalTurn(ds, 'native-p2p', turnId);
    ds.session.replyTargets![turnId]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';
    ds.currentTurnId = undefined;
    ds.streamCardPending = false;
    ds.streamCardPendingTurnId = undefined;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    worker.emit('message', {
      type: 'screen_update', content: 'first screen', status: 'working', turnId, dispatchAttempt: 1,
    });
    await vi.waitFor(() => expect(ds.session.ownerDmStreamCard?.turnId).toBe(turnId));

    const cardId = ds.streamCardId!;
    const openingContent = sim.byId.get(cardId)!.content;
    expect(openingContent).toContain('Example Sender');
    expect(openingContent).toContain('Summarize the current task');
    expect(openingContent).toContain('personal_substitute_owner_dm');
    expect(sim.wireAttempts.at(-1)).toMatchObject({ endpoint: 'create', destination: OWNER, messageId: cardId });
    expectDirectOwnerTerminal(openingContent, ds.session.sessionId, turnId);
    expect(ds.currentTurnId).toBeUndefined();
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: cardId, mode: 'follow-live', turnId });
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: cardId, sessionId: ds.session.sessionId, cardNonce: ds.streamCardNonce,
    })).toBe(true);
  });

  it('rebinds an exact restored opening owner-DM card without inventing currentTurnId', async () => {
    enablePersonalCards();
    setTerminalProxyPort(9123);
    writePlatformBinding({
      platformUrl: 'https://platform.example',
      machineId: 'machine-1',
      machineToken: 'test-token',
    });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    const turnId = 'om_restored_opening_owner_turn';
    armPersonalTurn(ds, 'native-p2p', turnId);
    ds.session.replyTargets![turnId]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';
    const cardId = 'om_restored_opening_owner_card';
    const nonce = 'restored-opening-owner-nonce';
    ds.currentTurnId = undefined;
    ds.streamCardPending = false;
    ds.streamCardPendingTurnId = undefined;
    ds.streamCardDisplayTarget = undefined;
    ds.streamCardId = cardId;
    ds.streamCardNonce = nonce;
    ds.session.streamCardId = cardId;
    ds.session.streamCardNonce = nonce;
    ds.session.ownerDmStreamCard = { messageId: cardId, turnId, ownerOpenId: OWNER, nonce };
    ds.session.replyTargets![turnId]!.ownerDmCardPublication = {
      messageId: cardId, ownerOpenId: OWNER, nonce,
    };
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    worker.emit('message', { type: 'ready', port: 9120, token: 'write-secret', viewToken: 'read-secret' });
    await vi.waitFor(() => expect(sim.patches.some(patch => patch.messageId === cardId)).toBe(true));

    expect(sim.wireAttempts).toHaveLength(0);
    const restored = sim.patches.filter(patch => patch.messageId === cardId).at(-1)!.content;
    expect(restored).toContain('Example Sender');
    expect(restored).toContain('Summarize the current task');
    expectDirectOwnerTerminal(restored, ds.session.sessionId, turnId);
    expect(ds.currentTurnId).toBeUndefined();
    expect(ds.streamCardDisplayTarget).toMatchObject({ messageId: cardId, mode: 'follow-live', turnId });
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: cardId, sessionId: ds.session.sessionId, cardNonce: nonce,
    })).toBe(true);
  });

  it.each(['missing', 'mismatched'] as const)('leaves a restored owner-DM card untouched with %s runtime nonce proof', async proof => {
    enablePersonalCards();
    setTerminalProxyPort(9123);
    writePlatformBinding({
      platformUrl: 'https://platform.example',
      machineId: 'machine-1',
      machineToken: 'test-token',
    });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    const turnId = `om_restored_owner_${proof}_nonce`;
    armPersonalTurn(ds, 'native-p2p', turnId);
    ds.session.replyTargets![turnId]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';
    const cardId = `om_restored_owner_${proof}_card`;
    const persistedNonce = `persisted-owner-${proof}-nonce`;
    ds.currentTurnId = undefined;
    ds.streamCardPending = false;
    ds.streamCardPendingTurnId = undefined;
    ds.streamCardDisplayTarget = undefined;
    ds.streamCardId = cardId;
    ds.streamCardNonce = proof === 'missing' ? undefined : 'conflicting-runtime-nonce';
    ds.session.streamCardId = cardId;
    ds.session.streamCardNonce = ds.streamCardNonce;
    ds.session.ownerDmStreamCard = {
      messageId: cardId, turnId, ownerOpenId: OWNER, nonce: persistedNonce,
    };
    ds.session.replyTargets![turnId]!.ownerDmCardPublication = {
      messageId: cardId, ownerOpenId: OWNER, nonce: persistedNonce,
    };
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    worker.emit('message', { type: 'ready', port: 9120, token: 'write-secret', viewToken: 'read-secret' });
    await flush();

    // Missing runtime state is repaired with a fresh nonce before ready reuse;
    // neither that nonce nor an explicitly conflicting one may borrow the turn.
    expect(ds.streamCardId).toBe(cardId);
    expect(ds.streamCardNonce).not.toBe(persistedNonce);
    expect(sim.wireAttempts).toHaveLength(0);
    expect(sim.patches).toHaveLength(0);
    const unsafeRender = buildStreamingCardJson(ds, 'idle');
    expect(unsafeRender).not.toContain('read-secret');
    expect(unsafeRender).not.toContain('write-secret');
    expect(unsafeRender).not.toContain('twinTurn');
    expect(unsafeRender).not.toContain('"multi_url"');
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: cardId,
      sessionId: ds.session.sessionId, cardNonce: ds.streamCardNonce,
    })).toBe(false);

    // Later frames, usage flushes, and a forced manual resend must not bypass
    // the same conflict fence and downgrade the private control surface.
    worker.emit('message', { type: 'screen_update', content: 'private output', status: 'idle', turnId });
    refreshStreamingCardUsage(ds, { stateChange: true });
    await expect(postFreshStreamingCard(ds, sessionReply)).resolves.toBe(false);
    const resumePost = vi.fn(async () => 'om_must_not_repost_conflict');
    await expect(reconcileResumedStreamingCard(ds, cardId, resumePost)).resolves.toEqual({ status: 'preserved' });
    expect(resumePost).not.toHaveBeenCalled();
    expect(sim.deletes).not.toContain(cardId);
    await flush();
    expect(sim.wireAttempts).toHaveLength(0);
    expect(sim.patches).toHaveLength(0);

    const successorTurn = `om_successor_after_${proof}_nonce_conflict`;
    armPersonalTurn(ds, 'native-p2p', successorTurn);
    ds.session.replyTargets![successorTurn]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';
    // The pending successor does not make an old-card PATCH safe, but its own
    // explicitly identified POST must remain able to replace the conflicted card.
    expect(scheduleCardPatch(ds, buildStreamingCardJson(ds, 'idle'))).toBe(false);
    await expect(postTurnStartingCard(ds, sessionReply, successorTurn)).resolves.toBe(true);
    expect(ds.streamCardId).not.toBe(cardId);
    expect(sim.wireAttempts.at(-1)).toMatchObject({ endpoint: 'create', destination: OWNER });
    expectDirectOwnerTerminal(sim.byId.get(ds.streamCardId!)!.content, ds.session.sessionId, successorTurn);
    expect(authorizePersonalSubstituteOwnerDmCardAction(ds, {
      operatorOpenId: OWNER, cardMessageId: ds.streamCardId,
      sessionId: ds.session.sessionId, cardNonce: ds.streamCardNonce,
    })).toBe(true);
  });

  it('withholds owner terminal controls until a live or recoverable route exists', async () => {
    enablePersonalCards();
    setTerminalProxyPort(9123);
    writePlatformBinding({
      platformUrl: 'https://platform.example',
      machineId: 'machine-1',
      machineToken: 'test-token',
    });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_personal_not_ready';
    armPersonalTurn(ds, 'native-p2p', turnId);
    ds.session.replyTargets![turnId]!.substituteOwnerPolicy!.personalOwner!.unionId = 'on_owner_union';

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const notReady = sim.wireAttempts.at(-1)!.content;
    expect(notReady).not.toContain('"multi_url"');
    expect(notReady).not.toContain('get_write_link');
    expect(notReady).not.toContain('viewToken');

    // No live worker is required for a detached card only when the session has
    // a persisted recovery port; an empty route still suppresses the entry.
    const frozenWithoutRoute = buildStreamingCardJson(ds, 'idle', undefined, {
      turnId, existingOwnerDmCard: true,
    });
    expect(frozenWithoutRoute).not.toContain('"multi_url"');
    ds.session.webPort = 9124;
    const frozenRecoverable = buildStreamingCardJson(ds, 'idle', undefined, {
      turnId, existingOwnerDmCard: true,
    });
    expect(frozenRecoverable).toContain('twinTurn');
    expect(frozenRecoverable).toContain('"multi_url"');
    expect(frozenRecoverable).not.toContain('viewToken');
  });

  it('keeps the owner-DM card settled idle when a late metadata flush rebuilds it', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const turnId = 'om_personal_fast_settle_flush';
    armPersonalTurn(ds, 'native-group', turnId);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const cardId = ds.streamCardId!;
    ds.lastScreenStatus = 'idle';

    // Fast turn: the owner-authored final reply is delivered and the detached
    // settlement PATCH confirms before token/metadata flushes arrive.
    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();
    expect(sim.patches.at(-1)!.messageId).toBe(cardId);
    expect(extractCardTemplate(sim.byId.get(cardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);

    // A late usage/metadata rebuild carries no explicit status override.
    const beforeLateFlush = sim.patches.length;
    expect(scheduleCardPatch(ds, buildStreamingCardJson(ds))).toBe(true);
    await flush();
    expect(sim.patches.length).toBeGreaterThan(beforeLateFlush);
    const latePatch = sim.patches.at(-1)!;
    expect(latePatch.messageId).toBe(cardId);
    expect(cachedStreamingCardStatus(ds)).toBe('idle');
    expect(extractCardTemplate(latePatch.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
  });

  it('advances the tracked live-card status after the current owner-DM settlement confirms', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const turnId = 'om_personal_settle_tracked_status';
    armPersonalTurn(ds, 'native-group', turnId);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    ds.lastScreenStatus = 'idle';
    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();

    // The delivery annotation drives the owner label; clear it so this assertion
    // isolates the card-status map advanced by the confirmed settlement PATCH.
    ds.personalOwnerDmDelivery = undefined;
    expect(cachedStreamingCardStatus(ds)).toBe('idle');
    expect(extractCardTemplate(buildStreamingCardJson(ds))).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
  });

  it('keeps a working owner-DM card settled idle when metadata flushes before terminal', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const turnId = 'om_personal_working_settle_flush';
    armPersonalTurn(ds, 'native-group', turnId);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const cardId = ds.streamCardId!;
    ds.lastScreenStatus = 'working';
    expect(scheduleCardPatch(ds, buildStreamingCardJson(ds, 'working'), turnId, { visibleStatus: 'working' })).toBe(true);
    await flush();
    expect(cachedStreamingCardStatus(ds)).toBe('working');

    // Before the terminal PATCH is confirmed, the authoritative delivery record
    // must already keep a visibly-working card from being rebuilt as working.
    ds.personalOwnerDmDelivery = {
      turnId, status: 'delivered', ownerOpenId: OWNER, cardId,
    };
    expect(cachedStreamingCardStatus(ds)).toBe('idle');
    expect(extractCardTemplate(buildStreamingCardJson(ds))).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
    ds.personalOwnerDmDelivery = undefined;

    // The owner-authored final is authoritative before the worker's terminal or
    // idle edge. Confirm the detached idle frame while lastScreenStatus is working.
    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();
    expect(extractCardTemplate(sim.byId.get(cardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);

    const beforeLateFlush = sim.patches.length;
    expect(scheduleCardPatch(ds, buildStreamingCardJson(ds), turnId)).toBe(true);
    await flush();
    expect(sim.patches.length).toBeGreaterThan(beforeLateFlush);
    expect(cachedStreamingCardStatus(ds)).toBe('idle');
    expect(extractCardTemplate(sim.byId.get(cardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
  });

  it('lets a newer same-turn attempt outrank the settled owner-DM render', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const turnId = 'om_personal_retry_after_delivery';
    armPersonalTurn(ds, 'native-group', turnId);
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const cardId = ds.streamCardId!;

    worker.emit('message', {
      type: 'screen_update', content: 'attempt 1', status: 'working', turnId, dispatchAttempt: 1,
    });
    await flush();
    expect(cachedStreamingCardStatus(ds)).toBe('working');
    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();
    expect(extractCardTemplate(sim.byId.get(cardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);

    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'completed', dispatchAttempt: 1,
    });
    await vi.waitFor(() => expect(ds.lastTurnTerminalStatus).toBe('completed'));
    // Existing post-terminal background work likewise outranks the old delivery.
    ds.backgroundTaskCount = 1;
    expect(cachedStreamingCardStatus(ds)).toBe('working');
    expect(extractCardTemplate(buildStreamingCardJson(ds))).toBe(STREAM_STATUS_TEMPLATE_MAP.working);
    ds.backgroundTaskCount = 0;
    worker.emit('message', {
      type: 'screen_update', content: 'attempt 2', status: 'working', turnId, dispatchAttempt: 2,
    });
    await flush();
    expect(ds.turnDispatchAttemptHighWater).toMatchObject({ turnId, dispatchAttempt: 2 });
    expect(extractCardTemplate(sim.byId.get(cardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.working);

    // A metadata rebuild must not let the attempt-1 delivery hide genuine new work.
    expect(scheduleCardPatch(ds, buildStreamingCardJson(ds), turnId)).toBe(true);
    await flush();
    expect(cachedStreamingCardStatus(ds)).toBe('working');
    expect(extractCardTemplate(sim.byId.get(cardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.working);
  });

  it('keeps the starting render from regressing while the owner-DM terminal record is authoritative but unconfirmed', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const turnId = 'om_personal_delivery_before_patch';
    armPersonalTurn(ds, 'native-group', turnId);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    ds.lastScreenStatus = 'idle';

    // The daemon records the authoritative terminal outcome synchronously; the
    // detached card PATCH (or its retry) may still be in flight when a metadata
    // flush rebuilds the card.
    ds.personalOwnerDmDelivery = {
      turnId,
      status: 'delivered',
      ownerOpenId: OWNER,
      cardId: ds.streamCardId,
    };
    expect(cachedStreamingCardStatus(ds)).toBe('idle');
    const cardJson = buildStreamingCardJson(ds);
    expect(extractCardTemplate(cardJson)).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
  });

  it('does not apply owner-DM delivery status to a card other than the receipt card', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const turnId = 'om_personal_delivery_other_card';
    armPersonalTurn(ds, 'native-group', turnId);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    ds.lastScreenStatus = 'idle';
    ds.personalOwnerDmDelivery = {
      turnId,
      status: 'delivered',
      ownerOpenId: OWNER,
      cardId: 'om_replaced_owner_card',
    };
    expect(cachedStreamingCardStatus(ds)).toBe('starting');
    expect(extractCardTemplate(buildStreamingCardJson(ds))).toBe(STREAM_STATUS_TEMPLATE_MAP.starting);
  });

  it('does not let a cardless personal delivery change an ordinary group card', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const groupTurn = 'om_ordinary_group_before_personal';
    ds.currentTurnId = groupTurn;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = groupTurn;
    await expect(postTurnStartingCard(ds, sessionReply, groupTurn)).resolves.toBe(true);
    const groupCardId = ds.streamCardId!;
    expect(ds.session.ownerDmStreamCard).toBeUndefined();
    ds.lastScreenStatus = 'working';
    expect(scheduleCardPatch(ds, buildStreamingCardJson(ds, 'working'), groupTurn, { visibleStatus: 'working' })).toBe(true);
    await flush();
    expect(cachedStreamingCardStatus(ds)).toBe('working');

    const personalTurn = 'om_personal_without_owner_card';
    ds.currentTurnId = personalTurn;
    beginReplyTargetTurn(ds, undefined, personalTurn, undefined, {
      substitute: true,
      substituteReplyAsOwner: true,
      substituteOwnerPolicy: personalPolicy('native-group', personalTurn),
      sourceMessageId: personalTurn,
    });
    enablePersonalCards({ ownerDmStreamingCard: false });
    markPersonalSubstituteOwnerDmDelivery(ds, personalTurn, 'delivered');
    expect(ds.personalOwnerDmDelivery).toMatchObject({ turnId: personalTurn, status: 'delivered' });
    expect(ds.personalOwnerDmDelivery?.cardId).toBeUndefined();

    expect(cachedStreamingCardStatus(ds)).toBe('working');
    expect(extractCardTemplate(buildStreamingCardJson(ds))).toBe(STREAM_STATUS_TEMPLATE_MAP.working);
    expect(extractCardTemplate(sim.byId.get(groupCardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.working);
  });

  it('ignores a stale delivery when an explicit older turnId drives the status resolution', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const turnId = 'om_personal_stale_explicit_turn';
    armPersonalTurn(ds, 'native-group', turnId);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const cardId = ds.streamCardId!;
    ds.lastScreenStatus = 'idle';
    ds.personalOwnerDmDelivery = {
      turnId,
      status: 'delivered',
      ownerOpenId: OWNER,
      cardId,
    };
    // A newer turn has advanced the live turn slot; an old-turn frame (e.g. a
    // Codex thinking update) must not relabel the current card as idle.
    ds.currentTurnId = 'om_newer_live_turn';
    scheduleCardPatch(ds, buildStreamingCardJson(ds), turnId);
    await flush();
    expect(sim.patches.at(-1)!.messageId).toBe(cardId);
    expect(cachedStreamingCardStatus(ds)).toBe('starting');
  });

  it('closes the owner card with a concise final delivery failure', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_personal_delivery_failed';
    armPersonalTurn(ds, 'native-p2p', turnId);
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    ds.lastScreenStatus = 'idle';

    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'failed', 'delivery_uncertain');
    await flush();
    expect(sim.patches.at(-1)!.content).toContain('代发失败：delivery_uncertain');
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('preserves the owner delivery outcome when a follow-up freezes the card', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_personal_frozen_terminal';
    armPersonalTurn(ds, 'native-group', turnId);
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    ds.lastScreenStatus = 'idle';
    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();

    parkStreamCard(ds);
    const frozen = loadFrozenCards(ds.session.sessionId).get(ds.streamCardNonce!)!;
    expect(frozen.ownerDelivery).toEqual({ status: 'delivered' });
    const rebuilt = buildStreamingCard(
      { sessionId: ds.session.sessionId, personalSubstituteOwnerDm: { chatType: 'group', senderName: 'Example Sender' } },
      sessionAnchorId(ds), '', 'Frozen owner task', '', 'idle', 'claude-code', 'hidden', ds.streamCardNonce,
      undefined, false, false, 'zh', undefined, undefined, false, undefined, undefined, undefined,
      frozenIdleLabel(frozen),
    );
    expect(rebuilt).toContain('已以本人身份回复');
  });

  it('retries a failed terminal PATCH and clears the durable settlement only after ACK', async () => {
    vi.useFakeTimers();
    try {
      enablePersonalCards();
      const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
      const turnId = 'om_personal_terminal_retry';
      armPersonalTurn(ds, 'native-p2p', turnId);
      await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
      ds.lastScreenStatus = 'idle';
      let attempts = 0;
      sim.nextPatchMode = () => ++attempts === 1 ? '500_fail' : 'ok';

      markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
      await vi.advanceTimersByTimeAsync(20);
      expect(attempts).toBe(1);
      expect(ds.session.replyTargets![turnId]!.ownerDmCardSettlement).toBeDefined();
      await vi.advanceTimersByTimeAsync(2_020);
      expect(attempts).toBe(2);
      expect(sim.patches.at(-1)!.content).toContain('已以本人身份回复');
      expect(ds.session.replyTargets![turnId]!.ownerDmCardSettlement).toBeUndefined();
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(['off', 'owner-change'] as const)('closes the exact old owner card after config changes: %s', async mode => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = `om_personal_terminal_${mode}`;
    armPersonalTurn(ds, 'native-group', turnId);
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    ds.lastScreenStatus = 'idle';
    if (mode === 'off') enablePersonalCards({ ownerDmStreamingCard: false });
    else writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: APP,
      transport: 'platform',
      targets: [{ openId: 'ou_replacement_owner' }],
    });

    markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
    await flush();
    expect(sim.patches.at(-1)!.messageId).toBe(ds.streamCardId);
    expect(sim.patches.at(-1)!.content).toContain('已以本人身份回复');
    expect(sim.patches.at(-1)!.content).toContain('Example Project Group');
    expect(ds.session.replyTargets![turnId]!.ownerDmCardSettlement).toBeUndefined();
    const attempts = sim.wireAttempts.length;
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(false);
    expect(sim.wireAttempts.slice(attempts)).toHaveLength(0);
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it.each(['off', 'owner-change'] as const)('freezes the exact owner-DM card on background close after config changes: %s', async mode => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = `om_personal_close_${mode}`;
    armPersonalTurn(ds, 'native-group', turnId);
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const cardId = ds.streamCardId!;
    getBot(APP).config.privateCard = true;
    if (mode === 'off') enablePersonalCards({ ownerDmStreamingCard: false });
    else writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: APP,
      transport: 'platform',
      targets: [{ openId: 'ou_replacement_owner' }],
    });

    const beforeClose = sim.patches.length;
    const result = await closeSession(ds.session.sessionId, {
      explicitClose: true, userClosed: true, awaitWorkerExit: false,
    });
    await flush();
    expect(result.ok).toBe(true);
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.status).toBe('closed');
    expect(sim.patches.slice(beforeClose).filter(patch => patch.messageId === cardId)).toHaveLength(1);
  });

  it('retains an exhausted settlement and reconciles it after restart without another owner answer', async () => {
    vi.useFakeTimers();
    try {
      enablePersonalCards();
      const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
      const turnId = 'om_personal_terminal_restart';
      armPersonalTurn(ds, 'native-p2p', turnId);
      await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
      ds.lastScreenStatus = 'idle';
      let attempts = 0;
      sim.nextPatchMode = () => { attempts += 1; return '500_fail'; };
      markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
      for (const delay of [20, 2_000, 5_000, 10_000]) await vi.advanceTimersByTimeAsync(delay + 20);
      expect(attempts).toBe(4);
      expect(ds.session.replyTargets![turnId]!.ownerDmCardSettlement).toBeDefined();

      sim.nextPatchMode = () => 'ok';
      expect(ds.session.ownerDmStreamCard).toMatchObject({
        messageId: ds.streamCardId,
        turnId,
        ownerOpenId: OWNER,
        nonce: ds.streamCardNonce,
      });
      expect(activeSessions.get(activeSessionKey(ds))).toBe(ds);
      ds.personalOwnerDmDelivery = undefined;
      restorePersonalSubstituteOwnerDmDeliverySettlement(ds);
      await vi.advanceTimersByTimeAsync(2_020);
      expect(attempts).toBe(4);
      expect(sim.patches.at(-1)!.content).toContain('已以本人身份回复');
      expect(ds.session.replyTargets![turnId]!.ownerDmCardSettlement).toBeUndefined();
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('settles a late old-turn owner outcome after the next publication without repainting the new turn', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const oldTurn = 'om_personal_old_in_flight';
    armPersonalTurn(ds, 'native-group', oldTurn);
    ds.session.replyTargets![oldTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = 'OLD PRIVATE QUESTION';
    beginNewTurn(ds, 'OLD PRIVATE TITLE', oldTurn);
    await flush();
    const oldCard = ds.streamCardId!;
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardPublication).toMatchObject({
      messageId: oldCard, ownerOpenId: OWNER,
    });
    expect(sessionStore.getSession(ds.session.sessionId)?.replyTargets?.[oldTurn]?.ownerDmCardPublication).toMatchObject({
      messageId: oldCard, ownerOpenId: OWNER,
    });

    const newTurn = 'om_personal_new_before_old_outcome';
    beginReplyTargetTurn(ds, undefined, newTurn, undefined, {
      substitute: true,
      substituteReplyAsOwner: true,
      substituteOwnerPolicy: personalPolicy('native-group', newTurn),
      sourceMessageId: newTurn,
    });
    ds.session.replyTargets![newTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = 'NEW PRIVATE QUESTION';
    mocks.delete.mockImplementation(async () => { throw new Error('delete unavailable'); });
    beginNewTurn(ds, 'NEW PRIVATE TITLE', newTurn);
    await flush();
    const newCard = ds.streamCardId!;
    expect(newCard).not.toBe(oldCard);
    expect(ds.session.ownerDmStreamCard).toMatchObject({ messageId: newCard, turnId: newTurn });

    markPersonalSubstituteOwnerDmDelivery(ds, oldTurn, 'delivered');
    await flush();
    const terminal = sim.patches.find(patch => patch.messageId === oldCard && patch.content.includes('已以本人身份回复'));
    expect(terminal).toBeDefined();
    expect(terminal!.content).toContain('OLD PRIVATE QUESTION');
    expect(terminal!.content).not.toContain('NEW PRIVATE QUESTION');
    expect(terminal!.content).not.toContain('NEW PRIVATE TITLE');
    expect(sim.byId.get(newCard)?.content).not.toContain('已以本人身份回复');
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardSettlement).toBeUndefined();
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('does not let a late detached old-turn settlement repaint the new live card via a metadata flush', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const oldTurn = 'om_personal_old_settlement_isolated';
    armPersonalTurn(ds, 'native-group', oldTurn);
    ds.session.replyTargets![oldTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = 'OLD ISOLATED QUESTION';
    beginNewTurn(ds, 'OLD ISOLATED TITLE', oldTurn);
    await flush();
    const oldCard = ds.streamCardId!;

    const newTurn = 'om_personal_new_live_card';
    beginReplyTargetTurn(ds, undefined, newTurn, undefined, {
      substitute: true,
      substituteReplyAsOwner: true,
      substituteOwnerPolicy: personalPolicy('native-group', newTurn),
      sourceMessageId: newTurn,
    });
    ds.session.replyTargets![newTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = 'NEW LIVE QUESTION';
    mocks.delete.mockImplementation(async () => { throw new Error('delete unavailable'); });
    beginNewTurn(ds, 'NEW LIVE TITLE', newTurn);
    await flush();
    const newCard = ds.streamCardId!;
    expect(newCard).not.toBe(oldCard);

    markPersonalSubstituteOwnerDmDelivery(ds, oldTurn, 'delivered');
    await flush();

    // The old detached write must not advance the new live card's tracked
    // status or leak the old owner-delivery label into its rebuild.
    scheduleCardPatch(ds, buildStreamingCardJson(ds), newTurn);
    await flush();
    const newCardPatches = sim.patches.filter(patch => patch.messageId === newCard);
    expect(newCardPatches.length).toBeGreaterThan(0);
    const latestNewPatch = newCardPatches.at(-1)!;
    expect(latestNewPatch.content).not.toContain('已以本人身份回复');
    expect(latestNewPatch.content).not.toContain('OLD ISOLATED QUESTION');
    expect(ds.streamCardId).toBe(newCard);
  });

  it('restores an unacked old settlement after a newer publication replaces the current proof', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const oldTurn = 'om_personal_old_unacked';
    armPersonalTurn(ds, 'native-group', oldTurn);
    ds.session.replyTargets![oldTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = 'OLD SETTLEMENT QUESTION';
    beginNewTurn(ds, 'OLD SETTLEMENT TITLE', oldTurn);
    await flush();
    const oldCard = ds.streamCardId!;
    let oldPatchAttempts = 0;
    sim.nextPatchMode = messageId => {
      if (messageId !== oldCard) return 'ok';
      oldPatchAttempts += 1;
      return oldPatchAttempts === 1 ? '500_fail' : 'ok';
    };
    markPersonalSubstituteOwnerDmDelivery(ds, oldTurn, 'delivered');
    await flush();
    expect(oldPatchAttempts).toBe(1);
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardSettlement).toBeDefined();

    const newTurn = 'om_personal_new_during_retry';
    beginReplyTargetTurn(ds, undefined, newTurn, undefined, {
      substitute: true,
      substituteReplyAsOwner: true,
      substituteOwnerPolicy: personalPolicy('native-group', newTurn),
      sourceMessageId: newTurn,
    });
    ds.session.replyTargets![newTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = 'NEW SETTLEMENT QUESTION';
    mocks.delete.mockImplementation(async () => { throw new Error('delete unavailable'); });
    beginNewTurn(ds, 'NEW SETTLEMENT TITLE', newTurn);
    await flush();
    expect(ds.session.ownerDmStreamCard).toMatchObject({ turnId: newTurn });
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardSettlement).toBeDefined();

    const persisted = sessionStore.getSession(ds.session.sessionId)!;
    expect(persisted.replyTargets?.[oldTurn]?.ownerDmCardSettlement).toBeDefined();
    const restored = { ...ds, session: persisted, personalOwnerDmDelivery: undefined } as DaemonSession;
    activeSessions.set(activeSessionKey(restored), restored);
    const postsBefore = sim.wireAttempts.length;
    restorePersonalSubstituteOwnerDmDeliverySettlement(restored);
    await flush();
    expect(oldPatchAttempts).toBe(2);
    const terminal = sim.patches.at(-1)!;
    expect(terminal.messageId).toBe(oldCard);
    expect(terminal.content).toContain('已以本人身份回复');
    expect(terminal.content).toContain('OLD SETTLEMENT QUESTION');
    expect(terminal.content).not.toContain('NEW SETTLEMENT QUESTION');
    expect(terminal.content).not.toContain('NEW SETTLEMENT TITLE');
    expect(restored.session.replyTargets![oldTurn]!.ownerDmCardSettlement).toBeUndefined();
    expect(sim.wireAttempts.slice(postsBefore)).toHaveLength(0);
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('keeps the prior durable outcome and retry when a replacement settlement cannot be persisted', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_replacement_settlement_write_failure';
    armPersonalTurn(ds, 'native-group', turnId);
    beginNewTurn(ds, 'REPLACEMENT SETTLEMENT TITLE', turnId);
    await flush();
    const cardId = ds.streamCardId!;
    vi.useFakeTimers();
    try {
      let attempts = 0;
      sim.nextPatchMode = messageId => {
        if (messageId !== cardId) return 'ok';
        attempts += 1;
        return attempts === 1 ? '500_fail' : 'ok';
      };
      markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'failed', 'first_reason');
      await vi.advanceTimersByTimeAsync(20);
      expect(attempts).toBe(1);
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.replyTargets?.[turnId]?.ownerDmCardSettlement)
        .toMatchObject({ status: 'failed', reason: 'first_reason', cardId });

      sessionStore.__testOnly_setBeforeRowPersist(sessionId => {
        if (sessionId === ds.session.sessionId
          && ds.session.replyTargets?.[turnId]?.ownerDmCardSettlement?.reason === 'second_reason') {
          throw new Error('injected settlement EIO');
        }
      });
      markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'failed', 'second_reason');
      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      await vi.advanceTimersByTimeAsync(20);
      expect(attempts).toBe(1);
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.replyTargets?.[turnId]?.ownerDmCardSettlement)
        .toMatchObject({ status: 'failed', reason: 'first_reason', cardId });
      expect(ds.personalOwnerDmDelivery?.reason).toBe('first_reason');

      await vi.advanceTimersByTimeAsync(2_020);
      expect(attempts).toBe(2);
      expect(sim.patches.at(-1)!.content).toContain('first_reason');
      expect(sim.patches.at(-1)!.content).not.toContain('second_reason');
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.replyTargets?.[turnId]?.ownerDmCardSettlement)
        .toBeUndefined();
      restorePersonalSubstituteOwnerDmDeliverySettlement(ds);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(attempts).toBe(2);
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally {
      sessionStore.__testOnly_setBeforeRowPersist(undefined);
      vi.useRealTimers();
    }
  });

  it.each(['withdrawn', 'expired'] as const)('retires a terminal settlement after a permanent PATCH verdict: %s', async verdict => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = `om_terminal_patch_${verdict}`;
    armPersonalTurn(ds, 'native-group', turnId);
    beginNewTurn(ds, 'PERMANENT PATCH VERDICT', turnId);
    await flush();
    const cardId = ds.streamCardId!;
    vi.useFakeTimers();
    try {
      let attempts = 0;
      sim.nextPatchMode = messageId => {
        if (messageId === cardId) attempts += 1;
        return verdict;
      };
      markPersonalSubstituteOwnerDmDelivery(ds, turnId, 'delivered');
      await vi.advanceTimersByTimeAsync(20);
      expect(attempts).toBe(1);
      expect(ds.session.replyTargets![turnId]!.ownerDmCardSettlement).toBeUndefined();
      expect(ds.session.replyTargets![turnId]!.ownerDmCardPublication?.withdrawn).toBe(true);
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.replyTargets?.[turnId]?.ownerDmCardSettlement)
        .toBeUndefined();

      restorePersonalSubstituteOwnerDmDeliverySettlement(ds);
      await vi.advanceTimersByTimeAsync(40_000);
      expect(attempts).toBe(1);
      expect(sim.wireAttempts).toHaveLength(1);
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('restores multiple detached settlements even when no current streaming card remains', async () => {
    vi.useFakeTimers();
    try {
      enablePersonalCards();
      const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
      ds.currentTurnId = 'om_unrelated_current_turn';
      ds.streamCardId = undefined;
      ds.session.ownerDmStreamCard = undefined;
      ds.session.replyTargets = Object.fromEntries(['om_old_a', 'om_old_b'].map((turnId, index) => {
        const cardId = `om_detached_${index}`;
        const nonce = `detached-nonce-${index}`;
        return [turnId, {
          updatedAt: new Date().toISOString(),
          substituteOwnerPolicy: personalPolicy('native-group', turnId),
          ownerDmCardPublication: { messageId: cardId, ownerOpenId: OWNER, nonce },
          ownerDmCardSettlement: { status: 'delivered' as const, cardId, ownerOpenId: OWNER, cardNonce: nonce },
        }];
      }));

      let aAttempts = 0;
      sim.nextPatchMode = messageId => messageId === 'om_detached_0' && ++aAttempts === 1 ? '500_fail' : 'ok';
      await reconcileRestoredStreamingCardStatus(APP);
      await vi.advanceTimersByTimeAsync(20);
      expect(ds.session.replyTargets.om_old_b!.ownerDmCardSettlement).toBeUndefined();
      expect(ds.session.replyTargets.om_old_a!.ownerDmCardSettlement).toBeDefined();
      await vi.advanceTimersByTimeAsync(2_020);
      expect(ds.session.replyTargets.om_old_a!.ownerDmCardSettlement).toBeUndefined();
      expect(sim.patches.map(patch => patch.messageId).sort()).toEqual(['om_detached_0', 'om_detached_1']);
      expect(sim.patches.every(patch => patch.content.includes('已以本人身份回复'))).toBe(true);
      expect(sim.wireAttempts).toHaveLength(0);
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('does not leave a durable settlement when the old owner card was already withdrawn', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const oldTurn = 'om_personal_old_withdrawn';
    armPersonalTurn(ds, 'native-group', oldTurn);
    beginNewTurn(ds, 'OLD WITHDRAWN TITLE', oldTurn);
    await flush();
    const oldCard = ds.streamCardId!;

    const newTurn = 'om_personal_new_after_withdrawal';
    beginReplyTargetTurn(ds, undefined, newTurn, undefined, {
      substitute: true,
      substituteReplyAsOwner: true,
      substituteOwnerPolicy: personalPolicy('native-group', newTurn),
      sourceMessageId: newTurn,
    });
    beginNewTurn(ds, 'NEW AFTER WITHDRAWAL', newTurn);
    await flush();
    expect(sim.byId.get(oldCard)?.deleted).toBe(true);
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardPublication?.withdrawn).toBe(true);

    const patchesBefore = sim.patches.length;
    markPersonalSubstituteOwnerDmDelivery(ds, oldTurn, 'delivered');
    await flush();
    expect(sim.patches).toHaveLength(patchesBefore);
    expect(ds.session.replyTargets![oldTurn]!.ownerDmCardSettlement).toBeUndefined();
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('retiring an old settlement does not tombstone a newer publication from the same turn', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_same_turn_republished';
    const oldCard = 'om_same_turn_old_card';
    const newCard = 'om_same_turn_new_card';
    ds.currentTurnId = turnId;
    ds.streamCardId = newCard;
    ds.session.ownerDmStreamCard = { messageId: newCard, turnId, ownerOpenId: OWNER, nonce: 'new-nonce' };
    ds.session.replyTargets = {
      [turnId]: {
        updatedAt: new Date().toISOString(),
        ownerDmCardPublication: { messageId: newCard, ownerOpenId: OWNER, nonce: 'new-nonce' },
        ownerDmCardSettlement: { status: 'delivered', cardId: oldCard, ownerOpenId: OWNER, cardNonce: 'old-nonce' },
      },
    };
    ds.frozenCards = new Map([['old-nonce', {
      messageId: oldCard, content: 'old content', title: 'old title', displayMode: 'hidden',
    }]]);

    await recallFrozenCards(ds);
    expect(ds.session.replyTargets[turnId]!.ownerDmCardSettlement).toBeUndefined();
    expect(ds.session.replyTargets[turnId]!.ownerDmCardPublication).toMatchObject({
      messageId: newCard, ownerOpenId: OWNER, nonce: 'new-nonce',
    });
    expect(ds.session.replyTargets[turnId]!.ownerDmCardPublication!.withdrawn).not.toBe(true);
  });

  it.each(['ordinary', 'personalA'] as const)('never repaints a predecessor with the current private turn: %s', async predecessor => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const firstTurn = predecessor === 'ordinary' ? 'om_public_predecessor' : 'om_personal_predecessor_a';
    if (predecessor === 'ordinary') {
      ds.currentTurnId = firstTurn;
      ds.streamCardPending = true;
      ds.streamCardPendingTurnId = firstTurn;
      beginReplyTargetTurn(ds, undefined, firstTurn);
    } else {
      armPersonalTurn(ds, 'native-group', firstTurn);
    }
    await expect(postTurnStartingCard(ds, sessionReply, firstTurn)).resolves.toBe(true);
    const predecessorId = ds.streamCardId!;
    const privateQuestion = 'PRIVATE OWNER QUESTION 7f3c9d';
    const nextTurn = 'om_personal_private_successor';
    armPersonalTurn(ds, 'native-group', nextTurn);
    ds.session.replyTargets![nextTurn]!.substituteOwnerPolicy!.ownerDmCard!.questionSummary = privateQuestion;
    mocks.delete.mockImplementation(async () => { throw new Error('delete unavailable'); });

    await expect(postTurnStartingCard(ds, sessionReply, nextTurn)).resolves.toBe(true);
    expect(sim.wireAttempts.at(-1)).toMatchObject({ endpoint: 'create', destination: OWNER });
    expect(sim.patches).toHaveLength(0);
    expect(sim.byId.get(predecessorId)?.deleted).not.toBe(true);
    expect(sim.patches.some(patch => patch.content.includes(privateQuestion))).toBe(false);
  });

  it('refuses to close a pre-existing ordinary card when a personal turn has no owner-DM publication proof', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const ordinaryTurn = 'om_ordinary_card';
    ds.currentTurnId = ordinaryTurn;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = ordinaryTurn;
    beginReplyTargetTurn(ds, undefined, ordinaryTurn);
    await expect(postTurnStartingCard(ds, sessionReply, ordinaryTurn)).resolves.toBe(true);
    expect(ds.session.ownerDmStreamCard).toBeUndefined();
    const personalTurn = 'om_personal_without_publication';
    ds.session.replyTargets![personalTurn] = {
      updatedAt: new Date().toISOString(),
      substituteOwnerPolicy: personalPolicy('native-p2p', personalTurn),
    };
    ds.currentTurnId = personalTurn;
    const patchesBefore = sim.patches.length;

    markPersonalSubstituteOwnerDmDelivery(ds, personalTurn, 'delivered');
    await flush();
    expect(sim.patches).toHaveLength(patchesBefore);
    expect(ds.session.replyTargets![personalTurn]!.ownerDmCardSettlement).toBeUndefined();
  });

  it('pins every unsettled turn until its own ACK cleanup', () => {
    const ds = makeDs();
    const settlement = (cardId: string) => ({ status: 'delivered' as const, cardId, ownerOpenId: OWNER });
    ds.session.replyTargets = {
      om_turn_a: { updatedAt: new Date().toISOString(), ownerDmCardSettlement: settlement('om_card_a') },
      om_turn_b: { updatedAt: new Date().toISOString(), ownerDmCardSettlement: settlement('om_card_b') },
    };
    expect(replyTargetPinnedTurnIds(ds)).toEqual(new Set(['om_turn_a', 'om_turn_b']));
    delete ds.session.replyTargets.om_turn_a!.ownerDmCardSettlement;
    expect(replyTargetPinnedTurnIds(ds)).toEqual(new Set(['om_turn_b']));
  });

  it('honors the legacy disableControlCard opt-out without any source-chat fallback', async () => {
    enablePersonalCards({ disableControlCard: true });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_personal_legacy_off';
    armPersonalTurn(ds, 'native-p2p', turnId);

    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(false);
    expect(sim.wireAttempts).toHaveLength(0);
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('fails closed for missing or ambiguous owner identities', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const missingTurn = 'om_personal_missing_owner';
    enablePersonalCards();
    armPersonalTurn(ds, 'native-p2p', missingTurn);
    ds.session.replyTargets![missingTurn]!.substituteOwnerPolicy!.personalOwner = undefined;
    await expect(postTurnStartingCard(ds, sessionReply, missingTurn)).resolves.toBe(false);
    const sourceReply = vi.fn(async () => 'om_source_forbidden');
    await expect(publishLiveStreamingCard(ds, missingTurn, '{"fixture":true}', {}, sourceReply))
      .rejects.toThrow('personal substitute owner card recipient unavailable');

    const ambiguousTurn = 'om_personal_ambiguous_owner';
    writePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: APP,
      transport: 'platform',
      targets: [{ openId: OWNER }, { openId: 'ou_second_owner' }],
    });
    armPersonalTurn(ds, 'native-group', ambiguousTurn);
    await expect(postTurnStartingCard(ds, sessionReply, ambiguousTurn)).resolves.toBe(false);
    await expect(publishLiveStreamingCard(ds, ambiguousTurn, '{"fixture":true}', {}, sourceReply))
      .rejects.toThrow('personal substitute owner card recipient unavailable');

    expect(sim.wireAttempts).toHaveLength(0);
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(sourceReply).not.toHaveBeenCalled();
  });

  it.each(['off', 'owner-change'] as const)('revalidates the unique owner inside the Lark write gate: %s', async mode => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = `om_personal_gate_${mode}`;
    armPersonalTurn(ds, 'native-p2p', turnId);
    const sourceReply = vi.fn(async () => 'om_source_forbidden');
    const beforeWrite = () => {
      if (mode === 'off') enablePersonalCards({ ownerDmStreamingCard: false });
      else writePersonalSubstituteConfig({
        enabled: true,
        targetBotAppId: APP,
        transport: 'platform',
        targets: [{ openId: 'ou_replacement_owner' }],
      });
    };

    await expect(publishLiveStreamingCard(ds, turnId, '{"fixture":true}', { beforeWrite }, sourceReply))
      .rejects.toThrow('recipient changed or disabled');
    expect(sim.wireAttempts).toHaveLength(0);
    expect(sourceReply).not.toHaveBeenCalled();
  });

  it('degrades DM POST and PATCH failures without posting into the source conversation', async () => {
    enablePersonalCards();
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'om_personal_transport_failures';
    armPersonalTurn(ds, 'native-group', turnId);
    sim.nextPostMode = () => '400_fail';
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(false);
    expect(sim.wireAttempts).toHaveLength(1);
    expect(sim.wireAttempts[0]).toMatchObject({ endpoint: 'create', destination: OWNER });
    expect(mocks.reply).not.toHaveBeenCalled();

    sim.nextPostMode = () => 'ok';
    await expect(postTurnStartingCard(ds, sessionReply, turnId)).resolves.toBe(true);
    const attemptsBeforePatch = sim.wireAttempts.length;
    sim.nextPatchMode = () => '500_fail';
    scheduleCardPatch(ds, buildStreamingCardJson(ds, 'idle'), turnId);
    await flush(12);
    expect(sim.wireAttempts.slice(attemptsBeforePatch)).toHaveLength(0);
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it.each([false, true])('replaces only the join status card and respects regular card settings on the next turn (disabled=%s)', async disableStreamingCard => {
    registerBot({
      larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      replyCardMode: 'legacy', replyDelivery: 'send', cotEnabled: true,
      groupJoinStatusCard: true, disableStreamingCard,
    });
    const request = mocks.request.getMockImplementation()!;
    let thinkingPosts = 0;
    mocks.request.mockImplementation(async input => {
      if (input.url !== '/open-apis/im/v1/message_cot') return request(input);
      if (input.method === 'POST') {
        thinkingPosts++;
        return { code: 0, data: { cot_id: 'cot_next', message_id: 'om_cot_next' } };
      }
      return { code: 0 };
    });
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    const joinTurn = 'join_opening';
    ds.groupJoinStatusCard = { turnId: joinTurn };
    ds.currentTurnId = joinTurn;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = joinTurn;
    beginReplyTargetTurn(ds, undefined, joinTurn, undefined, { synthetic: true });
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    publishGroupJoinStatus(ds, joinTurn);
    expect(await postTurnStartingCard(ds, sessionReply, joinTurn)).toBe(false);
    worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: joinTurn });
    worker.emit('message', { type: 'screen_update', content: 'running', status: 'working', turnId: joinTurn });
    const emitThinking = (turnId: string) => worker.emit('message', {
      type: 'thinking_update', sessionId: ds.session.sessionId, turnId,
      entries: [{ kind: 'thinking', text: 'Checking the example' }],
    });
    emitThinking(joinTurn);
    await flush();
    expect(streamingCardDisabled(ds, joinTurn)).toBe(disableStreamingCard);
    expect(sim.liveMessages()).toHaveLength(1);
    const [joinCard] = sim.liveMessages();
    expect(joinCard?.destination).toBe(CHAT);
    expect(extractCardNonce(joinCard!.content)).toBeUndefined();
    await settleGroupJoinStatus(ds, joinTurn, 'completed');
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: joinTurn, status: 'completed',
    });
    await flush();
    expect(ds.lastTurnTerminalTurnId).toBe(joinTurn);
    expect(thinkingPosts).toBe(0);
    expect(sim.liveMessages().map(card => card.messageId)).toEqual([joinCard!.messageId]);
    expect(sim.patches.map(patch => patch.messageId)).toEqual([joinCard!.messageId]);

    const nextTurn = 'om_user_followup';
    ds.currentTurnId = nextTurn;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = nextTurn;
    ds.streamCardTurnGeneration = 2;
    expect(await postTurnStartingCard(ds, sessionReply, nextTurn)).toBe(!disableStreamingCard);
    emitThinking(nextTurn);
    await flush();
    expect(thinkingPosts).toBe(1);
    const regularCards = sim.liveMessages().filter(card => extractCardNonce(card.content));
    expect(regularCards).toHaveLength(disableStreamingCard ? 0 : 1);
    expect(sim.liveMessages().map(card => card.messageId)).toContain(joinCard!.messageId);
  });

  it.each(['worker gone', 'reattached', 'already completed', 'failed update', 'not sent'] as const)('recovers a join card without posting after restart: %s', async scenario => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_opening';
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    if (scenario !== 'not sent') {
      publishGroupJoinStatus(ds, turnId);
      await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    }
    const message = sim.liveMessages()[0];
    const pending = sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard;
    if (message) {
      expect(pending).toMatchObject({
        turnId, messageId: message.messageId, uuid: expect.stringMatching(FEISHU_UUID_PATTERN),
      });
    } else {
      expect(pending).toBeUndefined();
    }
    if (scenario === 'already completed' || scenario === 'failed update') {
      sim.nextPatchMode = () => scenario === 'failed update' ? '500_fail' : 'ok';
      await settleGroupJoinStatus(ds, turnId, 'completed');
      sim.nextPatchMode = () => 'ok';
      const afterTerminal = sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard;
      if (scenario === 'failed update') {
        expect(afterTerminal).toMatchObject({
          turnId, messageId: message!.messageId, outcome: 'completed', uuid: expect.stringMatching(FEISHU_UUID_PATTERN),
        });
      } else {
        expect(afterTerminal).toBeUndefined();
      }
    }
    const stored = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const restored = { ...ds, session: stored, worker: null, currentTurnId: undefined,
      groupJoinStatusCard: undefined, suppressRecoveryCard: true } as DaemonSession;
    activeSessions.set(activeSessionKey(restored), restored);
    if (scenario === 'reattached' || scenario === 'not sent') {
      const worker = createFakeWorker();
      restored.worker = worker as any;
      setupWorkerHandlers(restored, worker as any, undefined, 1);
      worker.emit('message', { type: 'ready', port: 9120, token: 'tok' });
      await flush();
      expect(sim.patches).toEqual([]);
      worker.emit('message', { type: 'screen_update', content: 'idle', status: 'idle' });
    } else {
      await reconcileRestoredStreamingCardStatus(APP);
    }
    const result = scenario === 'worker gone' || scenario === 'reattached' ? /未完成|Incomplete/
      : scenario === 'failed update' || scenario === 'already completed' ? /已完成|Completed/ : undefined;
    await vi.waitFor(() => expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toBeUndefined());
    expect(sim.wireAttempts).toHaveLength(message ? 1 : 0);
    expect(sim.patches).toEqual(result ? [{ messageId: message!.messageId, content: expect.stringMatching(result) }] : []);
  });

  it.each(['chat', 'reply'] as const)('persists a stable UUID before the first %s POST and reconciles commit-unknown', async route => {
    const ds = makeDs(route === 'chat' ? { scope: 'chat', rootMessageId: CHAT } : { scope: 'thread' });
    const turnId = route === 'chat' ? 'join_commit_unknown' : ROOT;
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    let attempts = 0;
    sim.nextPostMode = uuid => {
      // This runs before Feishu commits either attempt: the durable intent must
      // already exist and name the exact wire UUID being attempted.
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard)
        .toMatchObject({ turnId, uuid });
      attempts += 1;
      return attempts === 1 ? '500_commit' : 'ok';
    };
    publishGroupJoinStatus(ds, turnId);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    const messageId = sim.liveMessages()[0]!.messageId;
    await vi.waitFor(() => expect(ds.session.pendingGroupJoinStatusCard?.messageId).toBe(messageId));
    expect(sim.wireAttempts).toHaveLength(2);
    expect(sim.wireAttempts.map(attempt => attempt.uuid)).toEqual([
      sim.wireAttempts[0]!.uuid, sim.wireAttempts[0]!.uuid,
    ]);
    expect(sim.wireAttempts.map(attempt => attempt.endpoint)).toEqual([
      route === 'chat' ? 'create' : 'reply', route === 'chat' ? 'create' : 'reply',
    ]);

    await settleGroupJoinStatus(ds, turnId, 'completed');
    expect(sim.patches).toEqual([{ messageId, content: expect.stringMatching(/已完成|Completed/) }]);
    expect(ds.session.pendingGroupJoinStatusCard).toBeUndefined();
  });

  it('recovers a fully unresolved commit-unknown after restart with the same UUID and outcome', async () => {
    const ds = makeDs({ scope: 'thread' });
    const turnId = ROOT;
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    sim.nextPostMode = () => '500_commit';
    publishGroupJoinStatus(ds, turnId);
    const settling = settleGroupJoinStatus(ds, turnId, 'completed');
    await settling;
    expect(sim.wireAttempts).toHaveLength(2);
    const pending = sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard;
    expect(pending).toMatchObject({ turnId, outcome: 'completed', uuid: expect.stringMatching(FEISHU_UUID_PATTERN) });
    expect(pending?.messageId).toBeUndefined();
    const stableUuid = pending!.uuid!;
    expect(sim.liveMessages()[0]?.content).toMatch(/进行中|In progress/);

    sim.nextPostMode = () => 'ok';
    const stored = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const restored = { ...ds, session: stored, worker: null, currentTurnId: undefined,
      groupJoinStatusCard: undefined, suppressRecoveryCard: true } as DaemonSession;
    activeSessions.clear();
    activeSessions.set(activeSessionKey(restored), restored);
    await reconcileRestoredStreamingCardStatus(APP);

    expect(sim.wireAttempts).toHaveLength(3);
    expect(sim.wireAttempts.every(attempt => attempt.uuid === stableUuid)).toBe(true);
    const messageId = sim.liveMessages()[0]!.messageId;
    expect(sim.patches).toEqual([{ messageId, content: expect.stringMatching(/已完成|Completed/) }]);
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toBeUndefined();
  });

  it.each(['idle', 'worker exit'] as const)('recovers a missing messageId after worker reattach via %s', async trigger => {
    const ds = makeDs({ scope: 'thread' });
    const turnId = ROOT;
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    sim.nextPostMode = () => '500_commit';
    publishGroupJoinStatus(ds, turnId);
    await settleGroupJoinStatus(ds, turnId, 'completed');
    expect(sim.wireAttempts).toHaveLength(2);
    const stableUuid = ds.session.pendingGroupJoinStatusCard!.uuid!;
    expect(ds.session.pendingGroupJoinStatusCard).toMatchObject({ outcome: 'completed' });

    // Simulate a process restart, not two live daemons sharing the same intent.
    clearTimeout(ds.groupJoinStatusCard?.retryTimer);
    sim.nextPostMode = () => 'ok';
    const stored = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const restored = { ...ds, session: stored, worker: null, currentTurnId: undefined,
      groupJoinStatusCard: undefined, suppressRecoveryCard: true } as DaemonSession;
    activeSessions.clear();
    activeSessions.set(activeSessionKey(restored), restored);
    const worker = createFakeWorker();
    restored.worker = worker as any;
    setupWorkerHandlers(restored, worker as any, undefined, 1);
    worker.emit('message', { type: 'ready', port: 9120, token: 'tok' });
    if (trigger === 'idle') {
      worker.emit('message', { type: 'screen_update', content: 'idle', status: 'idle' });
    } else {
      worker.killed = true;
      worker.emit('exit', 1, null);
    }
    await vi.waitFor(() => expect(sim.patches).toHaveLength(1));
    expect(sim.wireAttempts).toHaveLength(3);
    expect(sim.wireAttempts.every(attempt => attempt.uuid === stableUuid)).toBe(true);
    expect(sim.patches[0]).toMatchObject({ content: expect.stringMatching(/已完成|Completed/) });
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toBeUndefined();
  });

  it('keeps join-turn terminal suppression after restored idle alignment clears the receipt', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_restored_terminal';
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    beginReplyTargetTurn(ds, undefined, turnId, undefined, { synthetic: true });
    publishGroupJoinStatus(ds, turnId);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    sessionStore.updateSession(ds.session);

    const stored = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const restored = { ...ds, session: stored, worker: null, currentTurnId: undefined,
      groupJoinStatusCard: undefined, suppressRecoveryCard: true } as DaemonSession;
    activeSessions.clear();
    activeSessions.set(activeSessionKey(restored), restored);
    const worker = createFakeWorker();
    restored.worker = worker as any;
    setupWorkerHandlers(restored, worker as any, undefined, 1);
    worker.emit('message', { type: 'ready', port: 9120, token: 'tok' });
    worker.emit('message', { type: 'screen_update', content: 'idle', status: 'idle' });
    await vi.waitFor(() => expect(sim.patches).toHaveLength(1));
    await vi.waitFor(() => expect(restored.session.pendingGroupJoinStatusCard).toBeUndefined());
    expect(restored.groupJoinStatusCard).toMatchObject({ turnId, settled: true });
    expect(isGroupJoinStatusTurn(restored, turnId)).toBe(true);

    worker.emit('message', { type: 'turn_terminal', sessionId: restored.session.sessionId,
      turnId, status: 'completed' });
    await flush();
    expect(sim.wireAttempts).toHaveLength(1);
  });

  it('restores a later regular streaming card alongside an unresolved old join receipt', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const joinTurn = 'join_old_receipt';
    ds.groupJoinStatusCard = { turnId: joinTurn };
    ds.currentTurnId = joinTurn;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = joinTurn;
    beginReplyTargetTurn(ds, undefined, joinTurn, undefined, { synthetic: true });
    publishGroupJoinStatus(ds, joinTurn);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    const joinMessageId = sim.liveMessages()[0]!.messageId;
    sim.nextPatchMode = () => '500_fail';
    await settleGroupJoinStatus(ds, joinTurn, 'completed');
    sim.nextPatchMode = () => 'ok';
    expect(ds.session.pendingGroupJoinStatusCard?.outcome).toBe('completed');

    const nextTurn = 'om_regular_after_join';
    ds.currentTurnId = nextTurn;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = nextTurn;
    ds.streamCardTurnGeneration = 2;
    beginReplyTargetTurn(ds, undefined, nextTurn, undefined, { synthetic: true });
    expect(await postTurnStartingCard(ds, sessionReply, nextTurn)).toBe(true);
    const regularMessageId = ds.streamCardId!;
    expect(regularMessageId).not.toBe(joinMessageId);
    ds.session.lastCliInputTurnId = nextTurn;
    sessionStore.updateSession(ds.session);

    const stored = sessionStore.getSessionFresh(ds.session.sessionId)!;
    expect(stored.lastCliInputTurnId).toBe(nextTurn);
    const restored = { ...ds, session: stored, worker: null, currentTurnId: undefined,
      groupJoinStatusCard: undefined, suppressRecoveryCard: true } as DaemonSession;
    activeSessions.clear();
    activeSessions.set(activeSessionKey(restored), restored);
    await reconcileRestoredStreamingCardStatus(APP);
    expect(sim.patches).toEqual(expect.arrayContaining([
      { messageId: joinMessageId, content: expect.stringMatching(/已完成|Completed/) },
      { messageId: regularMessageId, content: expect.stringMatching(/等待输入|Idle/) },
    ]));
    expect(sim.patches).toHaveLength(2);
  });

  it('updates the restored join card if a new turn arrives during the provider read', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_opening';
    ds.groupJoinStatusCard = { turnId };
    getBot(APP).config.groupJoinStatusCardBody = 'Original welcome message';
    publishGroupJoinStatus(ds, turnId);
    const messageId = await ds.groupJoinStatusCard.delivery;
    expect(messageId).toBeTruthy();
    ds.session = sessionStore.getSessionFresh(ds.session.sessionId)!;
    getBot(APP).config.groupJoinStatusCardBody = 'New welcome message';
    ds.groupJoinStatusCard = undefined;
    ds.suppressRecoveryCard = true;
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const request = mocks.request.getMockImplementation()!;
    const { promise: reading, resolve: readStarted } = Promise.withResolvers<void>();
    const { promise: release, resolve: finishRead } = Promise.withResolvers<void>();
    mocks.request.mockImplementation(async input => {
      if (input.method === 'GET' && input.url.endsWith(`/messages/${messageId}`)) {
        readStarted();
        await release;
      }
      return request(input);
    });
    worker.emit('message', { type: 'ready', port: 9120, token: 'tok' });
    worker.emit('message', { type: 'screen_update', content: 'idle', status: 'idle' });
    await reading;
    ds.suppressRecoveryCard = undefined;
    ds.currentTurnId = 'om_followup';
    ds.lastScreenStatus = 'working';
    finishRead();
    await vi.waitFor(() => expect(sim.patches).toEqual([
      { messageId, content: expect.stringMatching(/未完成|Incomplete/) },
    ]));
    expect(sim.patches[0].content).toContain('Original welcome message');
    expect(sim.patches[0].content).not.toContain('New welcome message');
    expect(sim.wireAttempts).toHaveLength(1);
  });

  it.each([false, true])('recovers a closed join card after terminal PATCH failure (late receipt=%s)', async lateReceipt => {
    vi.useFakeTimers();
    try {
      const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      const turnId = 'join_close_patch_failure';
      ds.groupJoinStatusCard = { turnId };
      ds.currentTurnId = turnId;
      const { promise, resolve } = Promise.withResolvers<void>();
      mocks.create.mockImplementationOnce(async req => {
        const result = await sim.handlePost('create', req.data.receive_id, req.data);
        if (lateReceipt) await promise;
        return result;
      });
      publishGroupJoinStatus(ds, turnId);
      await vi.advanceTimersByTimeAsync(0);
      const messageId = sim.liveMessages()[0]!.messageId;
      expect(ds.session.pendingGroupJoinStatusCard?.messageId).toBe(lateReceipt ? undefined : messageId);

      sim.nextPatchMode = () => '500_fail';
      await closeSession(ds.session.sessionId, { explicitClose: true, userClosed: true, awaitWorkerExit: false });
      worker.killed = true;
      worker.emit('exit', null, 'SIGTERM');
      resolve();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(sim.byId.get(messageId)?.content).toMatch(/进行中|In progress/);
      expect(sessionStore.getSessionFresh(ds.session.sessionId)).toMatchObject({
        status: 'closed',
        pendingGroupJoinStatusCard: { turnId, messageId, outcome: 'incomplete' },
      });

      // No active-session object is registered for this closed row. Recovery is
      // driven solely by the durable store after the provider is healthy again.
      activeSessions.clear();
      sim.nextPatchMode = () => 'ok';
      await reconcileRestoredStreamingCardStatus(APP);
      await vi.advanceTimersByTimeAsync(0);
      expect(sim.patches).toEqual([{ messageId, content: expect.stringMatching(/未完成|Incomplete/) }]);
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])('settles an already-public join card after switching to private replies (first PATCH fails=%s)', async firstPatchFails => {
    const ds = makeDs({ scope: 'thread' });
    const turnId = ROOT;
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    publishGroupJoinStatus(ds, turnId);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    const messageId = sim.liveMessages()[0]!.messageId;
    const { writeRoleReplyPrivately } = await import('../src/core/role-resolver.js');
    writeRoleReplyPrivately(APP, CHAT, true);
    if (firstPatchFails) sim.nextPatchMode = () => '500_fail';

    await settleGroupJoinStatus(ds, turnId, 'completed');
    if (firstPatchFails) {
      expect(mocks.patch).toHaveBeenCalledOnce();
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard)
        .toMatchObject({ turnId, messageId, outcome: 'completed' });
      sim.nextPatchMode = () => 'ok';
      const stored = sessionStore.getSessionFresh(ds.session.sessionId)!;
      const restored = { ...ds, session: stored, worker: null, currentTurnId: undefined,
        groupJoinStatusCard: undefined, suppressRecoveryCard: true } as DaemonSession;
      activeSessions.clear();
      activeSessions.set(activeSessionKey(restored), restored);
      await reconcileRestoredStreamingCardStatus(APP);
    }
    expect(sim.patches).toEqual([{ messageId, content: expect.stringMatching(/已完成|Completed/) }]);
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toBeUndefined();
  });

  it.each([false, true])('marks the join card incomplete on explicit close (late receipt=%s)', async lateReceipt => {
    vi.useFakeTimers();
    try {
      const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      const turnId = 'join_opening';
      ds.groupJoinStatusCard = { turnId };
      ds.currentTurnId = turnId;
      const { promise, resolve } = Promise.withResolvers<void>();
      mocks.create.mockImplementationOnce(async req => {
        const result = await sim.handlePost('create', req.data.receive_id, req.data);
        if (lateReceipt) await promise;
        return result;
      });
      publishGroupJoinStatus(ds, turnId);
      await vi.advanceTimersByTimeAsync(0);
      expect(sim.liveMessages()).toHaveLength(1);
      const messageId = sim.liveMessages()[0]!.messageId;
      expect(ds.session.pendingGroupJoinStatusCard?.messageId).toBe(lateReceipt ? undefined : messageId);

      await closeSession(ds.session.sessionId, { explicitClose: true, userClosed: true, awaitWorkerExit: false });
      worker.killed = true;
      worker.emit('exit', null, 'SIGTERM');
      resolve();
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(sim.patches).toEqual([{ messageId, content: expect.stringMatching(/未完成|Incomplete/) }]);
      const saved = sessionStore.getSessionFresh(ds.session.sessionId)!;
      expect(saved.status).toBe('closed');
      expect(saved.pendingGroupJoinStatusCard).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('marks an unfinished join card incomplete only on exit of its current worker', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_opening';
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    const predecessor = createFakeWorker();
    ds.worker = predecessor as any;
    setupWorkerHandlers(ds, predecessor as any, undefined, 1);
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    setupWorkerHandlers(ds, worker as any, undefined, 2);
    worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId });
    publishGroupJoinStatus(ds, turnId);
    await flush();
    expect(sim.liveMessages()).toHaveLength(1);
    predecessor.emit('exit', 1, null);
    await flush();
    expect(sim.patches).toHaveLength(0);
    worker.emit('exit', 1, null);
    await flush();
    expect(sim.patches).toEqual([{ messageId: sim.liveMessages()[0].messageId, content: expect.stringMatching(/未完成|Incomplete/) }]);
    await settleGroupJoinStatus(ds, turnId, 'completed');
    expect(sim.patches).toHaveLength(1);
  });

  it('retains the first in-memory completed outcome when its SQLite write and PATCH fail before worker exit', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_outcome_write_failure';
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId });
    publishGroupJoinStatus(ds, turnId);
    await vi.waitFor(() => expect(ds.session.pendingGroupJoinStatusCard?.messageId).toBe(sim.liveMessages()[0]?.messageId));
    let injected = 0;
    sessionStore.__testOnly_setBeforeRowPersist(sessionId => {
      if (sessionId === ds.session.sessionId && ds.session.pendingGroupJoinStatusCard?.outcome === 'completed' && injected === 0) {
        injected += 1;
        throw new Error('injected SQLITE_IOERR on completed outcome');
      }
    });
    sim.nextPatchMode = () => '500_fail';

    await settleGroupJoinStatus(ds, turnId, 'completed');
    expect(injected).toBe(1);
    // Without a durable outcome the daemon does not attempt a terminal PATCH.
    expect(mocks.patch).not.toHaveBeenCalled();
    worker.killed = true;
    worker.emit('exit', 1, null);
    await flush();
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard)
      .toMatchObject({ turnId, outcome: 'completed' });

    sessionStore.__testOnly_setBeforeRowPersist(undefined);
    sim.nextPatchMode = () => 'ok';
    const stored = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const restored = { ...ds, session: stored, worker: null, currentTurnId: undefined,
      groupJoinStatusCard: undefined, suppressRecoveryCard: true } as DaemonSession;
    activeSessions.clear();
    activeSessions.set(activeSessionKey(restored), restored);
    await reconcileRestoredStreamingCardStatus(APP);
    expect(sim.patches).toEqual([{
      messageId: sim.liveMessages()[0]!.messageId, content: expect.stringMatching(/已完成|Completed/),
    }]);
  });

  it('does not let worker exit downgrade a persisted completed outcome after PATCH failure', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_completed_before_exit';
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId });
    publishGroupJoinStatus(ds, turnId);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    const messageId = sim.liveMessages()[0]!.messageId;

    sim.nextPatchMode = () => '500_fail';
    await settleGroupJoinStatus(ds, turnId, 'completed');
    worker.killed = true;
    worker.emit('exit', 1, null);
    await flush();
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard)
      .toMatchObject({ turnId, messageId, outcome: 'completed' });

    sim.nextPatchMode = () => 'ok';
    const stored = sessionStore.getSessionFresh(ds.session.sessionId)!;
    const restored = { ...ds, session: stored, worker: null, currentTurnId: undefined,
      groupJoinStatusCard: undefined, suppressRecoveryCard: true } as DaemonSession;
    activeSessions.clear();
    activeSessions.set(activeSessionKey(restored), restored);
    await reconcileRestoredStreamingCardStatus(APP);
    expect(sim.patches).toEqual([{ messageId, content: expect.stringMatching(/已完成|Completed/) }]);
  });

  it('clears a confirmed terminal intent even when persisting its messageId failed', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_message_id_write_failure';
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    publishGroupJoinStatus(ds, turnId);
    let injected = 0;
    sessionStore.__testOnly_setBeforeRowPersist(sessionId => {
      if (sessionId === ds.session.sessionId && ds.session.pendingGroupJoinStatusCard?.messageId && injected === 0) {
        injected += 1;
        throw new Error('injected SQLITE_IOERR on messageId');
      }
    });

    await settleGroupJoinStatus(ds, turnId, 'completed');
    expect(injected).toBe(1);
    expect(sim.wireAttempts).toHaveLength(1);
    expect(sim.patches).toHaveLength(1);
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toBeUndefined();

    await reconcileRestoredStreamingCardStatus(APP);
    expect(sim.wireAttempts).toHaveLength(1);
    expect(sim.patches).toHaveLength(1);
  });

  it.each(['active', 'closed'] as const)('autonomously retries a transient terminal PATCH for %s sessions', async lifecycle => {
    vi.useFakeTimers();
    try {
      const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
      const turnId = `join_autonomous_${lifecycle}`;
      ds.groupJoinStatusCard = { turnId };
      ds.currentTurnId = turnId;
      publishGroupJoinStatus(ds, turnId);
      await vi.advanceTimersByTimeAsync(0);
      const messageId = sim.liveMessages()[0]!.messageId;
      let patchAttempts = 0;
      sim.nextPatchMode = () => ++patchAttempts === 1 ? '500_fail' : 'ok';

      if (lifecycle === 'active') {
        await settleGroupJoinStatus(ds, turnId, 'completed');
      } else {
        await closeSession(ds.session.sessionId, { explicitClose: true, userClosed: true, awaitWorkerExit: false });
      }
      expect(mocks.patch).toHaveBeenCalledOnce();
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toMatchObject({
        turnId, messageId, outcome: lifecycle === 'active' ? 'completed' : 'incomplete',
      });

      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.patch).toHaveBeenCalledTimes(2);
      expect(sim.patches).toEqual([{
        messageId, content: expect.stringMatching(lifecycle === 'active' ? /已完成|Completed/ : /未完成|Incomplete/),
      }]);
      expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('startup closed-session scan recovers a lingering join receipt whose close PATCH never confirmed', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_closed_scan_probe';
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    publishGroupJoinStatus(ds, turnId);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    const messageId = sim.liveMessages()[0]!.messageId;
    // Close-time terminal PATCH failed: persist a closed session + receipt and
    // drop the in-memory card. Closed sessions are absent from the active
    // registry, so only reconcileClosedGroupJoinStatusCards can recover them.
    ds.session.status = 'closed';
    ds.session.closedAt = new Date().toISOString();
    ds.session.pendingGroupJoinStatusCard = {
      turnId, messageId, uuid: ds.groupJoinStatusCard!.uuid, outcome: 'incomplete',
    };
    sessionStore.updateSession(ds.session);
    ds.groupJoinStatusCard = undefined;
    activeSessions.clear();

    await reconcileRestoredStreamingCardStatus(APP);
    await vi.waitFor(() => expect(sim.patches).toEqual([
      { messageId, content: expect.stringMatching(/未完成|Incomplete/) },
    ]));
    expect(sessionStore.getSessionFresh(ds.session.sessionId)?.pendingGroupJoinStatusCard).toBeUndefined();
  });

  it('releases a failed PATCH settlement so a live lifecycle retry can confirm it', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_live_patch_retry';
    ds.groupJoinStatusCard = { turnId };
    ds.currentTurnId = turnId;
    publishGroupJoinStatus(ds, turnId);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    const messageId = sim.liveMessages()[0]!.messageId;

    sim.nextPatchMode = () => '500_fail';
    await settleGroupJoinStatus(ds, turnId, 'completed');
    expect(ds.groupJoinStatusCard?.settled).toBeUndefined();
    expect(ds.session.pendingGroupJoinStatusCard).toMatchObject({ messageId, outcome: 'completed' });

    sim.nextPatchMode = () => 'ok';
    await settleGroupJoinStatus(ds, turnId, 'completed');
    expect(sim.patches).toEqual([{ messageId, content: expect.stringMatching(/已完成|Completed/) }]);
    expect(ds.groupJoinStatusCard?.settled).toBe(true);
    expect(ds.session.pendingGroupJoinStatusCard).toBeUndefined();
  });

  it('terminal gate settles the join card only for the current generation and maps non-completed to incomplete', async () => {
    const ds = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId = 'join_terminal_gate';
    ds.session.workerGeneration = 1;
    ds.groupJoinStatusCard = { turnId };
    publishGroupJoinStatus(ds, turnId);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(1));
    const messageId = sim.liveMessages()[0]!.messageId;

    // A stale worker generation must not settle the card.
    settleGroupJoinStatusForTerminal(ds, turnId, 'completed', 0);
    await flush(4);
    expect(sim.patches).toHaveLength(0);

    // Current generation + completed -> green completion patch.
    settleGroupJoinStatusForTerminal(ds, turnId, 'completed', 1);
    await vi.waitFor(() => expect(sim.patches).toHaveLength(1));
    expect(sim.patches[0]).toMatchObject({ messageId, content: expect.stringMatching(/已完成|Completed/) });

    // A fresh unsettled card on the current generation maps failure to grey.
    const ds2 = makeDs({ scope: 'chat', rootMessageId: CHAT });
    const turnId2 = 'join_terminal_gate_failed';
    ds2.session.workerGeneration = 3;
    ds2.groupJoinStatusCard = { turnId: turnId2 };
    publishGroupJoinStatus(ds2, turnId2);
    await vi.waitFor(() => expect(sim.liveMessages()).toHaveLength(2));
    const messageId2 = sim.liveMessages()[1]!.messageId;
    settleGroupJoinStatusForTerminal(ds2, turnId2, 'failed', 3);
    await vi.waitFor(() => expect(sim.patches).toHaveLength(2));
    expect(sim.patches[1]).toMatchObject({ messageId: messageId2, content: expect.stringMatching(/未完成|Incomplete/) });
  });

  it('reuses one per-turn uuid and card_nonce across postTurnStartingCard and 3 screen_update retries under HTTP 500 code=2200, reconciles stale body via PATCH, and rotates/recalls on next turn', async () => {
    const ds = makeDs({ scope: 'thread' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    // Turn 1 succeeds normally -> M0
    ds.currentTurnId = 'om_turn_1';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_1';
    ds.streamCardTurnGeneration = 1;
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_1')).toBe(true);
    const turn1CardId = ds.streamCardId!;
    const turn1Uuid = sim.wireAttempts[0].uuid;
    expect(turn1Uuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
    expect(turn1Uuid.length).toBeLessThanOrEqual(FEISHU_UUID_MAX_LEN);
    expect(sim.liveMessages()).toHaveLength(1);

    // Begin Turn 2: park Turn 1's card, bump generation, set pending -> HTTP 500 code=2200 AFTER Feishu commits!
    parkStreamCard(ds);
    ds.currentTurnId = 'om_turn_2';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_2';
    ds.streamCardTurnGeneration = 2;
    invalidateTurnStreamingCardPostSlot(ds);

    // First 3 outer POST rounds (postTurnStartingCard + 2 screen_updates) fail with 500 code=2200 after server-side commit.
    // The 4th outer round (3rd screen_update, status='idle') recovers with HTTP 200 dedup!
    let outage = true;
    sim.nextPostMode = () => (outage ? '500_commit' : 'ok');

    // Attempt 1 (outer): postTurnStartingCard ('starting') -> lands M1 on Feishu, returns 500
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_2')).toBe(false);
    expect(ds.streamCardId).toBe(turn1CardId);
    expect(ds.streamCardPending).toBe(true);
    expect(ds.streamCardPendingTurnId).toBe('om_turn_2');

    // Attempt 2 (outer): screen_update #1 ('working') -> fails 500, must keep streamCardPending=true!
    worker.emit('message', { type: 'screen_update', content: 'working 1', status: 'working', turnId: 'om_turn_1' });
    await flush();
    expect(ds.streamCardPending).toBe(true);
    expect(ds.streamCardPendingTurnId).toBe('om_turn_2');
    expect(ds.streamCardId).toBe(turn1CardId);

    // Attempt 3 (outer): screen_update #2 ('working') -> fails 500
    worker.emit('message', { type: 'screen_update', content: 'working 2', status: 'working', turnId: 'om_turn_2' });
    await flush();
    expect(ds.streamCardPending).toBe(true);
    expect(ds.streamCardPendingTurnId).toBe('om_turn_2');

    // Feishu recovers! Attempt 4 (outer): screen_update #3 ('idle') succeeds via UUID dedup returning M1!
    // Also simulate the immediate reconciliation PATCH targeting M1 failing ONCE (tail of outage),
    // then succeeding on the next frame via cardNeedsStartingExitRetry!
    const committedTurn2Id = sim.wireAttempts[1].messageId!;
    let m1PatchFailures = 1;
    sim.nextPatchMode = messageId => (messageId === committedTurn2Id && m1PatchFailures-- > 0 ? '500_fail' : 'ok');
    outage = false;

    worker.emit('message', { type: 'screen_update', content: 'done', status: 'idle', turnId: 'om_turn_2' });
    await flush();

    // Every single Turn 2 wire attempt across postTurnStartingCard + 3 screen_updates carried the EXACT same uuid & card_nonce!
    const turn2Attempts = sim.wireAttempts.slice(1);
    expect(turn2Attempts.length).toBeGreaterThanOrEqual(4);
    const turn2Uuid = turn2Attempts[0].uuid;
    const turn2Nonce = turn2Attempts[0].cardNonce;
    expect(turn2Uuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
    expect(turn2Uuid).not.toBe(turn1Uuid);
    expect(turn2Nonce).toBeTruthy();
    for (const attempt of turn2Attempts) {
      expect(attempt.uuid).toBe(turn2Uuid);
      expect(attempt.cardNonce).toBe(turn2Nonce);
      expect(attempt.endpoint).toBe('reply');
      expect(attempt.replyInThread).toBe(true);
    }

    // Feishu ONLY created ONE card for Turn 2 (M1) — zero orphan cards! And Turn 1's M0 was recalled!
    const turn2CardId = ds.streamCardId!;
    expect(turn2CardId).toBe(turn2Attempts[0].messageId);
    expect(ds.streamCardNonce).toBe(turn2Nonce);
    expect(ds.streamCardPending).toBe(false);
    expect(sim.deletes).toContain(turn1CardId);
    expect(sim.liveMessages().map(m => m.messageId)).toEqual([turn2CardId]);

    // Because the first reconciliation PATCH failed, Feishu's M1 is still showing 'starting' —
    // and conservative visibleStreamingCardStatus seeding ensures the next idle frame retries the exit PATCH!
    expect(extractCardTemplate(sim.byId.get(turn2CardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.starting);
    worker.emit('message', { type: 'screen_update', content: 'done', status: 'idle', turnId: 'om_turn_2' });
    await flush();
    expect(extractCardTemplate(sim.byId.get(turn2CardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);

    // Begin Turn 3 -> must rotate to a brand-new UUID, post M2, and recall M1!
    parkStreamCard(ds);
    ds.currentTurnId = 'om_turn_3';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_3';
    ds.streamCardTurnGeneration = 3;
    invalidateTurnStreamingCardPostSlot(ds);

    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_3')).toBe(true);
    await flush();
    const turn3Attempt = sim.wireAttempts.at(-1)!;
    expect(turn3Attempt.uuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
    expect(turn3Attempt.uuid).not.toBe(turn2Uuid);
    expect(sim.deletes).toContain(turn2CardId);
    expect(sim.liveMessages().map(m => m.messageId)).toEqual([ds.streamCardId]);
  });

  it('immediately reconciles stale deduped body on recovery PATCH without waiting for another screen_update', async () => {
    const ds = makeDs({ scope: 'thread' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    ds.currentTurnId = 'om_turn_a';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_a';
    ds.streamCardTurnGeneration = 1;

    let outage = true;
    sim.nextPostMode = () => (outage ? '500_commit' : 'ok');
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_a')).toBe(false);

    outage = false;
    worker.emit('message', { type: 'screen_update', content: 'finished', status: 'idle', turnId: 'om_turn_a' });
    await flush();

    const cardId = ds.streamCardId!;
    expect(sim.liveMessages().map(m => m.messageId)).toEqual([cardId]);
    // Attempt 1 committed 'starting', Attempt 2 deduped with 'idle' -> immediate PATCH updated Feishu card to 'idle'!
    expect(sim.patches.some(p => p.messageId === cardId)).toBe(true);
    expect(extractCardTemplate(sim.byId.get(cardId)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.idle);
  });

  it('suppresses case ready static fallback on HTTP 500 code=2200 so untagged screen_update dedups, while preserving fallback with distinct sc_f_ uuid on deterministic 400', async () => {
    // Subcase A: HTTP 500 code=2200 on case 'ready' -> NO static fallback; subsequent untagged PTY screen_update reuses ready's uuid & nonce
    const dsA = makeDs({ scope: 'thread', rootMessageId: 'om_root_ready_a' });
    const workerA = createFakeWorker();
    dsA.worker = workerA as any;
    dsA.workerReady = false;
    dsA.workerGeneration = 1;
    setupWorkerHandlers(dsA, workerA as any, undefined, 1);

    let outageA = true;
    sim.nextPostMode = () => (outageA ? '500_commit' : 'ok');

    workerA.emit('message', { type: 'ready', port: 9101, token: 'tok_a', turnId: 'om_ready_turn_a' });
    await flush();

    // Only the streaming card attempts ran — NO static fallback card was created!
    expect(dsA.streamCardId).toBeUndefined();
    expect(sim.byId.size).toBe(1);
    const readyUuid = sim.wireAttempts[0].uuid;
    const readyNonce = sim.wireAttempts[0].cardNonce;
    expect(readyUuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
    expect(sim.wireAttempts.every(a => a.uuid === readyUuid)).toBe(true);

    // Recover on untagged PTY screen_update (turnId omitted) -> reuses ready's exact uuid & nonce!
    outageA = false;
    workerA.emit('message', { type: 'screen_update', content: 'running', status: 'working' });
    await flush();

    expect(sim.byId.size).toBe(1);
    expect(dsA.streamCardId).toBe(sim.wireAttempts[0].messageId);
    expect(dsA.streamCardNonce).toBe(readyNonce);
    expect(sim.wireAttempts.at(-1)!.uuid).toBe(readyUuid);
    expect(extractCardTemplate(sim.byId.get(dsA.streamCardId!)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.working);

    // Subcase B: deterministic HTTP 400 on case 'ready' -> fires static fallback with distinct sc_f_ uuid
    const attemptsBeforeB = sim.wireAttempts.length;
    const dsB = makeDs({ scope: 'thread', rootMessageId: 'om_root_ready_b' });
    const workerB = createFakeWorker();
    dsB.worker = workerB as any;
    dsB.workerReady = false;
    dsB.workerGeneration = 1;
    setupWorkerHandlers(dsB, workerB as any, undefined, 1);

    let firstAttempt = true;
    sim.nextPostMode = () => {
      if (firstAttempt) {
        firstAttempt = false;
        return '400_fail';
      }
      return 'ok';
    };
    workerB.emit('message', { type: 'ready', port: 9102, token: 'tok_b', turnId: 'om_ready_turn_b' });
    await flush();

    const bAttempts = sim.wireAttempts.slice(attemptsBeforeB);
    expect(bAttempts).toHaveLength(2);
    expect(bAttempts[0].uuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
    expect(bAttempts[1].uuid).toMatch(/^sc_f_[0-9a-f]{32}$/);
    expect(bAttempts[1].uuid).not.toBe(bAttempts[0].uuid);
  });

  it('keeps one static ready card after an unknown fallback commit and rotates on the next turn', async () => {
    const ds = makeDs({ scope: 'thread', rootMessageId: 'om_fallback' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    let recovered = false;
    sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : recovered ? 'ok' : '500_commit';
    const ready = (turnId?: string) => worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId });
    ready();
    await flush();
    const firstId = sim.wireAttempts.find(a => a.uuid.startsWith('sc_f_'))?.messageId;
    expect(firstId).toBeTruthy();
    recovered = true;
    ready('om_first');
    await flush();
    const staticAttempts = () => sim.wireAttempts.filter(a => a.uuid.startsWith('sc_f_'));
    expect(staticAttempts().at(-1)).toMatchObject({ outcome: 'dedup_ok', messageId: firstId });
    expect(sim.byId.size).toBe(1);
    // Once om_first is learned, a conflicting nonempty ID must rotate even if
    // the producer has not yet advanced the generation.
    ready('om_second');
    await flush();
    expect(staticAttempts().at(-1)).toMatchObject({ outcome: 'ok' });
    expect(sim.byId.size).toBe(2);
  });

  it.each(['ready', 'screen_update', 'starting'] as const)('promotes the unknown static receipt through %s without duplicating the card', async (entry) => {
    const ds = makeDs({ rootMessageId: 'om_promote_static' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : '500_commit';
    const ready = () => worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: 'om_first' });
    ready();
    await flush();
    const staticCard = sim.wireAttempts.find(attempt => attempt.uuid.startsWith('sc_f_'))!;
    expect(staticCard.messageId).toBeTruthy();
    sim.nextPostMode = () => 'ok';
    if (entry === 'ready') ready();
    if (entry === 'screen_update') worker.emit('message', { type: 'screen_update', content: 'hello', status: 'working', turnId: 'om_first' });
    if (entry === 'starting') {
      ds.streamCardPending = true;
      ds.streamCardPendingTurnId = 'om_first';
      await postTurnStartingCard(ds, sessionReply, 'om_first');
    }
    await flush();
    expect(sim.byId.size).toBe(1);
    expect(ds.streamCardId).toBe(staticCard.messageId);
    expect(sim.wireAttempts.at(-1)).toMatchObject({ uuid: staticCard.uuid, outcome: 'dedup_ok' });
    expect(extractCardNonce(sim.byId.get(ds.streamCardId!)!.content)).toBe(ds.streamCardNonce);
    expect(ds.streamCardNonce).toBeTruthy();
    expect(sim.deletes).toEqual([]);
  });

  it('coalesces concurrent ready and preserves the static delivery promoted before its first receipt', async () => {
    const ds = makeDs({ rootMessageId: 'om_slow_static' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    let release!: () => void;
    const pendingReceipt = new Promise<void>(resolve => { release = resolve; });
    let arrived!: () => void;
    const staticEntered = new Promise<void>(resolve => { arrived = resolve; });
    sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
    mocks.reply.mockImplementation(async (req: any) => {
      const response = await sim.handlePost('reply', req.path.message_id, req.data);
      if (!extractCardNonce(req.data.content)) { arrived(); await pendingReceipt; }
      return response;
    });
    const ready = () => worker.emit('message', { type: 'ready', port: 9120, token: 'tok' });
    ready();
    await staticEntered;
    ready();
    await flush();
    expect(sim.wireAttempts).toHaveLength(2);
    sim.nextPostMode = () => 'ok';
    worker.emit('message', { type: 'screen_update', content: 'live', status: 'working' });
    await flush();
    const id = ds.streamCardId;
    expect(id).toBe(sim.wireAttempts[1].messageId);
    release();
    await flush();
    expect(sim.liveMessages().map(message => message.messageId)).toEqual([id]);
    expect(sim.deletes).toEqual([]);
    expect(extractCardNonce(sim.byId.get(id!)!.content)).toBe(ds.streamCardNonce);
  });

  it('promotes an acknowledged static ID after the server expires its UUID cache', async () => {
    const ds = makeDs({ rootMessageId: 'om_expired_uuid' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
    const ready = () => worker.emit('message', { type: 'ready', port: 9120, token: 'tok' });
    ready();
    await flush();
    const id = sim.wireAttempts.at(-1)!.messageId!;
    sim.byUuid.clear();
    sim.nextPostMode = () => 'ok';
    ready();
    await flush();
    expect(ds.streamCardId).toBe(id);
    expect(sim.wireAttempts).toHaveLength(2);
    expect(extractCardNonce(sim.byId.get(id)!.content)).toBe(ds.streamCardNonce);
  });

  it.each(['withdrawn', 'expired'] as const)('releases the acknowledged fallback if promotion finds it %s', async reason => {
    const ds = makeDs({ rootMessageId: 'om_uneditable_static' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    const ready = () => worker.emit('message', { type: 'ready', port: 9120, token: 'tok' });
    sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
    ready();
    await flush();
    const fallback = sim.wireAttempts.at(-1)!;
    sim.nextPatchMode = () => reason;
    sim.nextPostMode = () => 'ok';
    ready();
    await flush();
    expect(ds.streamCardId).toBeUndefined();
    expect(sim.wireAttempts).toHaveLength(2);
    sim.nextPatchMode = () => 'ok';
    worker.emit('message', { type: 'screen_update', content: 'resumed', status: 'working' });
    await flush();
    const successor = sim.wireAttempts.at(-1)!;
    expect(successor.uuid).not.toBe(fallback.uuid);
    expect(successor.messageId).not.toBe(fallback.messageId);
    expect(ds.streamCardId).toBe(successor.messageId);
  });

  it.each(['turn', 'target'] as const)('isolates a superseding %s from late static delivery', async boundary => {
    const ds = makeDs({ scope: 'chat', rootMessageId: 'om_switch' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    setupWorkerHandlers(ds, worker as any, undefined, 1);
    let release!: () => void;
    const pendingReceipt = new Promise<void>(resolve => { release = resolve; });
    let arrived!: () => void;
    const staticEntered = new Promise<void>(resolve => { arrived = resolve; });
    mocks.reply.mockImplementation(async (req: any) => {
      const response = await sim.handlePost('reply', req.path.message_id, req.data);
      if (!extractCardNonce(req.data.content)) { arrived(); await pendingReceipt; }
      return response;
    });
    const ready = (turnId: string) => worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId });
    ds.currentReplyTarget = { mode: 'thread', turnId: 'om_a', rootMessageId: 'om_a' };
    ds.session.currentReplyTarget = ds.currentReplyTarget;
    sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
    ready('om_a');
    await staticEntered;
    const old = sim.wireAttempts.at(-1)!;
    if (boundary === 'target') {
      ds.currentReplyTarget = { mode: 'thread', turnId: 'om_b', rootMessageId: 'om_b' };
      ds.session.currentReplyTarget = ds.currentReplyTarget;
    } else {
      ds.streamCardTurnGeneration!++;
    }
    sim.nextPostMode = () => 'ok';
    ready(boundary === 'target' ? 'om_b' : 'om_a');
    await flush();
    const fresh = sim.wireAttempts.at(-1)!;
    expect(fresh.uuid).not.toBe(old.uuid);
    expect(ds.streamCardId).toBe(fresh.messageId);
    release();
    await flush();
    expect(sim.deletes).toEqual([old.messageId]);
    expect(sim.liveMessages().map(message => message.messageId)).toEqual([fresh.messageId]);
  });

  describe('ready fallback adversarial orderings', () => {
    type PendingStaticPost = {
      req: any;
      resolve: (value: any) => void;
      reject: (reason: any) => void;
    };

    async function setupSuccessorFallbacks(rootMessageId: string): Promise<{
      ds: DaemonSession;
      successor: ReturnType<typeof createFakeWorker>;
      posts: PendingStaticPost[];
      turnId: string;
    }> {
      const ds = makeDs({ rootMessageId });
      const predecessor = createFakeWorker();
      ds.worker = predecessor as any;
      setupWorkerHandlers(ds, predecessor as any, undefined, 1);
      const posts: PendingStaticPost[] = [];
      mocks.reply.mockImplementation((req: any) => {
        if (extractCardNonce(req.data.content)) return sim.handlePost('reply', req.path.message_id, req.data);
        return new Promise((resolve, reject) => { posts.push({ req, resolve, reject }); });
      });
      const turnId = `${rootMessageId}_turn`;
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
      predecessor.emit('message', { type: 'ready', port: 9120, token: 'old', turnId });
      await vi.waitFor(() => expect(posts).toHaveLength(1));

      predecessor.killed = true;
      predecessor.emit('exit', null, 'SIGTERM');
      const successor = createFakeWorker();
      const generation = ds.workerGeneration!;
      ds.worker = successor as any;
      ds.workerReady = false;
      setupWorkerHandlers(ds, successor as any, undefined, generation);
      successor.emit('message', { type: 'ready', port: 9121, token: 'new', turnId });
      await vi.waitFor(() => expect(posts).toHaveLength(2));
      return { ds, successor, posts, turnId };
    }

    async function settleStaticPost(post: PendingStaticPost, mode: 'ok' | '400_fail'): Promise<any> {
      sim.nextPostMode = () => mode;
      try {
        const response = await sim.handlePost('reply', post.req.path.message_id, post.req.data);
        post.resolve(response);
        return response;
      } catch (error) {
        post.reject(error);
        return undefined;
      }
    }

    it('retires a stale fallback before its delayed DELETE can be reused by a replacement worker', async () => {
      const ds = makeDs({ rootMessageId: 'om_delete_fence' });
      const predecessor = createFakeWorker();
      ds.worker = predecessor as any;
      setupWorkerHandlers(ds, predecessor as any, undefined, 1);
      const posts: PendingStaticPost[] = [];
      mocks.reply.mockImplementation((req: any) => {
        if (extractCardNonce(req.data.content)) return sim.handlePost('reply', req.path.message_id, req.data);
        return new Promise((resolve, reject) => { posts.push({ req, resolve, reject }); });
      });
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
      predecessor.emit('message', { type: 'ready', port: 9120, token: 'old', turnId: 'om_delete_turn' });
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      predecessor.killed = true;
      predecessor.emit('exit', null, 'SIGTERM');

      let releaseDelete!: () => void;
      const deleteGate = new Promise<void>(resolve => { releaseDelete = resolve; });
      let markDeleteEntered!: () => void;
      const deleteEntered = new Promise<void>(resolve => { markDeleteEntered = resolve; });
      mocks.delete.mockImplementation((req: any) => {
        markDeleteEntered();
        return deleteGate.then(() => sim.handleDelete(req.path.message_id));
      });
      const oldResponse = await settleStaticPost(posts[0], 'ok');
      const oldId = oldResponse.data.message_id as string;
      await deleteEntered;

      const successor = createFakeWorker();
      const generation = ds.workerGeneration!;
      ds.worker = successor as any;
      ds.workerReady = false;
      setupWorkerHandlers(ds, successor as any, undefined, generation);
      sim.nextPostMode = () => 'ok';
      successor.emit('message', { type: 'ready', port: 9121, token: 'new', turnId: 'om_delete_turn' });
      await flush();
      const currentId = ds.streamCardId!;
      expect(currentId).toBeTruthy();
      expect(currentId).not.toBe(oldId);
      expect(sim.byId.get(oldId)!.deleted).toBe(false);

      releaseDelete();
      await flush();
      expect(sim.deletes).toEqual([oldId]);
      expect(sim.liveMessages().map(message => message.messageId)).toEqual([currentId]);
      expect(ds.streamCardId).toBe(currentId);
    });

    it.each(['screen_update', 'starting'] as const)('orders static reconciliation before %s promotion', async entry => {
      const ds = makeDs({ rootMessageId: `om_patch_order_${entry}` });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : '500_commit';
      worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: 'om_patch_turn' });
      await flush();
      const id = sim.wireAttempts.at(-1)!.messageId!;
      expect(extractCardNonce(sim.byId.get(id)!.content)).toBeUndefined();

      ds.session.title = 'changed-static-body';
      let releaseStaticPatch!: () => void;
      const staticPatchGate = new Promise<void>(resolve => { releaseStaticPatch = resolve; });
      const applied: string[] = [];
      let staticPatchCount = 0;
      mocks.patch.mockImplementation(async (req: any) => {
        const nonce = extractCardNonce(req.data.content);
        if (!nonce && staticPatchCount++ === 0) await staticPatchGate;
        const result = await sim.handlePatch(req.path.message_id, req.data.content);
        applied.push(nonce ? 'streaming' : 'static');
        return result;
      });
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
      worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: 'om_patch_turn' });
      await vi.waitFor(() => expect(staticPatchCount).toBe(1));

      if (entry === 'screen_update') {
        worker.emit('message', { type: 'screen_update', content: 'live', status: 'working', turnId: 'om_patch_turn' });
      } else {
        ds.streamCardPending = true;
        ds.streamCardPendingTurnId = 'om_patch_turn';
        await postTurnStartingCard(ds, sessionReply, 'om_patch_turn');
      }
      await flush();
      expect(ds.streamCardId).toBe(id);
      releaseStaticPatch();
      await flush();

      expect(applied).toEqual(['static', 'streaming']);
      expect(sim.liveMessages().map(message => message.messageId)).toEqual([id]);
      expect(extractCardNonce(sim.byId.get(id)!.content)).toBe(ds.streamCardNonce);
    });

    it('hands an earlier successful receipt to a failing same-slot successor', async () => {
      const { ds, successor, posts, turnId } = await setupSuccessorFallbacks('om_receipt_old_first');
      const oldResponse = await settleStaticPost(posts[0], 'ok');
      const oldId = oldResponse.data.message_id as string;
      await flush();
      expect(sim.deletes).toEqual([]);

      await settleStaticPost(posts[1], '400_fail');
      await flush();
      expect(ds.streamCardId).toBeUndefined();
      const attemptsBeforeRecovery = sim.wireAttempts.length;
      sim.nextPostMode = () => 'ok';
      successor.emit('message', { type: 'ready', port: 9121, token: 'new', turnId });
      await flush();

      expect(sim.wireAttempts).toHaveLength(attemptsBeforeRecovery);
      expect(ds.streamCardId).toBe(oldId);
      expect(sim.liveMessages().map(message => message.messageId)).toEqual([oldId]);
      expect(extractCardNonce(sim.byId.get(oldId)!.content)).toBe(ds.streamCardNonce);
      expect(sim.deletes).toEqual([]);
    });

    it('keeps the successor receipt when its success settles before the predecessor receipt', async () => {
      const { ds, successor, posts, turnId } = await setupSuccessorFallbacks('om_receipt_new_first');
      const successorResponse = await settleStaticPost(posts[1], 'ok');
      const id = successorResponse.data.message_id as string;
      await flush();
      await settleStaticPost(posts[0], 'ok');
      await flush();

      expect(sim.deletes).toEqual([]);
      expect(sim.liveMessages().map(message => message.messageId)).toEqual([id]);
      const attemptsBeforeRecovery = sim.wireAttempts.length;
      successor.emit('message', { type: 'ready', port: 9121, token: 'new', turnId });
      await flush();
      expect(sim.wireAttempts).toHaveLength(attemptsBeforeRecovery);
      expect(ds.streamCardId).toBe(id);
      expect(extractCardNonce(sim.byId.get(id)!.content)).toBe(ds.streamCardNonce);
    });

    it('retries one coalesced ready after the shared fallback fails without landing', async () => {
      const ds = makeDs({ rootMessageId: 'om_coalesced_retry' });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      let streamingAttempts = 0;
      let rejectStatic!: (reason: any) => void;
      let markStaticEntered!: () => void;
      const staticEntered = new Promise<void>(resolve => { markStaticEntered = resolve; });
      let staticReq: any;
      mocks.reply.mockImplementation((req: any) => {
        if (extractCardNonce(req.data.content)) {
          streamingAttempts++;
          return sim.handlePost('reply', req.path.message_id, req.data);
        }
        staticReq = req;
        markStaticEntered();
        return new Promise((_resolve, reject) => { rejectStatic = reject; });
      });
      let failNextStatic = false;
      sim.nextPostMode = (_uuid, nonce) => {
        if (nonce) return streamingAttempts === 1 ? '400_fail' : 'ok';
        return failNextStatic ? '400_fail' : 'ok';
      };
      worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: 'om_coalesced_turn' });
      await staticEntered;
      worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: 'om_coalesced_turn' });
      await flush();
      expect(streamingAttempts).toBe(1);

      failNextStatic = true;
      try {
        await sim.handlePost('reply', staticReq.path.message_id, staticReq.data);
      } catch (error) {
        rejectStatic(error);
      }
      await flush();
      await flush();

      expect(streamingAttempts).toBe(2);
      expect(sim.liveMessages()).toHaveLength(1);
      expect(ds.streamCardId).toBe(sim.liveMessages()[0].messageId);
    });

    it('retries a coalesced ready when detached reconciliation fails before promotion', async () => {
      const ds = makeDs({ rootMessageId: 'om_coalesced_patch_failure' });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      const ready = () => worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: 'om_patch_retry_turn' });
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : '500_commit';
      ready();
      await flush();
      const id = sim.wireAttempts.at(-1)!.messageId!;

      ds.session.title = 'changed-before-failed-reconcile';
      let releasePatch!: () => void;
      const patchGate = new Promise<void>(resolve => { releasePatch = resolve; });
      let markPatchEntered!: () => void;
      const patchEntered = new Promise<void>(resolve => { markPatchEntered = resolve; });
      let patchCalls = 0;
      mocks.patch.mockImplementation(async (req: any) => {
        patchCalls++;
        if (patchCalls === 1) {
          markPatchEntered();
          await patchGate;
          throw makeAxios500Code2200();
        }
        return sim.handlePatch(req.path.message_id, req.data.content);
      });
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
      ready();
      await patchEntered;
      ready();
      await flush();
      expect(patchCalls).toBe(1);
      expect(ds.streamCardId).toBeUndefined();

      releasePatch();
      await flush();
      await flush();
      expect(patchCalls).toBeGreaterThan(1);
      expect(ds.streamCardId).toBe(id);
      expect(extractCardNonce(sim.byId.get(id)!.content)).toBe(ds.streamCardNonce);
      expect(sim.liveMessages().map(message => message.messageId)).toEqual([id]);
    });

    it('fences an old reply target when its static receipt settles before the successor', async () => {
      const ds = makeDs({ scope: 'chat', rootMessageId: 'om_target_reverse' });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      let release!: () => void;
      const pendingReceipt = new Promise<void>(resolve => { release = resolve; });
      let markStaticEntered!: () => void;
      const staticEntered = new Promise<void>(resolve => { markStaticEntered = resolve; });
      mocks.reply.mockImplementation(async (req: any) => {
        const response = await sim.handlePost('reply', req.path.message_id, req.data);
        if (!extractCardNonce(req.data.content)) { markStaticEntered(); await pendingReceipt; }
        return response;
      });
      const targetA = { mode: 'thread', turnId: 'om_target_a', rootMessageId: 'om_target_a' } as any;
      const targetB = { mode: 'thread', turnId: 'om_target_b', rootMessageId: 'om_target_b' } as any;
      ds.currentReplyTarget = targetA;
      ds.session.currentReplyTarget = targetA;
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
      worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: 'om_target_a' });
      await staticEntered;
      const old = sim.wireAttempts.at(-1)!;

      ds.currentReplyTarget = targetB;
      ds.session.currentReplyTarget = targetB;
      release();
      await flush();
      expect(sim.deletes).toEqual([old.messageId]);

      sim.nextPostMode = () => 'ok';
      worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId: 'om_target_b' });
      await flush();
      expect(ds.streamCardId).toBe(sim.wireAttempts.at(-1)!.messageId);
      expect(sim.liveMessages().map(message => message.messageId)).toEqual([ds.streamCardId]);
    });

    it.each(['turn', 'target', 'close'] as const)('settles a stale static receipt after reconciliation during %s', async boundary => {
      const ds = makeDs({ scope: 'chat', rootMessageId: `om_patch_intervention_${boundary}` });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      const targetA = { mode: 'thread', turnId: 'om_intervention_a', rootMessageId: 'om_intervention_a' } as any;
      const targetB = { mode: 'thread', turnId: 'om_intervention_b', rootMessageId: 'om_intervention_b' } as any;
      ds.currentReplyTarget = targetA;
      ds.session.currentReplyTarget = targetA;
      const ready = (turnId = 'om_intervention_a') => worker.emit('message', { type: 'ready', port: 9120, token: 'tok', turnId });
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : '500_commit';
      ready();
      await flush();
      const oldId = sim.wireAttempts.at(-1)!.messageId!;

      ds.session.title = 'changed-before-intervention';
      let releasePatch!: () => void;
      const patchGate = new Promise<void>(resolve => { releasePatch = resolve; });
      let markPatchEntered!: () => void;
      const patchEntered = new Promise<void>(resolve => { markPatchEntered = resolve; });
      mocks.patch.mockImplementation(async (req: any) => {
        markPatchEntered();
        await patchGate;
        return sim.handlePatch(req.path.message_id, req.data.content);
      });
      sim.nextPostMode = (_uuid, nonce) => nonce ? '400_fail' : 'ok';
      ready();
      await patchEntered;

      if (boundary === 'close') {
        const closing = closeSession(ds.session.sessionId);
        worker.killed = true;
        worker.emit('exit', null, 'SIGTERM');
        await closing;
      } else {
        if (boundary === 'target') {
          ds.currentReplyTarget = targetB;
          ds.session.currentReplyTarget = targetB;
        } else {
          ds.streamCardTurnGeneration!++;
        }
        sim.nextPostMode = () => 'ok';
        ready(boundary === 'target' ? 'om_intervention_b' : 'om_intervention_a');
        await flush();
        expect(ds.streamCardId).toBeTruthy();
        expect(ds.streamCardId).not.toBe(oldId);
      }
      releasePatch();
      await flush();

      expect(sim.deletes).toContain(oldId);
      if (boundary === 'close') {
        expect(ds.session.status).toBe('closed');
        expect(sim.liveMessages().map(message => message.messageId)).toEqual([]);
      } else {
        expect(sim.liveMessages().map(message => message.messageId)).toEqual([ds.streamCardId]);
      }
    });
  });

  it('propagates caller uuid through both sendMessage (plain chat-scope) and replyMessage (thread/quote) and rotates uuid when replyTargetKey changes', async () => {
    const ds = makeDs({ scope: 'chat', chatId: 'oc_plain_chat', rootMessageId: 'om_plain_seed' });
    ds.streamCardTurnGeneration = 1;

    // 1. Plain chat-scope -> sendMessage (im.v1.message.create) receives sc_t_ uuid
    ds.currentReplyTarget = undefined;
    ds.session.currentReplyTarget = undefined;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_plain_turn';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_plain_turn')).toBe(true);
    const plainAttempt = sim.wireAttempts.at(-1)!;
    expect(plainAttempt.endpoint).toBe('create');
    expect(plainAttempt.destination).toBe('oc_plain_chat');
    expect(plainAttempt.uuid).toMatch(/^sc_t_[0-9a-f]{32}$/);

    // 2. Chat-scope switched to thread target A -> replyMessage (reply_in_thread: true) receives distinct uuid
    ds.currentReplyTarget = { turnId: 'om_topic_a', rootMessageId: 'om_topic_a', mode: 'thread' };
    ds.session.currentReplyTarget = ds.currentReplyTarget;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_topic_a';
    // Deliberately keep same streamCardTurnGeneration to prove replyTargetKey alone rotates the slot!
    sim.nextPostMode = () => '500_commit';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_topic_a')).toBe(false);
    const topicAFailed = sim.wireAttempts.at(-1)!;
    expect(topicAFailed.endpoint).toBe('reply');
    expect(topicAFailed.destination).toBe('om_topic_a');
    expect(topicAFailed.replyInThread).toBe(true);
    expect(topicAFailed.uuid).not.toBe(plainAttempt.uuid);

    // 3. Switch replyTargetKey to thread target B under SAME turnGeneration -> MUST rotate uuid (never alias Topic A's card!)
    ds.currentReplyTarget = { turnId: 'om_topic_b', rootMessageId: 'om_topic_b', mode: 'thread' };
    ds.session.currentReplyTarget = ds.currentReplyTarget;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_topic_b';
    sim.nextPostMode = () => 'ok';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_topic_b')).toBe(true);
    const topicBSucceeded = sim.wireAttempts.at(-1)!;
    expect(topicBSucceeded.endpoint).toBe('reply');
    expect(topicBSucceeded.destination).toBe('om_topic_b');
    expect(topicBSucceeded.uuid).not.toBe(topicAFailed.uuid);
    expect(topicBSucceeded.messageId).not.toBe(topicAFailed.messageId);
  });

  it('gives manual /card unique sc_m_ uuids, dedups /card & legacy migration retries on 500, and preserves mid-flight beginNewTurn supersession', async () => {
    const ds = makeDs({ scope: 'thread' });
    ds.currentTurnId = 'om_turn_1';
    ds.streamCardTurnGeneration = 1;
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_1';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_1')).toBe(true);
    const turnUuid = sim.wireAttempts.at(-1)!.uuid;

    // Two consecutive successful /card calls must get distinct sc_m_ UUIDs (and neither equals turnUuid)
    expect(await postFreshStreamingCard(ds, sessionReply)).toBe(true);
    const manual1Uuid = sim.wireAttempts.at(-1)!.uuid;
    const manual1Id = ds.streamCardId!;
    expect(manual1Uuid).toMatch(/^sc_m_[0-9a-f]{32}$/);
    expect(manual1Uuid).not.toBe(turnUuid);

    expect(await postFreshStreamingCard(ds, sessionReply)).toBe(true);
    const manual2Uuid = sim.wireAttempts.at(-1)!.uuid;
    expect(manual2Uuid).toMatch(/^sc_m_[0-9a-f]{32}$/);
    expect(manual2Uuid).not.toBe(manual1Uuid);
    expect(ds.streamCardId).not.toBe(manual1Id);

    // /card failing with HTTP 500 code=2200 after commit -> retry /card reuses same sc_m_ uuid
    let failManual = true;
    sim.nextPostMode = () => (failManual ? '500_commit' : 'ok');
    const attemptsBeforeRetry = sim.wireAttempts.length;
    expect(await postFreshStreamingCard(ds, sessionReply)).toBe(false);
    failManual = false;
    expect(await postFreshStreamingCard(ds, sessionReply)).toBe(true);
    const retryAttempts = sim.wireAttempts.slice(attemptsBeforeRetry);
    expect(retryAttempts.length).toBeGreaterThanOrEqual(2);
    expect(retryAttempts[0].uuid).toMatch(/^sc_m_[0-9a-f]{32}$/);
    expect(retryAttempts.every(a => a.uuid === retryAttempts[0].uuid)).toBe(true);

    // Legacy migration (retireMessageId) failing with HTTP 500 -> retry reuses same sc_l_ uuid
    let failLegacy = true;
    sim.nextPostMode = () => (failLegacy ? '500_commit' : 'ok');
    const attemptsBeforeLegacy = sim.wireAttempts.length;
    expect(await postFreshStreamingCard(ds, sessionReply, { retireMessageId: 'om_legacy_card' })).toBe(false);
    failLegacy = false;
    expect(await postFreshStreamingCard(ds, sessionReply, { retireMessageId: 'om_legacy_card' })).toBe(true);
    const legacyAttempts = sim.wireAttempts.slice(attemptsBeforeLegacy);
    expect(legacyAttempts.length).toBeGreaterThanOrEqual(2);
    expect(legacyAttempts[0].uuid).toMatch(/^sc_l_[0-9a-f]{32}$/);
    expect(legacyAttempts.every(a => a.uuid === legacyAttempts[0].uuid)).toBe(true);

    // Mid-flight beginNewTurn while /card is awaiting Lark -> must NOT clear Turn 2's streamCardPending and must cascade Turn 2 card!
    let resolveInFlightManual!: () => void;
    const replyEntered = new Promise<void>(resolveEntered => {
      mocks.reply.mockImplementationOnce((req: any) => new Promise(resolve => {
        resolveInFlightManual = () => resolve(sim.handlePost('reply', req.path.message_id, req.data));
        resolveEntered();
      }));
    });
    const inFlight = postFreshStreamingCard(ds, sessionReply);
    expect(ds.streamCardId).toBe(CARD_POSTING_SENTINEL);
    await replyEntered;

    // Turn 2 arrives mid-/card
    ds.currentTurnId = 'om_turn_2';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_2';
    ds.streamCardTurnGeneration = 2;
    invalidateTurnStreamingCardPostSlot(ds);

    resolveInFlightManual();
    expect(await inFlight).toBe(true);
    await flush();

    // Turn 2's starting card was cascaded automatically with a fresh sc_t_ uuid!
    expect(ds.streamCardPending).toBe(false);
    expect(ds.streamCardPendingTurnId).toBeUndefined();
    const lastAttempt = sim.wireAttempts.at(-1)!;
    expect(lastAttempt.uuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
    expect(lastAttempt.messageId).toBe(ds.streamCardId);
  });

  it('handles MessageWithdrawnError, MessageUpdateExpiredError, and TopicSendError without sentinel leak or dead-card UUID loops', async () => {
    // 1. Live card PATCH returns 230011 (withdrawn) -> next screen_update creates a new card with a DIFFERENT uuid
    const ds = makeDs({ scope: 'thread' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    ds.currentTurnId = 'om_turn_w';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_w';
    ds.streamCardTurnGeneration = 1;
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_w')).toBe(true);
    const deadCardId = ds.streamCardId!;
    const firstUuid = sim.wireAttempts.at(-1)!.uuid;

    sim.nextPatchMode = () => 'withdrawn';
    scheduleCardPatch(ds, '{"patched":1}', 'om_turn_w');
    await flush();
    expect(ds.streamCardId).toBeUndefined();

    sim.nextPatchMode = () => 'ok';
    worker.emit('message', { type: 'screen_update', content: 'recreated', status: 'working', turnId: 'om_turn_w' });
    await flush();
    const recreatedAttempt = sim.wireAttempts.at(-1)!;
    expect(recreatedAttempt.uuid).not.toBe(firstUuid);
    expect(recreatedAttempt.messageId).not.toBe(deadCardId);
    expect(ds.streamCardId).toBe(recreatedAttempt.messageId);

    // 2. MessageWithdrawnError during screen_update POST with unsettled Codex App FIFO ->
    // closeWithdrawnSessionIfLedgerEmpty returns false, and sentinel MUST be cleared (never stuck at '__posting__')!
    const dsLedger = makeDs({ scope: 'thread', rootMessageId: 'om_withdrawn_root' });
    dsLedger.session.codexAppDispatchLedger = [{
      dispatchId: 'disp_1',
      turnId: 'om_turn_ledger',
      state: 'prepared',
      content: 'work',
    }] as any;
    const workerLedger = createFakeWorker();
    dsLedger.worker = workerLedger as any;
    dsLedger.workerGeneration = 1;
    setupWorkerHandlers(dsLedger, workerLedger as any, undefined, 1);

    sim.nextPostMode = () => 'withdrawn';
    workerLedger.emit('message', { type: 'screen_update', content: 'working', status: 'working', turnId: 'om_turn_ledger' });
    await flush();
    expect(closeSessionSpy).not.toHaveBeenCalled();
    expect(dsLedger.streamCardId).not.toBe(CARD_POSTING_SENTINEL);
    expect(dsLedger.streamCardId).toBeUndefined();
    const withdrawnUuid = sim.wireAttempts.at(-1)!.uuid;

    // Next attempt (after target recovers or changes) gets a fresh UUID and succeeds!
    sim.nextPostMode = () => 'ok';
    workerLedger.emit('message', { type: 'screen_update', content: 'recovered', status: 'working', turnId: 'om_turn_ledger' });
    await flush();
    const recoveredAttempt = sim.wireAttempts.at(-1)!;
    expect(recoveredAttempt.uuid).not.toBe(withdrawnUuid);
    expect(dsLedger.streamCardId).toBe(recoveredAttempt.messageId);

    // 3. TopicSendError('TOPIC_SEND_BLOCKED') under stop policy during ready POST ->
    // clears sentinel, suppresses static fallback, does not auto-close session!
    registerBot({
      larkAppId: APP,
      larkAppSecret: 'test-secret',
      cliId: 'claude-code',
      topicUnavailablePolicy: 'stop',
      replyCardMode: 'legacy',
    });
    const dsBlocked = makeDs({ scope: 'thread', rootMessageId: 'om_blocked_root' });
    sim.withdrawnTargets.add('om_blocked_root');
    const workerBlocked = createFakeWorker();
    dsBlocked.worker = workerBlocked as any;
    dsBlocked.workerReady = false;
    dsBlocked.workerGeneration = 1;
    setupWorkerHandlers(dsBlocked, workerBlocked as any, undefined, 1);

    const attemptsBeforeBlocked = sim.wireAttempts.length;
    workerBlocked.emit('message', { type: 'ready', port: 9103, token: 'tok_blk', turnId: 'om_turn_blk' });
    await flush();
    expect(dsBlocked.streamCardId).not.toBe(CARD_POSTING_SENTINEL);
    expect(dsBlocked.streamCardId).toBeUndefined();
    expect(closeSessionSpy).not.toHaveBeenCalled();
    // Pre-write topic guard blocked before hitting im.v1.message.reply — no static fallback POST either!
    expect(sim.wireAttempts.slice(attemptsBeforeBlocked)).toHaveLength(0);
  });

  it('retires consumed uuid before deleting a stale card after ownership loss so a later retry never dedups onto the deleted card', async () => {
    const ds = makeDs({ scope: 'thread' });
    ds.currentTurnId = 'om_turn_stale';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_stale';
    ds.streamCardTurnGeneration = 1;

    // Ownership flips to suspendedColdResume while POST is in flight -> POST resolves with M_stale,
    // daemon deletes M_stale and MUST retire U1 so the next retry uses U2 !== U1.
    mocks.reply.mockImplementationOnce(async (req: any) => {
      const res = await sim.handlePost('reply', req.path.message_id, req.data);
      ds.session.suspendedColdResume = true;
      return res;
    });

    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_stale')).toBe(false);
    await flush();
    const staleAttempt = sim.wireAttempts.at(-1)!;
    expect(sim.deletes).toContain(staleAttempt.messageId);

    // Resume ownership and retry same turn -> MUST mint fresh UUID and new messageId!
    ds.session.suspendedColdResume = false;
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_stale')).toBe(true);
    const retryAttempt = sim.wireAttempts.at(-1)!;
    expect(retryAttempt.uuid).not.toBe(staleAttempt.uuid);
    expect(retryAttempt.messageId).not.toBe(staleAttempt.messageId);
    expect(ds.streamCardId).toBe(retryAttempt.messageId);
  });

  it('sends stable sc_r_ uuid on reconcileResumedStreamingCard retries and isolates close+resume into a fresh DaemonSession', async () => {
    const ds = makeDs({ scope: 'thread', rootMessageId: 'om_resume_root' });
    ds.streamCardId = 'om_closed_card';
    ds.lastScreenStatus = 'idle';

    // Attempt 1 hits 500 after commit -> Attempt 2 retries with exact same sc_r_ uuid and succeeds
    let failResume = true;
    sim.nextPostMode = () => (failResume ? '500_commit' : 'ok');
    const postCard = (cardJson: string, uuid?: string) =>
      sessionReply('om_resume_root', cardJson, 'interactive', APP, undefined, uuid ? { uuid } : undefined);

    await expect(reconcileResumedStreamingCard(ds, 'om_closed_card', postCard)).rejects.toThrow();
    const firstResumeAttempt = sim.wireAttempts.at(-1)!;
    expect(firstResumeAttempt.uuid).toMatch(/^sc_r_[0-9a-f]{32}$/);

    failResume = false;
    // Change title between attempts so body diverges -> dedup commit triggers scheduleCardPatch
    ds.currentTurnTitle = 'updated-after-resume';
    const res = await reconcileResumedStreamingCard(ds, 'om_closed_card', postCard);
    await flush();

    expect(res).toEqual({ status: 'committed', reposted: true, messageId: firstResumeAttempt.messageId });
    const secondResumeAttempt = sim.wireAttempts.at(-1)!;
    expect(secondResumeAttempt.uuid).toBe(firstResumeAttempt.uuid);
    expect(sim.byId.size).toBe(1);
    expect(sim.deletes).toContain('om_closed_card');
    expect(sim.patches.some(p => p.messageId === firstResumeAttempt.messageId)).toBe(true);

    // Close session and reactivate into a fresh DaemonSession object with the SAME sessionId in the same process ->
    // MUST mint a distinct UUID (no cross-lifecycle collision within Feishu's 1h TTL).
    await closeSession(ds.session.sessionId);
    const reactivated = sessionStore.reactivateClosedSession(ds.session.sessionId);
    expect(reactivated.ok).toBe(true);
    if (!reactivated.ok) throw new Error('reactivateClosedSession failed');
    const reopened = {
      larkAppId: APP,
      chatId: CHAT,
      scope: 'thread',
      chatType: 'group',
      workingDir: dataDir,
      workerReady: true,
      displayMode: 'hidden',
      streamCardTurnGeneration: 1,
      streamCardPending: true,
      streamCardPendingTurnId: 'om_turn_1',
      session: reactivated.session,
    } as unknown as DaemonSession;
    activeSessions.set(activeSessionKey(reopened), reopened);
    activeSessionsCreated.push(reopened);

    expect(await postTurnStartingCard(reopened, sessionReply, 'om_turn_1')).toBe(true);
    const reopenedUuid = sim.wireAttempts.at(-1)!.uuid;
    expect(reopenedUuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
    expect(reopenedUuid).not.toBe(firstResumeAttempt.uuid);
  });

  it('retries a failed resume dedup reconciliation PATCH with the shared bounded backoff', async () => {
    vi.useFakeTimers();
    try {
      const ds = makeDs({ scope: 'thread', rootMessageId: 'om_resume_patch_retry_root' });
      ds.streamCardId = 'om_closed_card';
      ds.lastScreenStatus = 'idle';
      let failResume = true;
      sim.nextPostMode = () => (failResume ? '500_commit' : 'ok');
      const postCard = (cardJson: string, uuid?: string) =>
        sessionReply('om_resume_patch_retry_root', cardJson, 'interactive', APP, undefined, uuid ? { uuid } : undefined);
      await expect(reconcileResumedStreamingCard(ds, 'om_closed_card', postCard)).rejects.toThrow();

      failResume = false;
      ds.currentTurnTitle = 'updated-after-resume';
      sim.nextPatchMode = () => '500_fail';
      const committed = await reconcileResumedStreamingCard(ds, 'om_closed_card', postCard);
      expect(committed).toMatchObject({ status: 'committed', reposted: true });
      await vi.advanceTimersByTimeAsync(100);
      const failedPatchCalls = mocks.patch.mock.calls.length;
      expect(failedPatchCalls).toBeGreaterThan(0);

      sim.nextPatchMode = () => 'ok';
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.patch.mock.calls.length).toBeGreaterThan(failedPatchCalls);
      const messageId = ds.streamCardId!;
      expect(sim.byId.get(messageId)?.content).toContain('updated-after-resume');

      const deliveredPatchCalls = mocks.patch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mocks.patch.mock.calls.length).toBe(deliveredPatchCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains commit-unknown slot when a worker exits mid-POST under HTTP 500 so replacement worker dedups with zero orphan cards', async () => {
    const ds = makeDs({ scope: 'thread', rootMessageId: 'om_root_worker_swap' });
    const worker1 = createFakeWorker();
    ds.worker = worker1 as any;
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    setupWorkerHandlers(ds, worker1 as any, undefined, 1);

    ds.currentTurnId = 'om_turn_swap';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_swap';
    ds.streamCardTurnGeneration = 1;

    // Worker 1 exits mid-flight while Attempt 1 commits M1 on Feishu and returns HTTP 500 code=2200
    mocks.reply.mockImplementationOnce(async (req: any) => {
      worker1.killed = true;
      ds.worker = null;
      return sim.handlePost('reply', req.path.message_id, req.data);
    });
    sim.nextPostMode = () => '500_commit';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_swap')).toBe(false);
    const attempt1 = sim.wireAttempts.at(-1)!;
    expect(sim.byId.size).toBe(1);

    // Replacement Worker 2 comes ready for the same turn -> MUST reuse Attempt 1's exact uuid & card_nonce!
    sim.nextPostMode = () => 'ok';
    const worker2 = createFakeWorker();
    ds.worker = worker2 as any;
    ds.workerReady = false;
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    setupWorkerHandlers(ds, worker2 as any, undefined, 2);
    worker2.emit('message', { type: 'ready', port: 9120, token: 'tok_w2', turnId: 'om_turn_swap' });
    await flush();

    const attempt2 = sim.wireAttempts.at(-1)!;
    expect(attempt2.uuid).toBe(attempt1.uuid);
    expect(attempt2.cardNonce).toBe(attempt1.cardNonce);
    expect(sim.byId.size).toBe(1);
    expect(ds.streamCardId).toBe(attempt1.messageId);
  });

  it('falls through to a fresh ready card when the restored-card PATCH rejects deterministically', async () => {
    const ds = makeDs({ scope: 'thread', rootMessageId: 'om_root_reuse_400' });
    ds.currentTurnId = 'om_turn_r400_replacement';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_r400_replacement';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_r400_replacement')).toBe(true);
    const oldCard = ds.streamCardId!;

    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerReady = false;
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    setupWorkerHandlers(ds, worker as any, undefined, 2);
    mocks.patch.mockRejectedValueOnce(makeAxios400Deterministic());
    const attemptsBefore = sim.wireAttempts.length;
    worker.emit('message', { type: 'ready', port: 9122, token: 'tok_r400_replacement' });
    await flush();

    expect(ds.streamCardId).toBeTruthy();
    expect(ds.streamCardId).not.toBe(oldCard);
    expect(sim.wireAttempts.length).toBe(attemptsBefore + 1);
    expect(sim.wireAttempts.at(-1)!.uuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
  });

  it('keeps existing live card on case ready transient reuse-PATCH 500 and parks expired 230031 card for recall', async () => {
    // Subcase A: transient HTTP 500 on ready reuse PATCH keeps ds.streamCardId intact (zero duplicate POST)
    const dsA = makeDs({ scope: 'thread', rootMessageId: 'om_root_reuse_500' });
    dsA.currentTurnId = 'om_turn_r500';
    dsA.streamCardPending = true;
    dsA.streamCardPendingTurnId = 'om_turn_r500';
    expect(await postTurnStartingCard(dsA, sessionReply, 'om_turn_r500')).toBe(true);
    const liveCardA = dsA.streamCardId!;

    const workerA = createFakeWorker();
    dsA.worker = workerA as any;
    dsA.workerReady = false;
    dsA.workerGeneration = 2;
    dsA.session.workerGeneration = 2;
    setupWorkerHandlers(dsA, workerA as any, undefined, 2);
    sim.nextPatchMode = () => '500_fail';
    const attemptsBefore = sim.wireAttempts.length;
    workerA.emit('message', { type: 'ready', port: 9121, token: 'tok_ra' });
    await flush();
    expect(dsA.streamCardId).toBe(liveCardA);
    expect(sim.wireAttempts.slice(attemptsBefore)).toHaveLength(0);

    // Subcase B: MessageUpdateExpiredError (230031) parks old card and posts fresh replacement recalling it
    sim.nextPatchMode = () => 'expired';
    const workerA2 = createFakeWorker();
    dsA.worker = workerA2 as any;
    dsA.workerReady = false;
    dsA.workerGeneration = 3;
    dsA.session.workerGeneration = 3;
    setupWorkerHandlers(dsA, workerA2 as any, undefined, 3);
    workerA2.emit('message', { type: 'ready', port: 9122, token: 'tok_ra2' });
    await flush();
    expect(dsA.streamCardId).toBeTruthy();
    expect(dsA.streamCardId).not.toBe(liveCardA);
    expect(sim.deletes).toContain(liveCardA);
  });

  it('skips case ready static fallback when commit-unknown history exists or a superseding turn arrived mid-flight', async () => {
    // Subcase A: Attempt #1 postTurnStartingCard hits 500 -> Attempt #2 ready hits deterministic 400 ->
    // MUST NOT post static fallback or lose slot -> Attempt #3 screen_update dedups to single card!
    const ds = makeDs({ scope: 'thread', rootMessageId: 'om_root_ready_400_after_500' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    ds.currentTurnId = 'om_turn_r400';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_r400';
    ds.streamCardTurnGeneration = 1;

    sim.nextPostMode = () => '500_commit';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_r400')).toBe(false);
    const uuid1 = sim.wireAttempts.at(-1)!.uuid;

    sim.nextPostMode = () => '400_fail';
    worker.emit('message', { type: 'ready', port: 9123, token: 'tok_r400', turnId: 'om_turn_r400' });
    await flush();
    // No static sc_f_ fallback was posted!
    expect(sim.wireAttempts.some(a => a.uuid.startsWith('sc_f_'))).toBe(false);

    sim.nextPostMode = () => 'ok';
    worker.emit('message', { type: 'screen_update', content: 'recovered', status: 'working', turnId: 'om_turn_r400' });
    await flush();
    expect(sim.byId.size).toBe(1);
    expect(sim.wireAttempts.at(-1)!.uuid).toBe(uuid1);

    // Subcase B: ready POST hits deterministic 400 after Turn 2 arrived mid-flight -> cascades Turn 2 starting card
    const dsSup = makeDs({ scope: 'thread', rootMessageId: 'om_root_ready_superseded' });
    const workerSup = createFakeWorker();
    dsSup.worker = workerSup as any;
    dsSup.workerReady = false;
    dsSup.workerGeneration = 1;
    dsSup.session.workerGeneration = 1;
    setupWorkerHandlers(dsSup, workerSup as any, undefined, 1);

    let rejectReady!: () => void;
    const readyEntered = new Promise<void>(resolveEntered => {
      mocks.reply.mockImplementationOnce((req: any) => new Promise((_resolve, reject) => {
        rejectReady = () => reject(makeAxios400Deterministic());
        void req;
        resolveEntered();
      }));
    });
    dsSup.streamCardTurnGeneration = 1;
    workerSup.emit('message', { type: 'ready', port: 9124, token: 'tok_sup', turnId: 'om_turn_sup_1' });
    await readyEntered;

    // Turn 2 arrives mid-flight while ready holds CARD_POSTING_SENTINEL
    dsSup.currentTurnId = 'om_turn_sup_2';
    dsSup.streamCardPending = true;
    dsSup.streamCardPendingTurnId = 'om_turn_sup_2';
    dsSup.streamCardTurnGeneration = 2;
    invalidateTurnStreamingCardPostSlot(dsSup);

    sim.nextPostMode = () => 'ok';
    rejectReady();
    await flush();
    expect(dsSup.streamCardPending).toBe(false);
    expect(dsSup.streamCardId).toBeTruthy();
    expect(sim.wireAttempts.at(-1)!.uuid).toMatch(/^sc_t_[0-9a-f]{32}$/);
  });

  it('protects Turn 2 commit-unknown slot from rolled-back M0 withdrawn PATCH and late auto-compact refusal', async () => {
    const ds = makeDs({ scope: 'thread', rootMessageId: 'om_root_protect_slot' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    // Turn 1 publishes M0
    ds.currentTurnId = 'om_turn_p1';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_p1';
    ds.streamCardTurnGeneration = 1;
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_p1')).toBe(true);
    const m0Id = ds.streamCardId!;

    // Turn 2 parks M0 and hits HTTP 500 after Feishu commits M1
    parkStreamCard(ds);
    ds.currentTurnId = 'om_turn_p2';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_p2';
    ds.streamCardTurnGeneration = 2;
    invalidateTurnStreamingCardPostSlot(ds);

    sim.nextPostMode = () => '500_commit';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_p2')).toBe(false);
    const turn2Uuid = sim.wireAttempts.at(-1)!.uuid;
    expect(ds.streamCardId).toBe(m0Id);

    // Hazard 1: an expired PATCH on rolled-back M0 MUST NOT wipe Turn 2's commit-unknown slot
    sim.nextPatchMode = () => 'expired';
    scheduleCardPatch(ds, '{"stale":"m0"}', 'om_turn_p2');
    await flush();

    // Hazard 2: a late auto-compact safe_composer_required refusal for an older turn MUST NOT wipe Turn 2's slot
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'auto-compact:old-1',
      status: 'failed',
      errorCode: 'safe_composer_required',
      composerRefusal: 'composer_not_empty',
    });
    await flush();

    // Turn 2 recovers via screen_update -> MUST still reuse exact turn2Uuid and dedup onto M1!
    sim.nextPostMode = () => 'ok';
    sim.nextPatchMode = () => 'ok';
    worker.emit('message', { type: 'screen_update', content: 'working', status: 'working', turnId: 'om_turn_p2' });
    await flush();
    expect(sim.wireAttempts.at(-1)!.uuid).toBe(turn2Uuid);
    expect(sim.liveMessages().map(m => m.messageId)).toEqual([ds.streamCardId]);
  });

  it('settles turn_terminal cancelled and failed outcomes on screen_update dedup recovery', async () => {
    const ds = makeDs({ scope: 'thread', rootMessageId: 'om_root_terminal_dedup' });
    const worker = createFakeWorker();
    ds.worker = worker as any;
    ds.workerGeneration = 1;
    ds.session.workerGeneration = 1;
    setupWorkerHandlers(ds, worker as any, undefined, 1);

    ds.currentTurnId = 'om_turn_cancel';
    ds.streamCardPending = true;
    ds.streamCardPendingTurnId = 'om_turn_cancel';
    ds.streamCardTurnGeneration = 1;

    sim.nextPostMode = () => '500_commit';
    expect(await postTurnStartingCard(ds, sessionReply, 'om_turn_cancel')).toBe(false);

    // Cancelled terminal arrives during outage while card is still unbound
    worker.emit('message', {
      type: 'turn_terminal',
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_cancel',
      status: 'cancelled',
    });
    await flush();

    // Outage clears and screen_update('idle') recovers via dedup -> card MUST settle to interrupted (orange)!
    sim.nextPostMode = () => 'ok';
    worker.emit('message', { type: 'screen_update', content: 'stopped', status: 'idle', turnId: 'om_turn_cancel' });
    await flush();
    expect(extractCardTemplate(sim.byId.get(ds.streamCardId!)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.interrupted);
  });

  async function expectTerminalDedupPatchRetry(terminalStatus: 'cancelled' | 'completed'): Promise<void> {
    vi.useFakeTimers();
    try {
      const turnId = `om_turn_${terminalStatus}_dedup_retry`;
      const ds = makeDs({ scope: 'thread', rootMessageId: `om_root_${terminalStatus}_dedup_retry` });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      ds.workerGeneration = 1;
      ds.session.workerGeneration = 1;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      ds.currentTurnId = turnId;
      ds.streamCardPending = true;
      ds.streamCardPendingTurnId = turnId;
      ds.streamCardTurnGeneration = 1;

      sim.nextPostMode = () => '500_commit';
      expect(await postTurnStartingCard(ds, sessionReply, turnId)).toBe(false);
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: terminalStatus,
      });
      await vi.advanceTimersByTimeAsync(0);

      sim.nextPostMode = () => 'ok';
      sim.nextPatchMode = () => '500_fail';
      // Force a divergent body so the deduplicated POST must reconcile the
      // original starting card rather than merely accepting its message id.
      ds.currentTurnTitle = `${terminalStatus}-updated-after-unknown`;
      if (terminalStatus === 'cancelled') {
        worker.emit('message', { type: 'screen_update', content: 'stopped', status: 'idle', turnId });
      } else {
        // A busy post-terminal frame would be discarded as stale. Retry the
        // starting-card entry directly so completed takes the late-publication
        // settleStaleBusyCardStatus path rather than the ordinary live-frame path.
        expect(await postTurnStartingCard(ds, sessionReply, turnId)).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(100);
      const failedPatchCalls = mocks.patch.mock.calls.length;
      expect(failedPatchCalls).toBeGreaterThan(0);

      sim.nextPatchMode = () => 'ok';
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.patch.mock.calls.length).toBeGreaterThan(failedPatchCalls);
      const expectedTemplate = terminalStatus === 'cancelled'
        ? STREAM_STATUS_TEMPLATE_MAP.interrupted
        : STREAM_STATUS_TEMPLATE_MAP.idle;
      expect(extractCardTemplate(sim.byId.get(ds.streamCardId!)!.content)).toBe(expectedTemplate);

      const deliveredPatchCalls = mocks.patch.mock.calls.length;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(mocks.patch.mock.calls.length).toBe(deliveredPatchCalls);
    } finally {
      vi.useRealTimers();
    }
  }

  it('retries a failed cancelled-terminal dedup PATCH with the shared bounded backoff', async () => {
    await expectTerminalDedupPatchRetry('cancelled');
  });

  it('retries a failed completed-terminal dedup PATCH with the shared bounded backoff', async () => {
    await expectTerminalDedupPatchRetry('completed');
  });

  it('suppresses a cancelled-terminal dedup retry after a newer working revision', async () => {
    vi.useFakeTimers();
    try {
      const turnId = 'om_turn_cancelled_retry_superseded';
      const ds = makeDs({ scope: 'thread', rootMessageId: 'om_root_cancelled_retry_superseded' });
      const worker = createFakeWorker();
      ds.worker = worker as any;
      ds.workerGeneration = 1;
      ds.session.workerGeneration = 1;
      setupWorkerHandlers(ds, worker as any, undefined, 1);
      ds.currentTurnId = turnId;
      ds.streamCardPending = true;
      ds.streamCardPendingTurnId = turnId;
      ds.streamCardTurnGeneration = 1;

      sim.nextPostMode = () => '500_commit';
      expect(await postTurnStartingCard(ds, sessionReply, turnId)).toBe(false);
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status: 'cancelled',
      });
      await vi.advanceTimersByTimeAsync(0);

      sim.nextPostMode = () => 'ok';
      sim.nextPatchMode = () => '500_fail';
      ds.currentTurnTitle = 'cancelled-diverged-body';
      worker.emit('message', { type: 'screen_update', content: 'stopped', status: 'idle', turnId });
      await vi.advanceTimersByTimeAsync(100);
      const interruptedPatchCalls = mocks.patch.mock.calls.length;
      expect(interruptedPatchCalls).toBeGreaterThan(0);

      // A newer working frame owns the card and bumps the render revision. Its
      // PATCH also fails, so it must not clear the older dedup retry by accident.
      worker.emit('message', { type: 'screen_update', content: 'resumed', status: 'working', turnId });
      await vi.advanceTimersByTimeAsync(100);
      const workingPatchCalls = mocks.patch.mock.calls.length;
      expect(workingPatchCalls).toBeGreaterThan(interruptedPatchCalls);

      sim.nextPatchMode = () => 'ok';
      await vi.advanceTimersByTimeAsync(2_000);
      expect(mocks.patch.mock.calls.length).toBe(workingPatchCalls);

      // The current live state remains retryable by a fresh frame even though
      // the obsolete terminal retry was suppressed.
      worker.emit('message', { type: 'screen_update', content: 'resumed', status: 'working', turnId });
      await vi.advanceTimersByTimeAsync(100);
      expect(extractCardTemplate(sim.byId.get(ds.streamCardId!)!.content)).toBe(STREAM_STATUS_TEMPLATE_MAP.working);
    } finally {
      vi.useRealTimers();
    }
  });

  it('guards postFreshStreamingCard against silent listener sessions and does not cascade postTurnStartingCard after ownership loss on catch', async () => {
    // 1. Silent message-listener session -> postFreshStreamingCard returns false with zero wire posts and no empty streamCardId
    const dsSilent = makeDs({ scope: 'thread', rootMessageId: 'om_root_silent_card' });
    dsSilent.session.messageListenerRun = { sourceMessageId: 'om_root_silent_card', replyMode: 'none' } as any;
    const attemptsBefore = sim.wireAttempts.length;
    expect(await postFreshStreamingCard(dsSilent, sessionReply, { retireMessageId: 'om_should_keep' })).toBe(false);
    expect(sim.wireAttempts.slice(attemptsBefore)).toHaveLength(0);
    expect(dsSilent.streamCardId).toBeUndefined();
    expect(sim.deletes).not.toContain('om_should_keep');

    // 2. Ownership loss (closeSession) during in-flight /card rejection with superseded turn -> MUST return false without cascading postTurnStartingCard!
    const dsClosed = makeDs({ scope: 'thread', rootMessageId: 'om_root_closed_card' });
    dsClosed.streamCardTurnGeneration = 1;
    let rejectManual!: () => void;
    const entered = new Promise<void>(resolveEntered => {
      mocks.reply.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        rejectManual = () => reject(makeAxios500Code2200());
        resolveEntered();
      }));
    });
    const manualPromise = postFreshStreamingCard(dsClosed, sessionReply);
    await entered;

    dsClosed.currentTurnId = 'om_turn_after_close';
    dsClosed.streamCardPending = true;
    dsClosed.streamCardPendingTurnId = 'om_turn_after_close';
    dsClosed.streamCardTurnGeneration = 2;
    await closeSession(dsClosed.session.sessionId);

    const attemptsBeforeReject = sim.wireAttempts.length;
    rejectManual();
    expect(await manualPromise).toBe(false);
    await flush();
    expect(sim.wireAttempts.slice(attemptsBeforeReject)).toHaveLength(0);
  });
});
