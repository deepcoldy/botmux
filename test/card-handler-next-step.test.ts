/**
 * Clicking a reply card's「下一步」button, through the real card handler and
 * the real card-click binder: the token is minted the way the reply card
 * mints it (same per-bot secret file), the clicker's permissions decide, the
 * text becomes the clicker's turn, and the bot acknowledges in the thread.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mocks } from './helpers/card-handler-next-step-mocks.js';

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { get dataDir() { return mocks.dataDir; } },
    daemon: { backendType: 'tmux', cliId: 'claude-code' },
  },
}));
vi.mock('../src/bot-registry.js', () => ({
  normalizeCostDisplay: () => 'off', normalizeUsageDisplay: () => 'off',
  durableImRepliesEnabled: vi.fn(() => false),
  getBot: () => ({ botName: 'Bot', botOpenId: 'ou_bot', config: mocks.botConfig, resolvedAllowedUsers: [] }),
  getAllBots: () => [],
  getOwnerOpenId: () => 'ou_owner',
  getBotClient: () => undefined,
}));
vi.mock('../src/im/lark/client.js', () => ({
  sendMessage: mocks.sendMessage,
  sendUserMessage: vi.fn(),
  updateMessage: vi.fn(),
  replyMessage: vi.fn(),
  getMessageDetail: vi.fn(),
  resolveCardKitId: vi.fn(async () => 'card_original'),
  replaceCardElement: vi.fn(async () => {}),
  isHumanOpenId: vi.fn(() => true),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
}));
vi.mock('../src/core/worker-pool.js', () => ({
  forkWorker: vi.fn(() => true),
  sendWorkerInput: mocks.sendWorkerInput,
  getCurrentCliVersion: () => 'test',
  withActiveSessionKeyLock: async (_map: unknown, _key: unknown, action: () => unknown) => action(),
}));
vi.mock('../src/core/session-manager.js', () => ({
  buildNewTopicCliInput: () => ({ content: 'opening' }),
  buildFollowUpCliInput: (content: string) => ({ content }),
  rememberLastCliInput: () => undefined,
}));
vi.mock('../src/services/session-store.js', () => ({
  createSession: vi.fn(),
  updateSession: vi.fn(),
  getSession: vi.fn(),
}));
vi.mock('../src/core/session-activity.js', () => ({
  markSessionActivity: vi.fn(),
  publishAttentionPatch: vi.fn(),
  publishClosedSessionPatch: vi.fn(),
  announcePendingRepoSession: vi.fn(),
}));
vi.mock('../src/im/lark/identity-cache.js', () => ({
  getIdentity: () => undefined,
  resolveSender: async (_app: string, openId: string) => ({ openId, name: 'Clicker', type: 'user' as const }),
}));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  isKnownPeerBot: () => false,
  evaluateTalk: (...args: unknown[]) => mocks.evaluateTalk(...args),
  canOperate: (..._args: unknown[]) => mocks.canOperate(),
  canTalk: () => true,
  grantCommandRestriction: (...args: unknown[]) => ({ blocked: mocks.grantBlocked(...args) }),
  isTrustedSameOwnerSiblingBot: () => false,
}));
vi.mock('../src/services/team-bots-store.js', () => ({ isTeamBot: () => false }));
vi.mock('../src/services/platform-team-store.js', () => ({ isPlatformTeamBot: () => false }));

import { handleCardAction } from '../src/im/lark/card-handler.js';
import { createCardClickTurnBinder } from '../src/services/card-click-turn-bind.js';
import { forkWorker, sendWorkerInput } from '../src/core/worker-pool.js';
import { issueSessionCardClickTurn } from '../src/services/card-click-turn-secret.js';
import { buildNextStepElement, NEXT_STEP_PROMPT_FIELD } from '../src/im/lark/next-step-card.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import { t, setBotLookup } from '../src/i18n/index.js';
import { nextStepIo } from '../src/core/next-step-io.js';
import { noteReplyCardTurnStarted } from '../src/core/reply-card-turn-start.js';
import { updateSession } from '../src/services/session-store.js';
import { getMessageDetail, replaceCardElement, updateMessage } from '../src/im/lark/client.js';
import { NEXT_STEP_ELEMENT_ID } from '../src/im/lark/next-step-card.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { withCardWriteLock } from '../src/core/card-element-writes.js';
import { noteNextStepCard, noteNextStepSuggestion, noteNextStepTurnStarted, nextStepIdle, type NextStepIo } from '../src/core/next-step-suggestion.js';

const APP = 'cli_app_next';
const ROOT = 'om_thread_root';
const SID = 'sess-next-step-click';
const CLICKER = 'ou_clicker';

mocks.dataDir = mkdtempSync(join(tmpdir(), 'botmux-next-step-click-'));
afterAll(() => rmSync(mocks.dataDir, { recursive: true, force: true }));

function liveSession(rootMessageId: string, chatType: 'group' | 'p2p' = 'group'): DaemonSession {
  return {
    session: { sessionId: SID, chatId: 'oc_chat', rootMessageId, scope: chatType === 'p2p' ? 'chat' : 'thread', larkAppId: APP, ownerOpenId: 'ou_owner', workingDir: '/tmp' },
    worker: { killed: false },
    larkAppId: APP,
    chatId: 'oc_chat',
    chatType,
    scope: chatType === 'p2p' ? 'chat' : 'thread',
    hasHistory: true,
    workingDir: '/tmp',
  } as unknown as DaemonSession;
}

function setup(noteTurnReceived = async () => {}, rootMessageId = ROOT, chatType: 'group' | 'p2p' = 'group') {
  const ds = liveSession(rootMessageId, chatType);
  ds.session.status = 'active';
  ds.currentTurnId = 'om_completed';
  ds.lastTurnTerminalTurnId = 'om_completed';
  ds.lastTurnTerminalStatus = 'completed';
  const mapKey = chatType === 'p2p' ? ds.chatId : rootMessageId;
  const activeSessions = new Map<string, DaemonSession>([[sessionKey(mapKey, APP), ds]]);
  const beginNewTurn = vi.fn();
  const binder = createCardClickTurnBinder({
    activeSessions,
    dataDir: () => mocks.dataDir,
    noteTurnReceived,
    beginNewTurn,
    trustedCallerForInboundTurn: async (app, openId) => ({ senderType: 'user', requestUserOpenId: openId, requestLarkAppId: app }),
    enforceTurnQuota: (...args: unknown[]) => mocks.enforceQuota(...args),
  });
  const sessionReply = vi.fn(async () => 'om_ack');
  const deps = { activeSessions, sessionReply, lastRepoScan: new Map(), cardClickTurn: binder.accept } as any;
  return { ds, deps, sessionReply, beginNewTurn };
}

function simulateRestoredCompletedTurn(ds: DaemonSession, turnId = 'om_completed') {
  ds.currentTurnId = undefined;
  ds.lastTurnTerminalTurnId = undefined;
  ds.lastTurnTerminalDispatchAttempt = undefined;
  ds.lastTurnTerminalStatus = undefined;
  ds.session.lastTurn = { turnId, outcome: 'delivered', at: 1_000, startedAt: 900 };
  ds.lastMessageAt = 900;
}

/** The callback Lark delivers for the row's button, as the reply card built it. */
function nextStepClick(text: string, operator = CLICKER, chatId = 'oc_chat', chatType: 'group' | 'p2p' = 'group'): any {
  const token = issueSessionCardClickTurn({
    dataDir: mocks.dataDir, larkAppId: APP, sessionId: SID, chatId, chatType, prompt: text,
  })!;
  const element = buildNextStepElement({ text, ...token }) as any;
  return {
    operator: { open_id: operator },
    action: { value: element.columns[1].elements[0].behaviors[0].value },
    context: { open_message_id: 'om_reply_card', open_chat_id: chatId },
  };
}

async function click(data: any, deps: any): Promise<any> {
  const result = await handleCardAction(data, deps, APP);
  await result?.afterAck?.(false);
  return result;
}

beforeEach(() => {
  delete mocks.botConfig.lang;
  delete mocks.botConfig.oncallGroup;
  setBotLookup(() => ({ config: mocks.botConfig } as any));
  mocks.botConfig.replyCardNextStep = true;
  delete mocks.botConfig.groupSerialInput;
  vi.mocked(forkWorker).mockClear();
  mocks.canOperate.mockReset().mockReturnValue(true);
  mocks.evaluateTalk.mockReset().mockReturnValue({ allowed: true, reason: 'allowedUser' });
  mocks.grantBlocked.mockReset().mockReturnValue(false);
  mocks.enforceQuota.mockReset().mockResolvedValue({ outcome: 'allowed' });
  mocks.sendWorkerInput.mockReset().mockReturnValue(true);
  mocks.sendMessage.mockClear();
  vi.mocked(getMessageDetail).mockReset();
  vi.mocked(replaceCardElement).mockReset().mockResolvedValue(undefined);
  vi.mocked(updateMessage).mockReset().mockResolvedValue(undefined);
});

describe('next-step button click', () => {
  it('sends the suggestion as the clicker and acknowledges in the thread', async () => {
    const { ds, deps, sessionReply, beginNewTurn } = setup();
    const result = await click(nextStepClick('CI 绿了就合'), deps);
    expect(result.toast.type).toBe('info');
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const [, input, turnId, opts] = mocks.sendWorkerInput.mock.calls[0] as unknown as [unknown, { content: string }, string, any];
    expect(input.content).toBe('CI 绿了就合');
    expect(opts.trustedCaller.requestUserOpenId).toBe(CLICKER);
    expect(ds.session.lastCallerOpenId).toBe(CLICKER);
    expect(beginNewTurn).toHaveBeenCalledWith(ds, 'CI 绿了就合', turnId);
    expect(sessionReply).toHaveBeenCalledWith(ROOT, '收到并开始执行：CI 绿了就合', 'text', APP);
    // The generic click-turn notice to the chat is not sent as well.
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('refuses a clicker without operate permission and starts nothing', async () => {
    mocks.canOperate.mockReturnValue(false);
    const { deps, sessionReply } = setup();
    const result = await click(nextStepClick('CI 绿了就合', 'ou_viewer'), deps);
    expect(result.toast).toEqual({ type: 'error', content: '需要可操作权限才能使用这个按钮' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('works once per button', async () => {
    const { deps } = setup();
    const data = nextStepClick('查 CI 结果');
    await click(data, deps);
    const again = await click(data, deps);
    expect(again.toast).toEqual({ type: 'error', content: '这个按钮已经用过了' });
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('stops working when the bot switch is turned off', async () => {
    const { deps } = setup();
    const data = nextStepClick('确认发版');
    mocks.botConfig.replyCardNextStep = false;
    const result = await click(data, deps);
    expect(result.toast).toEqual({ type: 'error', content: '这个按钮当前不可用' });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('keeps working when the switch key is absent (default on)', async () => {
    // Default-ON semantics: a bot that never configured the key must still be
    // clickable through both the card-handler gate and the real binder gate.
    delete mocks.botConfig.replyCardNextStep;
    const { deps } = setup();
    const result = await click(nextStepClick('默认也能点'), deps);
    expect(result.toast.type).toBe('info');
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('reports a delivery failure in the thread and keeps the button usable', async () => {
    mocks.sendWorkerInput.mockReturnValue(false);
    const { deps, sessionReply } = setup();
    const data = nextStepClick('可以合了');
    await click(data, deps);
    expect(sessionReply).toHaveBeenCalledWith(ROOT, '没能把这一轮送进会话', 'text', APP);
    // Nothing reached the session, so the same button works once the session can take it.
    mocks.sendWorkerInput.mockReturnValue(true);
    const retry = await click(data, deps);
    expect(retry.toast.type).toBe('info');
    expect(sessionReply).toHaveBeenLastCalledWith(ROOT, '收到并开始执行：可以合了', 'text', APP);
    expect(await click(data, deps)).toMatchObject({ toast: { type: 'error', content: '这个按钮已经用过了' } });
  });

  it('never turns an <at> in the echoed text into a mention', async () => {
    const { deps, sessionReply } = setup();
    await click(nextStepClick('通知 <at user_id="all">所有人</at>'), deps);
    const notice = (sessionReply.mock.calls[0] as unknown[])[1] as string;
    expect(notice).not.toMatch(/<at\b/i);
    expect(notice).toContain('所有人');
  });
});

describe('p2pOpen DM continuation without operate permission', () => {
  it('sends a non-editable suggestion as the DM user through the quota gate', async () => {
    mocks.canOperate.mockReturnValue(false);
    mocks.evaluateTalk.mockReturnValue({ allowed: true, reason: 'p2pOpen' });
    const { deps, sessionReply } = setup(async () => {}, ROOT, 'p2p');
    const result = await click(nextStepClick('继续查日志', CLICKER, 'oc_chat', 'p2p'), deps);
    expect(result.toast.type).toBe('info');
    expect(mocks.evaluateTalk).toHaveBeenCalledWith(APP, 'oc_chat', CLICKER, undefined, undefined, 'p2p');
    expect(mocks.enforceQuota).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'oc_chat', chatType: 'p2p', senderOpenId: CLICKER, prompt: '继续查日志',
    }));
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(sessionReply).toHaveBeenCalled();
  });

  it('sends an editable suggestion after the p2p gate', async () => {
    mocks.canOperate.mockReturnValue(false);
    mocks.evaluateTalk.mockReturnValue({ allowed: true, reason: 'p2pOpen' });
    const { deps } = setup(async () => {}, ROOT, 'p2p');
    const token = nextStepIo.issue({ ...liveSession(ROOT, 'p2p') }, '确认这一步', 'om_completed')!;
    const row = buildNextStepElement({ text: '确认这一步', ...token, editable: true }) as any;
    const data = {
      operator: { open_id: CLICKER },
      context: { open_message_id: 'om_reply_card', open_chat_id: 'oc_chat' },
      action: {
        value: row.elements[0].elements[1].behaviors[0].value,
        form_value: { [NEXT_STEP_PROMPT_FIELD]: '改成别的' },
      },
    };
    const result = await click(data, deps);
    expect(result.toast.type).toBe('info');
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const [, input] = mocks.sendWorkerInput.mock.calls[0] as unknown as [unknown, { content: string }];
    expect(input.content).toBe('改成别的');
  });

  it('rejects a card forwarded to another chat with the chat-mismatch toast', async () => {
    mocks.canOperate.mockReturnValue(false);
    mocks.evaluateTalk.mockReturnValue({ allowed: true, reason: 'p2pOpen' });
    const { deps } = setup(async () => {}, ROOT, 'p2p');
    const data = nextStepClick('转发来的按钮', CLICKER, 'oc_other', 'p2p');
    const result = await click(data, deps);
    expect(result.toast).toEqual({ type: 'error', content: t('card.click_turn.chat_mismatch') });
    expect(mocks.enforceQuota).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('rejects a callback missing open_chat_id', async () => {
    mocks.canOperate.mockReturnValue(false);
    const { deps } = setup(async () => {}, ROOT, 'p2p');
    const data = nextStepClick('缺少会话来源', CLICKER, 'oc_chat', 'p2p');
    delete data.context.open_chat_id;
    const result = await click(data, deps);
    expect(result.toast.type).toBe('error');
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('keeps blocked and grant-restricted users out even with a valid DM card', async () => {
    mocks.canOperate.mockReturnValue(false);
    mocks.evaluateTalk.mockReturnValue({ allowed: false, reason: 'blocked' });
    const blocked = await click(nextStepClick('被拉黑', CLICKER, 'oc_chat', 'p2p'), setup(async () => {}, ROOT, 'p2p').deps);
    expect(blocked.toast).toEqual({ type: 'error', content: t('card.click_turn.blocked') });

    mocks.evaluateTalk.mockReturnValue({ allowed: true, reason: 'chatGrant' });
    mocks.grantBlocked.mockReturnValue(true);
    const grant = await click(nextStepClick('只有授权', CLICKER, 'oc_chat', 'p2p'), setup(async () => {}, ROOT, 'p2p').deps);
    expect(grant.toast).toEqual({ type: 'error', content: t('card.click_turn.grant_blocked') });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('surfaces quota denial and starts nothing', async () => {
    mocks.canOperate.mockReturnValue(false);
    mocks.evaluateTalk.mockReturnValue({ allowed: true, reason: 'p2pOpen' });
    mocks.enforceQuota.mockResolvedValue({ outcome: 'denied' });
    const { deps } = setup(async () => {}, ROOT, 'p2p');
    const result = await click(nextStepClick('超额了', CLICKER, 'oc_chat', 'p2p'), deps);
    expect(result.toast).toEqual({ type: 'error', content: t('card.click_turn.quota_denied') });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('acknowledges handled as info and rejects a second click as replay', async () => {
    mocks.canOperate.mockReturnValue(false);
    mocks.evaluateTalk.mockReturnValue({ allowed: true, reason: 'p2pOpen' });
    mocks.enforceQuota.mockResolvedValue({ outcome: 'handled' });
    const { deps } = setup(async () => {}, ROOT, 'p2p');
    const data = nextStepClick('交给外部', CLICKER, 'oc_chat', 'p2p');

    const handled = await click(data, deps);
    expect(handled.toast).toEqual({ type: 'info', content: t('card.click_turn.handled') });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();

    const replay = await click(data, deps);
    expect(replay.toast).toEqual({ type: 'error', content: t('card.click_turn.replayed') });
    expect(mocks.enforceQuota).toHaveBeenCalledTimes(1);
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('reports a block revocation that lands during turn preparation before dispatch', async () => {
    mocks.canOperate.mockReturnValue(false);
    mocks.evaluateTalk.mockReturnValue({ allowed: true, reason: 'p2pOpen' });
    const noteTurnReceived = async () => {
      mocks.evaluateTalk.mockReturnValue({ allowed: false, reason: 'blocked' });
    };
    const { deps, sessionReply } = setup(noteTurnReceived, ROOT, 'p2p');
    await click(nextStepClick('准备中被拉黑', CLICKER, 'oc_chat', 'p2p'), deps);
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(sessionReply).toHaveBeenCalledWith(
      expect.any(String), t('card.click_turn.blocked'), 'text', APP,
    );
  });
});

function editableClick(prompt?: string, responseToTurnId = 'om_completed') {
  const text = '查 CI 结果';
  const token = nextStepIo.issue(liveSession(ROOT), text, responseToTurnId)!;
  const row = buildNextStepElement({ text, ...token, editable: true }) as any;
  const panel = row.elements[0];
  const [field, submit] = panel.elements;
  return {
    row, panel, field, submit,
    data: {
      operator: { open_id: CLICKER }, context: { open_message_id: 'om_reply_card', open_chat_id: 'oc_chat' },
      action: { value: submit.behaviors[0].value,
        ...(prompt === undefined ? {} : { form_value: { [NEXT_STEP_PROMPT_FIELD]: prompt } }) },
    },
  };
}

describe('editable Codex next step', () => {
  function originalCard(row: unknown) {
    vi.mocked(getMessageDetail).mockResolvedValue({ items: [{ chat_id: 'oc_chat', msg_type: 'interactive',
      body: { content: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'answer' }, row] } }) } }] } as any);
  }

  it('freezes only the submitted form after delivery and preserves the edited prompt', async () => {
    const { deps, sessionReply } = setup();
    const prompt = '保留 **原文** <at id=all>内容</at>';
    const { row, data } = editableClick(prompt);
    originalCard(row);
    const store = new TurnReplyCardStore(mocks.dataDir);
    await store.prepare({ larkAppId: APP, sessionId: SID, turnId: 'om_unrelated' }, { mode: 'unified', chatId: 'oc_chat', rootId: ROOT });
    const corrupt = join(store.directory, '00000000000000000000000000000000.json');
    writeFileSync(corrupt, '{broken');
    const accepted = await handleCardAction(data, deps, APP);
    expect(replaceCardElement).not.toHaveBeenCalled();
    await accepted.afterAck(false);
    rmSync(corrupt);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(replaceCardElement).toHaveBeenCalledOnce();
    const [app, cardId, elementId, element, sequence, uuid, messageId] = vi.mocked(replaceCardElement).mock.calls[0];
    expect([app, cardId, elementId, messageId]).toEqual([APP, 'card_original', NEXT_STEP_ELEMENT_ID, 'om_reply_card']);
    expect(element).toMatchObject({ tag: 'collapsible_panel', element_id: NEXT_STEP_ELEMENT_ID, expanded: true });
    expect(JSON.stringify(element)).not.toMatch(/"tag":"(?:input|button|form)"/);
    expect(JSON.stringify(element)).toContain('原文');
    expect(JSON.stringify(element)).not.toContain('<at');
    expect(sequence).toBeGreaterThan(1);
    expect(uuid).toBeTruthy();
    expect(sessionReply).toHaveBeenCalledWith(ROOT, expect.stringContaining('保留 **原文**'), 'text', APP);
    await click(data, deps);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(replaceCardElement).toHaveBeenCalledOnce();
  });

  it('keeps the form editable on delivery failure and freezes it on a successful retry', async () => {
    const { deps } = setup();
    const { row, data } = editableClick('retry me');
    originalCard(row);
    mocks.sendWorkerInput.mockReturnValue(false);
    await click(data, deps);
    expect(replaceCardElement).not.toHaveBeenCalled();
    mocks.sendWorkerInput.mockReturnValue(true);
    await click(data, deps);
    expect(replaceCardElement).toHaveBeenCalledOnce();
  });

  it('still confirms delivery when freezing the form fails, without replaying the task', async () => {
    const { deps, sessionReply } = setup();
    const { row, data } = editableClick('send once');
    originalCard(row);
    vi.mocked(replaceCardElement).mockRejectedValue(new Error('PATCH unavailable'));
    await click(data, deps);
    expect(sessionReply).toHaveBeenCalledWith(ROOT, expect.stringContaining('send once'), 'text', APP);
    await click(data, deps);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('does not replace a newer suggestion or a card from another chat', async () => {
    for (const wrongChat of [false, true]) {
      const { deps } = setup();
      const { row, data } = editableClick('send once');
      originalCard(row);
      const detail = await getMessageDetail(APP, 'om_reply_card');
      if (wrongChat) (detail as any).items[0].chat_id = 'oc_other';
      else (detail as any).items[0].body.content = (detail as any).items[0].body.content.replace(data.action.value.sig, 'new-sig');
      vi.mocked(getMessageDetail).mockResolvedValue(detail);
      await click(data, deps);
    }
    expect(replaceCardElement).not.toHaveBeenCalled();
  });

  it('waits for an older element write before freezing the form', async () => {
    const { deps } = setup();
    const { row, data } = editableClick('send once');
    originalCard(row);
    let release!: () => void;
    const pending = withCardWriteLock('om_reply_card', () => new Promise<void>(resolve => { release = resolve; }));
    await Promise.resolve();
    const accepted = await handleCardAction(data, deps, APP);
    const running = accepted.afterAck(false);
    await vi.waitFor(() => expect(mocks.sendWorkerInput).toHaveBeenCalledOnce());
    expect(replaceCardElement).not.toHaveBeenCalled();
    release();
    await pending;
    await running;
    expect(replaceCardElement).toHaveBeenCalledOnce();
  });

  it.each(['decorations', 'audit', 'bookkeeping'] as const)('freezes the historical unified card through canonical transport (%s)', async variant => {
    const { ds, deps, beginNewTurn } = setup();
    mocks.botConfig.lang = 'en';
    mocks.botConfig.replyCardMode = 'legacy';
    mocks.botConfig.oncallGroup = { enabled: true, chatIds: ['oc_chat'], flowMode: 'direct' };
    beginNewTurn.mockImplementation((_ds: any, _prompt: any, turnId: string) => { ds.currentTurnId = turnId; });
    const { data } = editableClick('edited for unified');
    const next = { text: 'draft', payload: data.action.value.payload, sig: data.action.value.sig, editable: true as const };
    const key = { larkAppId: APP, sessionId: SID, turnId: 'om_unified', dispatchAttempt: 7 };
    const store = new TurnReplyCardStore(mocks.dataDir);
    await store.prepare(key, { mode: 'unified', chatId: 'oc_chat', rootId: ROOT });
    const io = {
      beforeEffect: () => {}, isWithdrawn: () => false,
      send: async () => 'om_reply_card',
      patch: async () => {},
      render: (record: any) => buildTurnReplyCard(record, { showProcess: true, showToolResults: false, locale: 'zh' }),
    };
    await store.update(key, { kind: 'final', card: buildCanonicalFinalReplyCard({ markdown: 'answer' }), text: 'answer', source: 'explicit' }, io);
    await store.update(key, { kind: 'terminal', phase: 'completed' }, io);
    await store.update(key, { kind: 'next_step', nextStep: next }, io);
    const corrupt = join(store.directory, '00000000000000000000000000000000.json');
    writeFileSync(corrupt, '{broken');
    if (variant === 'audit') {
      await store.update(key, { kind: 'recap', markdown: 'contact person@example.com' }, io);
      vi.mocked(updateMessage).mockRejectedValueOnce(Object.assign(new Error('audit'), {
        response: { data: { code: 230028, msg: 'contain sensitive data: EMAIL_ADDRESS' } },
      }));
    }
    if (variant === 'bookkeeping') vi.mocked(updateSession).mockImplementationOnce(() => { throw new Error('disk unavailable after input accepted'); });
    try {
      await click(data, deps);
      expect(mocks.sendWorkerInput).toHaveBeenCalledOnce();
      expect(store.read(key)?.nextStep).toMatchObject({ text: 'edited for unified', sent: true });
      expect(updateMessage).toHaveBeenCalledTimes(variant === 'audit' ? 2 : 1);
      const patched = vi.mocked(updateMessage).mock.calls.at(-1)![2];
      expect(patched).toContain('Next step · Sent');
      expect(patched).toContain('botmux_oncall_group_column');
      if (variant === 'audit') {
        expect(vi.mocked(updateMessage).mock.calls[0][2]).toContain('person@example.com');
        expect(patched).not.toContain('person@example.com');
        expect(store.read(key)?.recap?.markdown).toContain('person@example.com');
      }
      expect(store.read({ ...key, dispatchAttempt: undefined })).toBeUndefined();
      expect(replaceCardElement).not.toHaveBeenCalled();
      expect(vi.mocked(updateMessage).mock.calls[0][2]).not.toContain('botmux_next_step_prompt');
      await store.update(key, { kind: 'recover' }, io);
      expect(store.read(key)?.lastCard).not.toContain('botmux_next_step_prompt');
    } finally {
      rmSync(join(store.directory, `${store.id(key)}.json`), { force: true });
      rmSync(corrupt, { force: true });
    }
  });

  it.each(['legacy', 'unified'] as const)('preserves the submitted row through real next-turn cleanup (%s)', async mode => {
    const { ds, deps, beginNewTurn } = setup();
    const { data } = editableClick('confirmed');
    data.context.open_message_id = 'om_reply_card_' + mode;
    let body = JSON.stringify({ schema: '2.0', body: { elements: [] } });
    let token: { payload: string; sig: string } = data.action.value;
    const io: NextStepIo = { ...nextStepIo, enabled: () => true, locale: () => 'zh',
      issue: () => token, requestSuggestion: () => false,
      readCard: async () => body, cardId: async () => 'card_original',
      insert: async (_ds, _id, _msg, _placement, element) => { body = JSON.stringify({ schema: '2.0', body: { elements: [element] } }); },
      replace: async (_ds, _id, _msg, element) => { body = JSON.stringify({ schema: '2.0', body: { elements: [element] } }); },
      remove: vi.fn(async () => { body = JSON.stringify({ schema: '2.0', body: { elements: [] } }); }),
    };
    const store = new TurnReplyCardStore(mocks.dataDir);
    const key = { larkAppId: APP, sessionId: SID, turnId: 'om_completed', dispatchAttempt: mode === 'unified' ? 99 : 98 };
    const transport = { beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_reply_card_' + mode,
      patch: async (_id: string, content: string) => { body = content; },
      render: (record: any) => buildTurnReplyCard(record, { showProcess: true, showToolResults: false, locale: 'zh' }),
    };
    if (mode === 'unified') {
      await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ROOT });
      await store.update(key, { kind: 'final', card: buildCanonicalFinalReplyCard({ markdown: 'answer' }), text: 'answer', source: 'explicit' }, transport);
      await store.update(key, { kind: 'terminal', phase: 'completed' }, transport);
    }
    noteNextStepTurnStarted(ds, 'om_completed', io);
    noteNextStepSuggestion(ds, 'om_completed', 'draft', io, true);
    noteNextStepCard(ds, 'om_completed', mode === 'legacy' ? { kind: 'legacy', messageId: data.context.open_message_id }
      : { kind: 'unified', publish: async next => { await store.update(key, { kind: 'next_step', nextStep: next }, transport); } }, io);
    await nextStepIdle(ds);
    if (mode === 'unified') data.context.open_message_id = 'om_reply_card_unified';
    beginNewTurn.mockImplementation((_ds: any, _prompt: any, turnId: string) => noteNextStepTurnStarted(ds, turnId, io));
    vi.mocked(getMessageDetail).mockImplementation(async () => ({ items: [{ chat_id: ds.chatId, msg_type: 'interactive', body: { content: body } }] }) as any);
    vi.mocked(replaceCardElement).mockImplementation(async (_app, _id, _elementId, element) => { body = JSON.stringify({ schema: '2.0', body: { elements: [element] } }); });
    vi.mocked(updateMessage).mockImplementation(async (_app, _id, content) => { body = content; });
    try {
      await click(data, deps);
      if (mode === 'unified') {
        await expect(store.update(key, { kind: 'recap', markdown: 'latest recap' }, { ...transport,
          patch: async () => { throw new Error('recap PATCH failed'); } })).rejects.toThrow('recap PATCH failed');
        const next = store.read(key)!.nextStep!;
        await store.update(key, { kind: 'next_step_sent', messageId: data.context.open_message_id,
          payload: next.payload, sig: next.sig, prompt: 'confirmed' }, transport);
        expect(body).toContain('latest recap');
      }
      await nextStepIdle(ds);
      expect(body).toContain('confirmed');
      expect(body).not.toContain('botmux_next_step_prompt');
      expect(io.remove).not.toHaveBeenCalled();
      expect(mocks.sendWorkerInput).toHaveBeenCalledOnce();
    } finally {
      if (mode === 'unified') rmSync(join(store.directory, `${store.id(key)}.json`), { force: true });
    }
  });

  it('cleans a newer in-flight row when the submitted token no longer matches the unified record', async () => {
    const { ds, deps, beginNewTurn } = setup();
    const { data } = editableClick('confirmed old draft');
    data.context.open_message_id = 'om_guard_noop';
    const store = new TurnReplyCardStore(mocks.dataDir);
    const key = { larkAppId: APP, sessionId: SID, turnId: 'om_completed', dispatchAttempt: 101 };
    const transport = { beforeEffect: () => {}, isWithdrawn: () => false, send: async () => 'om_guard_noop',
      patch: async () => {}, render: (record: any) => buildTurnReplyCard(record, { showProcess: true, showToolResults: false }) };
    const io: NextStepIo = { ...nextStepIo, requestSuggestion: () => false,
      issue: () => ({ payload: 'different-token', sig: 'different-signature' }) };
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ROOT });
    await store.update(key, { kind: 'terminal', phase: 'completed' }, transport);
    noteNextStepTurnStarted(ds, key.turnId, io);
    noteNextStepCard(ds, key.turnId, { kind: 'unified', publish: async next => {
      await store.update(key, { kind: 'next_step', nextStep: next }, transport);
    } }, io);
    noteNextStepSuggestion(ds, key.turnId, 'newer draft', io, true);
    await nextStepIdle(ds);
    beginNewTurn.mockImplementation((_ds: any, _prompt: any, turnId: string) => noteNextStepTurnStarted(ds, turnId, io));
    try {
      await click(data, deps);
      await nextStepIdle(ds);
      expect(mocks.sendWorkerInput).toHaveBeenCalledOnce();
      expect(updateMessage).not.toHaveBeenCalled();
      expect(store.read(key)?.nextStep).toBeUndefined();
    } finally { rmSync(join(store.directory, store.id(key) + '.json'), { force: true }); }
  });

  it('invalidates an unacknowledged row retry already waiting when the prompt is submitted', async () => {
    const { ds, deps, beginNewTurn } = setup();
    const { row, data } = editableClick('confirmed during retry');
    data.context.open_message_id = 'om_racing_retry';
    let body = JSON.stringify({ schema: '2.0', body: { elements: [row] } });
    let waiting = false;
    let loseAck = true;
    let resume!: (json: string) => void;
    const reading = new Promise<string>(resolve => { resume = resolve; });
    const io: NextStepIo = { ...nextStepIo, enabled: () => true, locale: () => 'zh', requestSuggestion: () => false,
      issue: () => data.action.value, cardId: async () => 'card_original',
      readCard: async () => { if (waiting) return reading; return body; },
      insert: async () => {},
      replace: vi.fn(async (_ds, _card, _msg, element) => {
        body = JSON.stringify({ schema: '2.0', body: { elements: [element] } });
        if (loseAck) throw new Error('ACK lost');
      }),
      remove: vi.fn(async () => { body = JSON.stringify({ schema: '2.0', body: { elements: [] } }); }),
    };
    noteNextStepTurnStarted(ds, 'om_completed', io);
    noteNextStepSuggestion(ds, 'om_completed', 'draft', io, true);
    noteNextStepCard(ds, 'om_completed', { kind: 'legacy', messageId: data.context.open_message_id }, io);
    await nextStepIdle(ds);
    waiting = true; loseAck = false;
    const originalRead = io.readCard;
    let markReading!: () => void;
    const started = new Promise<void>(resolve => { markReading = resolve; });
    io.readCard = async (...args) => { markReading(); return originalRead(...args); };
    noteNextStepCard(ds, 'om_completed', { kind: 'legacy', messageId: data.context.open_message_id }, io);
    await started;
    const before = body;
    const priorWrites = vi.mocked(io.replace).mock.calls.length;
    vi.mocked(getMessageDetail).mockImplementation(async () => ({ items: [{ chat_id: ds.chatId, msg_type: 'interactive', body: { content: body } }] }) as any);
    vi.mocked(replaceCardElement).mockImplementation(async (_app, _card, _id, element) => { body = JSON.stringify({ schema: '2.0', body: { elements: [element] } }); });
    beginNewTurn.mockImplementation((_ds: any, _prompt: any, turnId: string) => noteNextStepTurnStarted(ds, turnId, io));
    await click(data, deps);
    resume(before);
    await nextStepIdle(ds);
    expect(body).toContain('confirmed during retry');
    expect(body).not.toContain('botmux_next_step_prompt');
    expect(io.replace).toHaveBeenCalledTimes(priorWrites);
    expect(io.remove).not.toHaveBeenCalled();
    expect(mocks.sendWorkerInput).toHaveBeenCalledOnce();
  });

  it('accepts a current suggestion until its 24-hour deadline and rejects it at the deadline', async () => {
    const { deps } = setup();
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const before = editableClick('继续');
      const { data } = editableClick('继续');
      clock.mockReturnValue(start + 24 * 60 * 60 * 1000 - 1);
      expect((await handleCardAction(before.data, deps, APP))?.toast?.type).toBe('info');
      clock.mockReturnValue(start + 24 * 60 * 60 * 1000);
      expect((await click(data, deps)).toast).toEqual({ type: 'error', content: t('card.click_turn.expired') });
      expect(sendWorkerInput).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['live', 'serial', 'adopted', 'listener', 'legacy listener', 'workflow', 'other CLI'])('checks follow-up steering on a live worker (%s)', async mode => {
    const { ds, deps } = setup(undefined, mode === 'legacy listener' ? 'ml:om_source' : ROOT);
    ds.session.cliId = mode === 'other CLI' ? 'claude' : 'codex-app';
    if (mode === 'adopted') ds.adoptedFrom = { cwd: '/tmp' };
    if (mode === 'listener') ds.session.messageListenerRun = { sourceMessageId: 'om_source', replyMode: 'none' };
    if (mode === 'workflow') ds.session.workflowNode = {
      runId: 'run', nodeId: 'node', attemptId: 'attempt', handoffMessageId: 'om_handoff',
      nonce: 'nonce', publishRoot: ROOT, orchestratorAppId: 'cli_main', registeredAt: '2026-01-01T00:00:00Z',
    };
    const accepted = await handleCardAction(editableClick('检查构建结果').data, deps, APP);
    if (mode === 'serial') mocks.botConfig.groupSerialInput = { [ds.chatId]: true };
    await accepted?.afterAck?.(false);

    expect(sendWorkerInput).toHaveBeenCalledTimes(1);
    const opts = vi.mocked(sendWorkerInput).mock.calls[0][3];
    expect(opts?.codexAppSteerable).toBe(mode === 'live' ? true : undefined);
  });

  it('grants the opening card turn in a serial group so later inputs can steer if serial mode is disabled', async () => {
    const { ds, deps } = setup();
    ds.session.cliId = 'codex-app';
    ds.worker = null;
    ds.hasHistory = false;
    mocks.botConfig.groupSerialInput = { [ds.chatId]: true };
    await click(nextStepClick('开始检查构建'), deps);
    expect(forkWorker).toHaveBeenCalledWith(ds, expect.objectContaining({ content: 'opening', codexAppSteerable: true }),
      expect.objectContaining({ resume: false }));
  });

  it('keeps the steering grant on the payload when resuming without a live worker', async () => {
    const { ds, deps } = setup();
    ds.session.cliId = 'codex-app';
    ds.worker = null;
    await click(editableClick('检查构建结果').data, deps);
    expect(forkWorker).toHaveBeenCalledWith(ds, expect.objectContaining({ codexAppSteerable: true }),
      expect.objectContaining({ resume: true }));
  });

  it('renders a collapsed draft and delivers only the confirmed edited text, once', async () => {
    const { deps, sessionReply } = setup();
    const { row, panel, field, submit, data } = editableClick('只查 Linux CI 的失败日志');
    expect(row.tag).toBe('form');
    expect(panel.expanded).toBe(false);
    expect(panel.behaviors).toBeUndefined();
    expect(field.default_value).toBe('查 CI 结果');
    expect(field.max_length).toBeLessThanOrEqual(1000);
    expect(submit.form_action_type).toBe('submit');
    const accepted = await handleCardAction(data, deps, APP);
    expect(accepted?.toast.type).toBe('info');
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    await accepted?.afterAck?.(false);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const [, input] = mocks.sendWorkerInput.mock.calls[0] as unknown as [unknown, { content: string }];
    expect(input.content).toBe('只查 Linux CI 的失败日志');
    expect(sessionReply).toHaveBeenCalledWith(ROOT, expect.stringContaining('只查 Linux CI 的失败日志'), 'text', APP);
    expect((await click(data, deps)).toast.type).toBe('error');
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('accepts an editable suggestion when the switch key is absent (default on)', async () => {
    delete mocks.botConfig.replyCardNextStep;
    const { deps } = setup();
    const { data } = editableClick('默认开也要能提交');
    const accepted = await handleCardAction(data, deps, APP);
    expect(accepted?.toast.type).toBe('info');
    await accepted?.afterAck?.(false);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('issues and confirms a suggestion for a completed scheduled turn', async () => {
    const turnId = 'schedule:task_1:123e4567-e89b-42d3-a456-426614174000';
    const { ds, deps } = setup();
    ds.currentTurnId = turnId;
    ds.lastTurnTerminalTurnId = turnId;
    await click(editableClick('继续定时任务', turnId).data, deps);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const [, input] = mocks.sendWorkerInput.mock.calls[0] as unknown as [unknown, { content: string }];
    expect(input.content).toBe('继续定时任务');
  });

  it('accepts a recovery-turn suggestion while preserving the previous IM cursor', async () => {
    const recoveryTurnId = 'bmx-recovery-click-current';
    const { ds, deps } = setup();
    ds.lastTurnTerminalTurnId = recoveryTurnId;
    noteReplyCardTurnStarted(ds, recoveryTurnId);
    await click(editableClick('继续恢复轮', recoveryTurnId).data, deps);
    expect(ds.currentTurnId).toBe('om_completed');
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const [, input] = mocks.sendWorkerInput.mock.calls[0] as unknown as [unknown, { content: string }];
    expect(input.content).toBe('继续恢复轮');
  });

  it('accepts the latest persisted delivered turn after a daemon restart', async () => {
    const { ds, deps } = setup();
    simulateRestoredCompletedTurn(ds);
    await click(editableClick('重启后确认').data, deps);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
    const [, input] = mocks.sendWorkerInput.mock.calls[0] as unknown as [unknown, { content: string }];
    expect(input.content).toBe('重启后确认');
  });

  it('accepts a restored suggestion when this turn stamped activity after its start', async () => {
    const { ds, deps } = setup();
    simulateRestoredCompletedTurn(ds);
    ds.lastMessageAt = 950;
    ds.session.lastCliInputTurnId = 'om_completed';
    ds.session.currentReplyTarget = { turnId: 'om_completed' } as any;
    await click(editableClick('同轮稍后活动').data, deps);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('keeps a restored suggestion valid when the same completed terminal arrives late', async () => {
    const { ds, deps } = setup();
    simulateRestoredCompletedTurn(ds);
    ds.lastTurnTerminalTurnId = 'om_completed';
    ds.lastTurnTerminalDispatchAttempt = 1;
    ds.lastTurnTerminalStatus = 'completed';
    await click(editableClick('迟到终态后确认').data, deps);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('keeps a restored suggestion valid when the same completed terminal arrives during identity preparation', async () => {
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    const { ds, deps } = setup(() => {
      preparing.resolve();
      return prepared.promise;
    });
    simulateRestoredCompletedTurn(ds);
    const accepted = await handleCardAction(editableClick('等待期间终态到达').data, deps, APP);
    const dispatch = accepted?.afterAck?.(false);
    await preparing.promise;
    ds.lastTurnTerminalTurnId = 'om_completed';
    ds.lastTurnTerminalDispatchAttempt = 1;
    ds.lastTurnTerminalStatus = 'completed';
    prepared.resolve();
    await dispatch;
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it('rejects a restored suggestion when its latest terminal failed', async () => {
    const { ds, deps } = setup();
    simulateRestoredCompletedTurn(ds);
    ds.lastTurnTerminalTurnId = 'om_completed';
    ds.lastTurnTerminalStatus = 'failed';
    const result = await click(editableClick('失败轮建议').data, deps);
    expect(result.toast).toEqual({ type: 'error', content: t('card.next_step.stale') });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('rejects a restored suggestion when a newer input arrived while the old result was waiting', async () => {
    const { ds, deps } = setup();
    simulateRestoredCompletedTurn(ds);
    ds.session.lastTurn = { turnId: 'om_completed', outcome: 'delivered', startedAt: 900, at: 2_000 };
    ds.lastMessageAt = 1_000;
    ds.session.lastCliInputTurnId = 'om_new_turn';
    ds.session.currentReplyTarget = { turnId: 'om_new_turn' } as any;
    const result = await click(editableClick('旧建议').data, deps);
    expect(result.toast).toEqual({ type: 'error', content: t('card.next_step.stale') });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('rejects a restored suggestion when durable lineage names a newer turn without a timestamp advance', async () => {
    const { ds, deps } = setup();
    simulateRestoredCompletedTurn(ds);
    ds.session.lastCliInputTurnId = 'om_new_turn';
    ds.session.currentReplyTarget = { turnId: 'om_new_turn' } as any;
    const result = await click(editableClick('旧建议').data, deps);
    expect(result.toast).toEqual({ type: 'error', content: t('card.next_step.stale') });
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it('rolls back restored routing when identity preparation fails', async () => {
    const { ds, deps } = setup(async () => { throw new Error('identity unavailable'); });
    simulateRestoredCompletedTurn(ds);
    ds.session.quoteTargetId = 'om_previous';
    await click(editableClick('重启后确认').data, deps);
    expect(ds.session.quoteTargetId).toBe('om_previous');
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });

  it.each([undefined, '', ' '.repeat(10), 'x'.repeat(1001)])('rejects an invalid draft without consuming the button (%s)', async invalid => {
    const { deps } = setup();
    const { data } = editableClick(invalid);
    expect((await click(data, deps)).toast.type).toBe('error');
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    await click({ ...data, action: { ...data.action, form_value: { [NEXT_STEP_PROMPT_FIELD]: '查看 CI' } } }, deps);
    expect(mocks.sendWorkerInput).toHaveBeenCalledTimes(1);
  });

  it.each(['resolve', 'reject'] as const)('preserves a newer route written while a restored click waits (%s)', async finish => {
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    const { ds, deps } = setup(() => {
      preparing.resolve();
      return prepared.promise;
    });
    simulateRestoredCompletedTurn(ds);
    const accepted = await handleCardAction(editableClick('恢复后的旧建议').data, deps, APP);
    const dispatch = accepted?.afterAck?.(false);
    await preparing.promise;
    // Another ingress has written its route but has not reached beginNewTurn yet.
    ds.lastMessageAt = 1_100;
    ds.session.quoteTargetId = 'om_new_turn';
    ds.session.quoteTargetSenderOpenId = 'ou_new_sender';
    ds.session.lastCallerOpenId = 'ou_new_sender';
    ds.session.replyTargets = { om_new_turn: { rootMessageId: ROOT } } as any;
    ds.session.turnReplyContexts = { om_new_turn: { requesterOpenId: 'ou_new_sender' } } as any;
    ds.currentReplyTarget = { turnId: 'om_new_turn' } as any;
    ds.session.currentReplyTarget = { turnId: 'om_new_turn' } as any;
    ds.activeInteractiveTurn = { turnId: 'om_new_turn' } as any;
    if (finish === 'resolve') prepared.resolve();
    else prepared.reject(new Error('identity failed'));
    await dispatch;
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(ds.session.quoteTargetId).toBe('om_new_turn');
    expect(ds.session.quoteTargetSenderOpenId).toBe('ou_new_sender');
    expect(ds.session.lastCallerOpenId).toBe('ou_new_sender');
    expect(ds.session.replyTargets).toHaveProperty('om_new_turn');
    expect(ds.session.turnReplyContexts).toHaveProperty('om_new_turn');
    expect(ds.currentReplyTarget).toMatchObject({ turnId: 'om_new_turn' });
    expect(ds.session.currentReplyTarget).toMatchObject({ turnId: 'om_new_turn' });
    expect(ds.activeInteractiveTurn).toMatchObject({ turnId: 'om_new_turn' });
  });

  it('does not dispatch if another message takes over before the callback is acknowledged', async () => {
    const { ds, deps, sessionReply } = setup();
    const accepted = await handleCardAction(editableClick('查看 CI').data, deps, APP);
    ds.currentTurnId = 'om_new_turn';
    await accepted?.afterAck?.(false);
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(sessionReply).toHaveBeenCalledWith(ROOT, t('card.next_step.stale'), 'text', APP);
  });

  it.each(['resolve', 'reject'] as const)('preserves a newer turn when identity preparation later %ss', async finish => {
    const preparing = Promise.withResolvers<void>();
    const prepared = Promise.withResolvers<void>();
    const { ds, deps } = setup(() => {
      preparing.resolve();
      return prepared.promise;
    });
    const accepted = await handleCardAction(editableClick('查看 CI').data, deps, APP);
    const dispatch = accepted?.afterAck?.(false);
    await preparing.promise;
    ds.currentTurnId = 'om_new_turn';
    ds.session.quoteTargetId = 'om_new_turn';
    if (finish === 'resolve') prepared.resolve();
    else prepared.reject(new Error('temporary identity error'));
    await dispatch;
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
    expect(ds.session.quoteTargetId).toBe('om_new_turn');
  });

  it('cannot use form data to replace a prompt signed as a fixed button', async () => {
    const { deps } = setup();
    const data = nextStepClick('固定输入');
    data.action.form_value = { [NEXT_STEP_PROMPT_FIELD]: '尝试替换输入' };
    expect((await click(data, deps)).toast.type).toBe('error');
    expect(mocks.sendWorkerInput).not.toHaveBeenCalled();
  });
});
