import { selectOncallCategory } from './helpers/oncall-category.js';
import { loadOncallPresetOptions } from '../src/services/oncall-preset-options.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  config: { session: { dataDir: '' } },
  identityRequest: vi.fn(),
  bot: { botOpenId: 'ou_bot', config: { brand: 'feishu', oncallGroup: {} as any } },
  userReceipt: vi.fn(), invite: vi.fn(), reply: vi.fn(), update: vi.fn(), withdraw: vi.fn(), membership: vi.fn(), mode: vi.fn(), ephemeral: vi.fn(), remove: vi.fn(), sender: vi.fn(), detail: vi.fn(), forward: vi.fn(), merge: vi.fn(), thread: vi.fn(), chat: vi.fn(),
  sourceMembers: vi.fn(), evaluateTalk: vi.fn(),
}));
vi.mock('../src/im/lark/md-card.js', () => ({ omitReplyCardImages: (card: string) => card }));
vi.mock('../src/config.js', () => ({ config: mocks.config }));
vi.mock('../src/bot-registry.js', () => ({ getBot: () => mocks.bot }));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({ evaluateTalk: mocks.evaluateTalk }));
vi.mock('../src/im/lark/client.js', () => ({ getChatInviteLink: mocks.invite, getChatModeStrict: mocks.mode, sendEphemeralCard: mocks.ephemeral,
  sendUserMessageReceipt: mocks.userReceipt,
  deleteEphemeralCard: mocks.remove, deleteMessage: mocks.withdraw, replyMessage: mocks.reply, updateMessage: mocks.update, resolveSender: mocks.sender, getMessageDetail: mocks.detail,
  forwardMessage: mocks.forward, mergeForwardMessages: mocks.merge, isBotInChat: mocks.membership, listThreadMessagesWithContext: mocks.thread, listChatMessagesUntil: mocks.chat,
  findCurrentChatUserMembers: mocks.sourceMembers }));
vi.mock('../src/im/lark/identity-cache.js', () => ({ resolveSender: mocks.sender }));
import { attachOncallGroupButton, recordOncallGroupDelivery, handleOncallGroupAction, handleOncallFormAction, snapshotOncallConversation, forwardOncallConversation, reconcileOncallReplyCard, retryPendingOncallHandoffs, refreshOncallSessionCard, prepareOncallGroupInvite } from '../src/im/lark/oncall-group.js';
import { OncallGroupStore, type OncallGroupSource } from '../src/services/oncall-group-store.js';
import { OncallFormStore } from '../src/services/oncall-form-store.js';
import { OncallPrivateIntakeStore } from '../src/services/oncall-private-intake.js';
import { larkApiError } from '../src/im/lark/lark-errors.js';
import { TopicSendError } from '../src/cli/topic-send-guard.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { replyFooterSessionSegment } from '../src/services/reply-card-render.js';
import { botmuxOncallFields, ONCALL_FIELD_LIMIT } from '../src/services/oncall-custom-form.js';
import { buildOncallFormCard, ONCALL_FORM_CARD_MAX_BYTES } from '../src/im/lark/oncall-form-card.js';
vi.mock('@larksuiteoapi/node-sdk', () => ({ DefaultCache: class {}, Client: class { request = mocks.identityRequest; } }));
let dir: string; let fetcher: ReturnType<typeof vi.fn>;
const source: OncallGroupSource = { appId: 'app', sessionId: 'session', chatId: 'oc_source', rootId: 'om_root', messageId: 'om_reply', questionId: 'om_question', answer: 'answer' };
const event = (action: string, draft?: any, owner = 'ou_owner') => ({ operator: { open_id: owner },
  context: { open_chat_id: 'oc_source', open_message_id: draft?.messageId ?? 'om_reply' },
  action: { value: { action, ...(draft ? { draftId: draft.id, version: draft.version } : {}) } } }) as any;
const category = { id: 34, name: 'category', tenant_id: 12, type_action: 'create_chat', workflow_id: 10 };
const response = (data: any) => new Response(JSON.stringify({ code: 0, data }));
beforeEach(() => {
  vi.clearAllMocks();
  mocks.invite.mockReset().mockResolvedValue('https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created');
  dir = mkdtempSync(join(tmpdir(), 'oncall-form-callback-')); mocks.config.session.dataDir = dir;
  mocks.bot.config.oncallGroup = { enabled: true, chatIds: ['oc_source'], flowMode: 'classify', formDisplay: 'thread_card' };
  mocks.membership.mockResolvedValue(true); mocks.mode.mockResolvedValue('group'); mocks.sender.mockResolvedValue({ email: 'owner@example.test' });
  mocks.detail.mockResolvedValue({ body: { content: 'question' } }); mocks.ephemeral.mockResolvedValue('om_private');
  mocks.reply.mockResolvedValue('om_public'); mocks.update.mockResolvedValue(undefined); mocks.remove.mockResolvedValue(true); mocks.forward.mockResolvedValue('om_forwarded');
  mocks.withdraw.mockResolvedValue(true);
  mocks.userReceipt.mockReset().mockResolvedValue({ messageId: 'om_dm_entry', chatId: 'oc_dm' });
  mocks.sourceMembers.mockReset().mockResolvedValue(new Set(['ou_owner', 'ou_other']));
  mocks.evaluateTalk.mockReset().mockImplementation((_appId: string, _chatId: string, _openId: string,
    _senderUnionId: undefined, _memberUnionId: string | undefined, chatType: 'group' | 'p2p') =>
    chatType === 'group' ? { allowed: true, reason: 'oncall' } : { allowed: false, reason: 'none' });
  writeFileSync(join(dir, 'oncall-group-targets.json'), JSON.stringify({ app: { endpoint: 'https://oncall.example.test/api/inf/v1/chat/', tenantId: 12, typeId: 999, region: 'legacy', emailDomain: 'example.test' } }));
  const store = new OncallGroupStore(dir); store.registerTurn('app', 'session', source.questionId); store.recordSource({ ...source, cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }) });
  vi.stubEnv('ONCALL_SERVICE_SECRET', 'secret'); fetcher = vi.fn().mockImplementation(async (url: string) => response(url.includes('/workflow/') ? { tenant_id: 12, type_id: 34, config: '[]' } : { region: { cn: [category] } })); vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });
function draft() { return new OncallFormStore(dir).open({ appId: 'app', ownerOpenId: 'ou_owner', source, choices: { regions: { cn: [category] } }, region: 'cn', typeId: 34, priority: 'P2', description: 'question', visibility: 'thread', messageId: 'om_public' }); }

async function choosePublishedCategory(chatId: string) {
  await selectOncallCategory(mocks.reply.mock.calls.at(-1)![2], 'app', 'ou_owner', chatId,
    await mocks.reply.mock.results.at(-1)!.value, '34');
  return JSON.parse(mocks.update.mock.calls.at(-1)![2]);
}

describe('session-name privacy during oncall card refresh', () => {
  const NAME = '跨话题会话名';
  const named = () => JSON.stringify({ schema: '2.0', body: { elements: [
    { tag: 'markdown', content: 'answer' },
    { tag: 'markdown', element_id: 'botmux_reply_footer', text_size: 'notation',
      content: `<font color='grey'>${replyFooterSessionSegment(NAME, 'session')}</font>` },
  ] } });
  const safe = () => JSON.stringify({ schema: '2.0', body: { elements: [
    { tag: 'markdown', content: 'answer' },
    { tag: 'markdown', element_id: 'botmux_reply_footer', text_size: 'notation',
      content: `<font color='grey'>${replyFooterSessionSegment(undefined, 'session')}</font>` },
  ] } });

  it('does not reintroduce the name after a foreign final is claimed and refreshed', async () => {
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: source.appId, sessionId: source.sessionId!, turnId: source.questionId };
    await store.prepare(key, { mode: 'unified', chatId: source.chatId, rootId: source.rootId });
    const record = store.read(key)!;
    Object.assign(record, {
      messageId: source.messageId,
      deliveredTarget: { mode: 'quote', rootMessageId: 'om_other_topic', chatId: source.chatId },
      finalCard: named(), finalText: 'answer', finalSource: 'explicit', finalDelivered: true,
      lastCard: named(), phase: 'completed',
    });
    writeFileSync(join(store.directory, `${store.id(key)}.json`), JSON.stringify(record));
    // The persisted render may predate the privacy fix; the currently visible
    // source card is already stripped. Refreshing its buttons must not revive it.
    const safeCard = safe();
    const groups = new OncallGroupStore(dir);
    groups.recordSource({ ...source, cardJson: safeCard });
    groups.claim(source, 'ou_owner');
    await refreshOncallSessionCard(source, { prepareInvite: false });
    const patches = mocks.update.mock.calls.filter(call => call[1] === source.messageId);
    expect(patches.length).toBeGreaterThan(0);
    for (const [, , card] of patches) {
      expect(card).not.toContain(NAME);
      expect(card).toContain('sid: session');
      expect(card).toContain('oncall_group');
    }
  });

  it('strips an old legacy source without actual delivery evidence even when rootId is the home anchor', async () => {
    const legacy = { ...source, messageId: 'om_legacy_unknown', rootId: 'om_root', cardJson: named() };
    const groups = new OncallGroupStore(dir);
    recordOncallGroupDelivery(dir, { ...legacy, card: JSON.parse(legacy.cardJson!) });
    groups.claim(legacy, 'ou_owner');
    await refreshOncallSessionCard(legacy, { prepareInvite: false });
    const patches = mocks.update.mock.calls.filter(call => call[1] === legacy.messageId);
    expect(patches.length).toBeGreaterThan(0);
    for (const [, , card] of patches) {
      expect(card).not.toContain(NAME);
      expect(card).toContain('sid: session');
      expect(card).toContain('oncall_group');
    }
  });

  it('strips a foreign legacy card instead of trusting its prepared home root', async () => {
    const legacy = { ...source, messageId: 'om_legacy_foreign', rootId: 'om_root', cardJson: named(),
      deliveredTarget: { mode: 'thread' as const, rootMessageId: 'om_foreign_root', chatId: 'oc_foreign' } };
    const groups = new OncallGroupStore(dir);
    recordOncallGroupDelivery(dir, { ...legacy, card: JSON.parse(legacy.cardJson!) });
    groups.claim(legacy, 'ou_owner');
    await refreshOncallSessionCard(legacy, { prepareInvite: false });
    const patches = mocks.update.mock.calls.filter(call => call[1] === legacy.messageId);
    expect(patches.length).toBeGreaterThan(0);
    for (const [, , card] of patches) {
      expect(card).not.toContain(NAME);
      expect(card).toContain('sid: session');
      expect(card).toContain('oncall_group');
    }
  });

  it('keeps the name on a legacy card with a proven home delivery target', async () => {
    const legacy = { ...source, messageId: 'om_legacy_home', rootId: 'om_root', cardJson: named(),
      deliveredTarget: { mode: 'thread' as const, rootMessageId: 'om_root', chatId: 'oc_source' } };
    const groups = new OncallGroupStore(dir);
    recordOncallGroupDelivery(dir, { ...legacy, card: JSON.parse(legacy.cardJson!) });
    groups.claim(legacy, 'ou_owner');
    await refreshOncallSessionCard(legacy, { prepareInvite: false });
    const patches = mocks.update.mock.calls.filter(call => call[1] === legacy.messageId);
    expect(patches.length).toBeGreaterThan(0);
    for (const [, , card] of patches) {
      expect(card).toContain(NAME);
      expect(card).not.toContain('sid:');
      expect(card).toContain('oncall_group');
    }
  });
});

describe('delivered Oncall cards across intake configuration changes', () => {
  beforeEach(() => {
    mocks.bot.config.oncallGroup.privateIntakeChatIds = ['oc_source'];
    mocks.bot.config.oncallGroup.flowMode = 'classify';
    mocks.bot.config.oncallGroup.forwardMode = 'merge';
  });
  const migratedSource = () => new OncallGroupStore(dir).findSource('app', 'om_dm_entry')!;
  function submitEvent(card: any) {
    const form = card.body.elements.find((element: any) => element.tag === 'form');
    const value = form.elements.at(-1).columns[0].elements[0].behaviors[0].value;
    const submit = event('oncall_group_form_botmux_submit', { id: value.draftId, version: value.version, messageId: 'om_public' });
    submit.context.open_chat_id = 'oc_dm';
    submit.action.form_value = {};
    return submit;
  }

  it('keeps the clicked public question for prefill when the handoff is anchored to a previous turn', async () => {
    const second = { ...source, messageId: 'om_answer2', questionId: 'om_question2' };
    const store = new OncallGroupStore(dir);
    store.registerTurn('app', 'session', second.questionId);
    store.recordSource(second);
    const click = event('oncall_group_create');
    click.context.open_message_id = second.messageId;
    expect((await handleOncallGroupAction(click, 'app')).toast.type).toBe('info');
    expect(migratedSource()).toMatchObject({ publicQuestionId: second.questionId, privateIntake: { groupMessageId: source.messageId } });
  });

  it('continues an old public card in the clicker DM without copying or forwarding the old conversation', async () => {
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('info');
    expect(mocks.userReceipt).toHaveBeenCalledWith('app', 'ou_owner', expect.any(String), 'interactive', expect.any(String),
      expect.objectContaining({ timeoutMs: expect.any(Number) }), expect.objectContaining({ beforeWrite: expect.any(Function) }));
    expect(mocks.reply.mock.calls[0]?.slice(0, 2)).toEqual(['app', 'om_dm_entry']);
    expect(mocks.ephemeral).not.toHaveBeenCalled();
    expect(mocks.detail).not.toHaveBeenCalled();
    const dm = migratedSource();
    expect(dm).toMatchObject({ chatId: 'oc_dm', answer: '', privateIntake: { ownerOpenId: 'ou_owner', groupChatId: 'oc_source' } });
    expect(dm.sessionId).not.toBe(source.sessionId);
    expect(new OncallPrivateIntakeStore(dir).find('app', 'oc_dm', dm.messageId)).toEqual(dm.privateIntake);

    const read = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.resolve(response({ oncall_flow_id: '123', open_chat_id: 'oc_created' })) : read(url, init));
    const row = (await choosePublishedCategory('oc_dm')).body.elements.at(-1);
    expect(row.columns.map((column: any) => column.elements[0].text.content)).toEqual(['确认发起人工 Oncall', '取消']);
    const value = row.columns[0].elements[0].behaviors[0].value;
    const submit = event(value.action, { id: value.draftId, version: value.version, messageId: 'om_public' });
    submit.context.open_chat_id = 'oc_dm';
    await (await handleOncallFormAction(submit, 'app')).afterAck();
    await handleOncallFormAction(submit, 'app');
    const creates = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(creates).toHaveLength(1);
    expect(JSON.parse(creates[0]![1].body).trigger_message).toBe('用户通过私聊发起人工 Oncall');
    expect(new OncallGroupStore(dir).getRequest(dm)).toMatchObject({ status: 'succeeded', forwardMode: 'none', messageIdsSnapshot: [] });
    expect(mocks.thread).not.toHaveBeenCalled(); expect(mocks.forward).not.toHaveBeenCalled(); expect(mocks.merge).not.toHaveBeenCalled();
    expect(mocks.update.mock.calls.some(([, id, card]) => id === dm.messageId && card.includes('oc_created'))).toBe(true);
    expect(mocks.update.mock.calls.every(([, id]) => id !== source.messageId)).toBe(true);

    // Returning to public intake must not create another group for this clicker.
    mocks.bot.config.oncallGroup.privateIntakeChatIds = [];
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(mocks.userReceipt).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
  });

  it('submits only the configured fields when an old group card opens a private form', async () => {
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    mocks.bot.config.oncallGroup.customFormMode = 'botmux';
    const workflow = [
      { base: { key: 'details', label: '说明', type: 'textArea' } },
      { base: { key: 'team', label: '团队', type: 'radio' },
        custom: { customOptions: [{ value: 'billing', displayName: '账务' }] } },
    ];
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return response({ oncall_flow_id: '123', open_chat_id: 'oc_created' });
      return response(url.includes('/workflow/') ? { tenant_id: 12, type_id: 34, config: JSON.stringify(workflow) }
        : { region: { cn: [category] } });
    });
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    const card = await choosePublishedCategory('oc_dm');
    const submit = submitEvent(card);
    const elements = card.body.elements;
    const form = elements.find((element: any) => element.tag === 'form');
    expect(JSON.stringify(form)).not.toContain('oncall_private_summary');
    const choice = form.elements.find((element: any) => element.name === 'oncall_field_1');
    submit.action.form_value.oncall_field_0 = '第一行\n第二行';
    submit.action.form_value.oncall_field_1 = choice.options[0].value;
    const accepted = await handleOncallFormAction(submit, 'app');
    expect(accepted.toast.type).toBe('info');
    await accepted.afterAck();
    const creates = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(creates).toHaveLength(1);
    const body = JSON.parse(creates[0]![1].body);
    expect(body.trigger_message).toBe('用户通过私聊发起人工 Oncall');
    expect(JSON.parse(body.workflow_config)).toMatchObject({ details: { value: '第一行\n第二行' }, team: { value: 'billing' } });
    expect(new OncallGroupStore(dir).getRequest(migratedSource())).toMatchObject({ forwardMode: 'none', messageIdsSnapshot: [] });
    expect(mocks.forward).not.toHaveBeenCalled();
    expect(mocks.merge).not.toHaveBeenCalled();
  });

  it('continues a previously visible group entry with direct confirmation in the DM', async () => {
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    mocks.bot.config.oncallGroup.button = { minTurns: 3 };
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    const card = JSON.parse(mocks.update.mock.calls.at(-1)![2]);
    const button = card.body.elements.at(-1).columns.at(-1).elements[0];
    expect(button.confirm.text.content).toContain('合并为聊天记录');
    expect(button.behaviors[0].value.action).toBe('oncall_group_create');
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('reuses one persistent DM entry and form for concurrent clicks and later turns in the same session', async () => {
    const results = await Promise.all([handleOncallGroupAction(event('oncall_group_create'), 'app'), handleOncallGroupAction(event('oncall_group_create'), 'app')]);
    expect(results.every(result => result.toast.type === 'info')).toBe(true);
    const store = new OncallGroupStore(dir);
    const next = { ...source, messageId: 'om_reply_next', questionId: 'om_question_next' };
    store.registerTurn('app', 'session', next.questionId); store.recordSource(next);
    const click = event('oncall_group_create'); click.context.open_message_id = next.messageId;
    await handleOncallGroupAction(click, 'app');
    expect(mocks.userReceipt).toHaveBeenCalledTimes(1);
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalled();
  });

  it('keeps different clickers in separate handoff sessions', async () => {
    mocks.userReceipt.mockImplementation(async (_app, owner) => ({ chatId: `oc_dm_${owner}`, messageId: `om_dm_${owner}` }));
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    await handleOncallGroupAction(event('oncall_group_create', undefined, 'ou_other'), 'app');
    const groups = new OncallGroupStore(dir);
    const first = groups.findSource('app', 'om_dm_ou_owner')!;
    const second = groups.findSource('app', 'om_dm_ou_other')!;
    expect(first.privateIntake?.ownerOpenId).toBe('ou_owner');
    expect(second.privateIntake?.ownerOpenId).toBe('ou_other');
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(mocks.userReceipt).toHaveBeenCalledTimes(2);
  });

  it('recovers a persisted receipt when source indexing fails without sending another DM', async () => {
    const record = vi.spyOn(OncallGroupStore.prototype, 'recordSource').mockImplementationOnce(() => { throw new Error('disk interrupted'); });
    try { expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('error'); }
    finally { record.mockRestore(); }
    expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('info');
    expect(mocks.userReceipt).toHaveBeenCalledTimes(1);
    expect(migratedSource().privateIntake?.chatId).toBe('oc_dm');
  });

  it.each(['pending', 'unknown', 'succeeded'] as const)('preserves an existing %s request instead of starting a new private request', async status => {
    const groups = new OncallGroupStore(dir);
    groups.claim(source, 'ou_owner', { forwardMode: 'none', messageIds: [], cutoffMs: Date.now() });
    if (status !== 'pending') groups.finish(source, { status, ...(status === 'succeeded' ? { openChatId: 'oc_created' } : {}) }, groups.getRequest(source)!.attemptId);
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(mocks.userReceipt).not.toHaveBeenCalled(); expect(mocks.reply).not.toHaveBeenCalled();
    expect(groups.getRequest(source)?.status).toBe(status);
    expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
  });

  it.each(['disabled', 'removed', 'wrong_chat'] as const)('does not migrate when %s', async reason => {
    if (reason === 'disabled') mocks.bot.config.oncallGroup.enabled = false;
    if (reason === 'removed') mocks.bot.config.oncallGroup.chatIds = [];
    const click = event('oncall_group_create');
    if (reason === 'wrong_chat') click.context.open_chat_id = 'oc_other';
    const result = await handleOncallGroupAction(click, 'app');
    expect(result.toast.type).toBe(reason === 'wrong_chat' ? 'error' : 'info');
    expect(mocks.userReceipt).not.toHaveBeenCalled(); expect(mocks.reply).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(['network', 'missing_receipt', 'revoked_before_write'] as const)('does not claim success or create a ticket on %s', async reason => {
    mocks.userReceipt.mockImplementation(async (...args) => {
      if (reason === 'network') throw new Error('network unavailable');
      if (reason === 'revoked_before_write') {
        mocks.bot.config.oncallGroup.enabled = false;
        args[6].beforeWrite();
      }
      return { messageId: 'om_dm_entry' };
    });
    expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('error');
    expect(migratedSource()).toBeUndefined(); expect(mocks.reply).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
  });

  it('retries an uncertain DM with the same provider key inside the deduplication window', async () => {
    mocks.userReceipt.mockRejectedValueOnce(new Error('timeout'));
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(mocks.userReceipt).toHaveBeenCalledTimes(2);
    expect(mocks.userReceipt.mock.calls[0]![4]).toBe(mocks.userReceipt.mock.calls[1]![4]);
    expect(mocks.reply).toHaveBeenCalledTimes(1);
  });

  it('does not resend an uncertain DM after the provider deduplication window expires', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    mocks.userReceipt.mockRejectedValueOnce(new Error('timeout'));
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    vi.setSystemTime(Date.now() + 56 * 60_000);
    expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('error');
    expect(mocks.userReceipt).toHaveBeenCalledTimes(1); expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('settles a crash between source publication and receipt completion on the next click', async () => {
    const finish = vi.spyOn(OncallPrivateIntakeStore.prototype, 'finishDelivery').mockImplementationOnce(() => { throw new Error('interrupted'); });
    try { expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('error'); }
    finally { finish.mockRestore(); }
    expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('info');
    const dm = migratedSource();
    expect(new OncallPrivateIntakeStore(dir).isStarting(dm.privateIntake!)).toBe(false);
    expect(mocks.userReceipt).toHaveBeenCalledTimes(1); expect(mocks.reply).toHaveBeenCalledTimes(1);
  });
});

describe('private Oncall intake', () => {
  function setupPrivateIntake(questionId = 'om_dmquestion') {
    const privateIntake = { appId: 'app', groupChatId: 'oc_source', groupMessageId: 'om_public_question',
      chatId: 'oc_dm', rootMessageId: 'om_dm_root', ownerOpenId: 'ou_owner', createdAtMs: Date.now() };
    const dm: OncallGroupSource = { ...source, chatId: privateIntake.chatId, rootId: privateIntake.rootMessageId,
      sessionId: 'private_session', messageId: 'om_dmanswer', questionId, privateIntake };
    const groups = new OncallGroupStore(dir);
    groups.recordSource({ ...dm, cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }) });
    mocks.bot.config.oncallGroup = { enabled: true, chatIds: ['oc_source'], privateIntakeChatIds: ['oc_source'],
      flowMode: 'classify', formDisplay: 'native', forwardMode: 'merge' };
    const act = (name: string, current?: { id: string; version: number; messageId?: string }, owner?: string) => {
      const click = event(name, current, owner);
      click.context = { open_chat_id: dm.chatId, open_message_id: current?.messageId ?? dm.messageId };
      return click;
    };
    return { dm, groups, act };
  }

  it('keeps the entry in the linked DM and accepts an owner-supplied summary from a legacy card', async () => {
    const { dm, groups, act } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    const raw = JSON.stringify({ schema: '2.0', body: { elements: [] } });
    const policy = mocks.bot.config.oncallGroup;
    const context = { appId: 'app', sessionId: dm.sessionId, questionId: dm.questionId, phase: 'final' as const };
    expect(attachOncallGroupButton(raw, policy, 'oc_source', 'group', context)).toBe(raw);
    expect(attachOncallGroupButton(raw, policy, dm.chatId, 'p2p', context)).toBe(raw);
    const dmCard = attachOncallGroupButton(raw, policy, dm.chatId, 'p2p', { ...context, privateIntake: dm.privateIntake });
    expect(dmCard).toContain('oncall_group_create');

    expect((await handleOncallGroupAction(act('oncall_group_create', undefined, 'ou_other'), 'app')).toast.type).toBe('error');
    const wrongChat = act('oncall_group_create');
    wrongChat.context.open_chat_id = 'oc_source';
    expect((await handleOncallGroupAction(wrongChat, 'app')).toast.type).toBe('error');
    expect((await handleOncallGroupAction(act('oncall_group_create'), 'app')).toast.type).toBe('info');
    expect(mocks.detail).not.toHaveBeenCalled();
    expect(mocks.reply.mock.calls[0]?.slice(0, 2)).toEqual(['app', dm.messageId]);
    const formCard = await choosePublishedCategory('oc_dm');
    const form = formCard.body.elements.find((element: { tag: string }) => element.tag === 'form');
    expect(form).toBeUndefined();
    expect(JSON.stringify(formCard)).not.toContain('oncall_private_summary');
    const current = formCard.body.elements.at(-1).columns[0].elements[0].behaviors[0].value;
    // Already delivered summary forms use the old action for this same draft.
    const submit = act('oncall_group_form_botmux_submit', { id: current.draftId, version: current.version, messageId: 'om_public' });
    const read = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.resolve(response({ oncall_flow_id: '123', open_chat_id: 'oc_created' })) : read(url, init));
    submit.action.form_value = { oncall_private_summary: '请检查支付状态' };
    await (await handleOncallFormAction(submit, 'app')).afterAck();

    const creates = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
    expect(creates).toHaveLength(1);
    expect(JSON.parse(creates[0]![1].body)).toMatchObject({ trigger_message: '请检查支付状态' });
    expect(groups.getRequest(dm)).toMatchObject({ status: 'succeeded', forwardMode: 'none', messageIdsSnapshot: [] });
    expect(groups.pendingHandoffs('app')).toEqual([]);
    expect(mocks.thread).not.toHaveBeenCalled();
    expect(mocks.forward).not.toHaveBeenCalled();
    expect(mocks.merge).not.toHaveBeenCalled();
    expect(mocks.invite).toHaveBeenCalledWith('app', 'oc_created');
    const notices = mocks.reply.mock.calls.filter(([, id]) => id === dm.privateIntake!.groupMessageId);
    expect(notices).toHaveLength(1);
    expect(notices[0][2]).not.toContain('请检查支付状态');
    expect(mocks.update.mock.calls.some(([, id, card]) => id === dm.messageId && card.includes('/client/chat/open?openChatId=oc_created'))).toBe(true);
  });

  it('uses the preset directly in the DM and creates one ticket without private content', async () => {
    const { dm, groups, act } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    fetcher.mockResolvedValue(response({ oncall_flow_id: '123', open_chat_id: 'oc_created' }));
    for (let i = 0; i < 2; i++) await handleOncallGroupAction(act('oncall_group_create'), 'app');
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0]![1].body)).toMatchObject({
      type_id: 999, region: 'legacy', trigger_message: '用户通过私聊发起人工 Oncall',
    });
    expect(groups.getRequest(dm)).toMatchObject({ status: 'succeeded', forwardMode: 'none', messageIdsSnapshot: [] });
    expect(mocks.detail).not.toHaveBeenCalled();
    expect(mocks.reply).toHaveBeenCalledOnce();
    const [, anchor, raw, type, inThread] = mocks.reply.mock.calls[0];
    expect([anchor, type, inThread]).toEqual(['om_public_question', 'interactive', true]);
    const button = JSON.parse(raw).body.elements[1].columns[0].elements[0];
    expect(button.text.content).toBe('进入人工 Oncall 群');
    expect(button.behaviors).toEqual([{ type: 'open_url', default_url: await mocks.invite.mock.results[0].value }]);
    expect(mocks.forward).not.toHaveBeenCalled();
    expect(mocks.update.mock.calls.at(-1)?.[2]).toContain('oc_created');
  });

  it.each(['merge', 'individual'] as const)('forwards only the submitted private consultation to its Oncall group (%s)', async mode => {
    const { dm, groups, act } = setupPrivateIntake();
    const now = Date.now();
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    mocks.bot.config.oncallGroup.forwardMode = mode;
    groups.registerTurn('app', dm.sessionId!, dm.questionId);
    groups.registerTurn('app', dm.sessionId!, 'om_quoted');
    mocks.thread.mockResolvedValue({ verifiedThread: false, messages: [
      { message_id: dm.questionId, create_time: now - 5000 },
      { message_id: 'om_file', parent_id: dm.questionId, msg_type: 'file', create_time: now - 4000 },
      { message_id: 'om_otherdm', create_time: now - 3000 },
      { message_id: dm.messageId, create_time: now - 1000 },
      { message_id: 'om_later', parent_id: dm.questionId, create_time: now + 60_000 },
    ] });
    mocks.detail.mockResolvedValue({ items: [{ message_id: 'om_quoted', chat_id: dm.chatId, create_time: now - 2000 }] });
    mocks.merge.mockResolvedValue({ messageId: 'om_merged', invalidMessageIds: [] });
    fetcher.mockResolvedValue(response({ oncall_flow_id: '123', open_chat_id: 'oc_created' }));
    await handleOncallGroupAction(act('oncall_group_create'), 'app');
    const ids = [dm.questionId, 'om_file', 'om_quoted', dm.messageId];
    expect(groups.getRequest(dm)).toMatchObject({ status: 'succeeded', forwardMode: mode, messageIdsSnapshot: ids, forwarded: ids });
    if (mode === 'merge') {
      expect(mocks.merge).toHaveBeenCalledWith('app', ids, 'oc_created', expect.any(String));
      expect(mocks.forward).not.toHaveBeenCalled();
    } else {
      expect(mocks.forward.mock.calls.map(([, id, chat]) => [id, chat])).toEqual(ids.map(id => [id, 'oc_created']));
      expect(mocks.merge).not.toHaveBeenCalled();
    }
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(mocks.reply.mock.calls[0].slice(1, 3)).toEqual(['om_public_question', expect.stringContaining('进入人工 Oncall 群')]);
  });

  it.each(['pending', 'unknown'] as const)('stops querying an unconfirmed %s create after the existing 24-hour window', async status => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { dm, groups } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    const target = { endpoint: 'https://oncall.example.test/api/inf/v1/chat/', tenantId: 12, typeId: 999, region: 'legacy', emailDomain: 'example.test' };
    groups.claim(dm, 'ou_owner', { cutoffMs: Date.now(), messageIds: [], forwardMode: 'none' },
      { target, username: 'owner', region: target.region, typeId: target.typeId });
    const attemptId = groups.getRequest(dm)!.attemptId!;
    if (status === 'unknown') groups.finish(dm, { status }, attemptId);
    vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
    await retryPendingOncallHandoffs('app');
    expect(fetcher).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(groups.getRequest(dm)?.status).toBe(status);
    expect(groups.pendingHandoffs('app')).toEqual([]);
  });

  it('recovers a pending original-thread invitation a day after native adoption and settles it once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { dm, groups } = setupPrivateIntake();
    groups.adoptNativeGroup(dm, 'ou_owner', { flowId: '123', openChatId: 'oc_created' },
      { cutoffMs: Date.now(), messageIds: [], forwardMode: 'none' });
    mocks.reply.mockRejectedValueOnce(new Error('network timeout'));
    await expect(prepareOncallGroupInvite(dm)).rejects.toThrow('network timeout');
    expect(groups.getRequest(dm)?.pendingOriginReplyTo).toBe('om_public_question');
    vi.setSystemTime(Date.now() + 25 * 60 * 60_000);
    await retryPendingOncallHandoffs('app');
    await prepareOncallGroupInvite(dm);
    expect(mocks.reply).toHaveBeenCalledTimes(2);
    expect(mocks.reply.mock.calls[1][5]).toBe(mocks.reply.mock.calls[0][5]);
    expect(mocks.invite).toHaveBeenCalledOnce();
    expect(groups.getRequest(dm)?.pendingOriginReplyTo).toBeUndefined();
    expect(groups.pendingHandoffs('app')).toEqual([]);
  });

  it('withholds configured private forwarding and the origin invitation after source access is revoked', async () => {
    const { dm, groups } = setupPrivateIntake();
    groups.adoptNativeGroup(dm, 'ou_owner', { flowId: '123', openChatId: 'oc_created' },
      { cutoffMs: Date.now(), messageIds: [dm.questionId], forwardMode: 'individual' });
    mocks.sourceMembers.mockResolvedValue(new Set());
    await expect(prepareOncallGroupInvite(dm)).rejects.toThrow('暂时无法确认咨询权限');
    await expect(forwardOncallConversation(dm)).rejects.toThrow('暂时无法确认咨询权限');
    expect(mocks.invite).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(mocks.forward).not.toHaveBeenCalled();
    expect(mocks.merge).not.toHaveBeenCalled();
    expect(groups.getRequest(dm)).toMatchObject({ pendingOriginReplyTo: 'om_public_question', messageIdsSnapshot: [dm.questionId] });
    expect(groups.getRequest(dm)?.forwarded).toBeUndefined();
    expect(groups.getRequest(dm)?.forwarding).toBeUndefined();
  });

  it.each(['group root', 'DM follow-up', 'missing text', 'different sender'])('prefills only the triggering user question (%s)', async scenario => {
    const root = scenario === 'group root';
    const { act } = setupPrivateIntake(root ? 'om_dm_root' : 'om_dmquestion');
    const id = root ? 'om_public_question' : 'om_dmquestion';
    const expected = ['missing text', 'different sender'].includes(scenario) ? '' : '报销状态为何未更新？';
    mocks.detail.mockResolvedValue({ items: [{ message_id: id, chat_id: root ? 'oc_source' : 'oc_dm',
      sender: { id: scenario === 'different sender' ? 'ou_other' : 'ou_owner', sender_type: 'user' },
      mentions: [{ id: 'ou_bot', id_type: 'open_id', key: '@_user_1', name: '助手' }], msg_type: 'post',
      body: { content: JSON.stringify({ content: [[{ tag: 'at', user_name: '助手' },
        { tag: 'text', text: scenario === 'missing text' ? '' : ' 报销状态为何未更新？' }]] }) } }] });
    const sidebar = new URL('https://oncall.example.test/chat?tenant=12');
    fetcher.mockImplementation(async (url: string) => {
      if (url.includes('lark_dialog_url')) return response({
        lark_dialog_url: `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(sidebar.href)}`,
      });
      if (url.includes('/workflow/')) return response({ tenant_id: 12, type_id: 34, config: '[{}]' });
      return response({ region: { cn: [category] } });
    });
    expect((await handleOncallGroupAction(act('oncall_group_create'), 'app')).toast.type).toBe('info');
    const card = await choosePublishedCategory('oc_dm');
    const [open, cancel] = card.body.elements.at(-1).columns.map((column: any) => column.elements[0].behaviors[0]);
    const page = new URL(new URL(open.default_url).searchParams.get('url')!);
    expect(page.searchParams.get('query')).toBe(expected || '申请人工 Oncall');
    expect(page.searchParams.get('context')).toBe(JSON.stringify({ trigger_message: expected }));
    const attempts = await new OncallFormStore(dir).use('app', cancel.value.draftId, 'ou_owner',
      async draft => draft.nativeSubmission?.attempts);
    expect(attempts).toHaveLength(1);
    expect(attempts?.[0]?.forwardMode).toBe('merge');
    expect(mocks.detail).toHaveBeenCalledExactlyOnceWith('app', id, { userIdType: 'open_id', userCardContent: false });
  });

  it('refreshes an issued hosted link after the original question becomes available', async () => {
    vi.stubEnv('BOTMUX_PUBLIC_URL', 'https://dashboard.example.test');
    const { act } = setupPrivateIntake('om_dm_root');
    fetcher.mockImplementation(async (url: string) => {
      if (url.includes('lark_dialog_url')) return response({ lark_dialog_url:
        'https://applink.feishu.cn/client/web_url/open?url=' + encodeURIComponent('https://oncall.example.test/chat?context=&tenant=12') });
      if (url.includes('/workflow/')) return response({ tenant_id: 12, type_id: 34, config: '[{}]' });
      return response({ region: { cn: [category] } });
    });
    const forms = new OncallFormStore(dir);
    const open = () => handleOncallGroupAction(act('oncall_group_create'), 'app');
    expect((await open()).toast.type).toBe('info');
    await choosePublishedCategory('oc_dm');
    const first = forms.pendingNativeSubmissions('app')[0]!;
    const token = first.nativeSubmission!.attempts[0]!.sidebarLink!.token;
    mocks.detail.mockResolvedValue({ items: [{ message_id: 'om_public_question', chat_id: 'oc_source',
      sender: { sender_type: 'user', id: 'ou_owner' }, msg_type: 'text', body: { content: '{"text":"发票查询"}' } }] });
    expect((await open()).toast.type).toBe('info');
    const current = forms.pendingNativeSubmissions('app')[0]!;
    expect(current.nativeSubmission!.attempts).toHaveLength(1);
    const href = forms.readNativeSidebarLink('app', first.id, token, () => mocks.bot.config.oncallGroup)!;
    const page = new URL(new URL(href).searchParams.get('url')!);
    expect(JSON.parse(page.searchParams.get('context')!)).toEqual({ trigger_message: '发票查询' });
  });

  it('keeps an old DM card usable after returning to public intake while preserving owner isolation', async () => {
    const { act } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.privateIntakeChatIds = [];
    expect((await handleOncallGroupAction(act('oncall_group_create'), 'app')).toast.type).toBe('info');
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.reply.mock.calls[0]?.[1]).toBe('om_dmanswer');
    expect((await handleOncallGroupAction(act('oncall_group_create', undefined, 'ou_other'), 'app')).toast.type).toBe('error');
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.detail).not.toHaveBeenCalled(); expect(mocks.userReceipt).not.toHaveBeenCalled();
  });

  it.each(['removed', 'lookup_failed'] as const)('rejects direct private creation when source membership is %s', async reason => {
    const { act } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    if (reason === 'removed') mocks.sourceMembers.mockResolvedValue(new Set());
    else mocks.sourceMembers.mockRejectedValue(new Error('roster unavailable'));
    const result = await handleOncallGroupAction(act('oncall_group_create'), 'app');
    expect(result.toast).toMatchObject({ type: 'error', content: '暂时无法确认咨询权限，请联系原群管理员。' });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('rejects a private form submission after source-group membership is revoked', async () => {
    const { act } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    await handleOncallGroupAction(act('oncall_group_create'), 'app');
    const card = await choosePublishedCategory('oc_dm');
    const current = card.body.elements.at(-1).columns[0].elements[0].behaviors[0].value;
    mocks.sourceMembers.mockResolvedValue(new Set());
    const submit = act('oncall_group_form_botmux_submit', { id: current.draftId, version: current.version, messageId: 'om_public' });
    submit.action.form_value = {};
    const result = await handleOncallFormAction(submit, 'app');
    expect(result.toast).toMatchObject({ type: 'error', content: '暂时无法确认咨询权限，请联系原群管理员。' });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('rechecks source membership immediately before direct creation', async () => {
    const { act } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    mocks.sourceMembers.mockResolvedValueOnce(new Set(['ou_owner'])).mockResolvedValueOnce(new Set());
    const result = await handleOncallGroupAction(act('oncall_group_create'), 'app');
    expect(result.toast).toMatchObject({ type: 'error', content: '暂时无法确认咨询权限，请联系原群管理员。' });
    expect(mocks.sourceMembers).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('rechecks source membership after a private form selection settles', async () => {
    const { act } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    await handleOncallGroupAction(act('oncall_group_create'), 'app');
    const card = await choosePublishedCategory('oc_dm');
    const current = card.body.elements.at(-1).columns[0].elements[0].behaviors[0].value;
    mocks.sourceMembers.mockReset().mockResolvedValueOnce(new Set(['ou_owner'])).mockResolvedValueOnce(new Set());
    const submit = act('oncall_group_form_botmux_submit', { id: current.draftId, version: current.version, messageId: 'om_public' });
    submit.action.form_value = {};
    const result = await handleOncallFormAction(submit, 'app');
    expect(result.toast).toMatchObject({ type: 'error', content: '暂时无法确认咨询权限，请联系原群管理员。' });
    expect(mocks.sourceMembers).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

  it('retires a private classification form when classify mode changes to direct', async () => {
    const { act } = setupPrivateIntake();
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    await handleOncallGroupAction(act('oncall_group_create'), 'app');
    const card = await choosePublishedCategory('oc_dm');
    const current = card.body.elements.at(-1).columns[0].elements[0].behaviors[0].value;
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    const submit = act('oncall_group_form_botmux_submit', { id: current.draftId, version: current.version, messageId: 'om_public' });
    submit.action.form_value = {};
    const result = await handleOncallFormAction(submit, 'app');
    expect(result.toast).toMatchObject({ type: 'error', content: '转人工配置已变更，请重新打开入口' });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
  });

});

describe('direct Oncall confirmation', () => {
  it('puts a native open_url on the original answer and repairs an old callback without publishing another message', async () => {
    mocks.bot.config.oncallGroup.formDisplay = 'native';
    const page = new URL('https://oncall.example.test/chat?tenant=12');
    fetcher.mockResolvedValue(response({ lark_dialog_url: `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(page.href)}` }));
    const result = await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(mocks.update).not.toHaveBeenCalled();
    await result.afterAck();
    expect(mocks.update).toHaveBeenCalledWith('app', source.messageId, expect.any(String), expect.objectContaining({ beforeWrite: expect.any(Function) }));
    const card = JSON.parse(mocks.update.mock.calls.at(-1)![2]);
    const button = card.body.elements.at(-1).columns.at(-1).elements[0];
    expect(button.behaviors[0].type).toBe('open_url');
    expect(new URL(button.behaviors[0].default_url).searchParams.get('mode')).toBe('sidebar-semi');
    expect(new OncallGroupStore(dir).findSource('app', source.messageId)?.nativeLink).toBe(button.behaviors[0].default_url);
    expect(mocks.reply).not.toHaveBeenCalled(); expect(mocks.ephemeral).not.toHaveBeenCalled();
    expect(mocks.sender).not.toHaveBeenCalled(); expect(mocks.forward).not.toHaveBeenCalled();
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
  });
  it('adds native confirmation only to the direct create action, with named destination and forwarding scope', async () => {
    fetcher.mockImplementation(async (url: string) => response(url.includes('/tenant/') ? { id: 12, name: '测试业务线' } : { region: { legacy: [{ ...category, id: 999, name: '付款问题' }] } }));
    await loadOncallPresetOptions(dir, 'app', 12);
    const compose = () => JSON.parse(attachOncallGroupButton(JSON.stringify({ schema: '2.0', body: { elements: [] } }), mocks.bot.config.oncallGroup, source.chatId, 'group',
      { appId: 'app', sessionId: 'session', questionId: source.questionId, phase: 'final', messageId: source.messageId })).body.elements[0].columns.at(-1).elements[0];
    mocks.bot.config.oncallGroup.flowMode = 'direct'; mocks.bot.config.oncallGroup.forwardMode = 'none';
    const button = compose();
    expect(button.confirm).toMatchObject({ title: { tag: 'plain_text' }, text: { tag: 'plain_text' } });
    expect(button.confirm.text.content).toContain('测试业务线'); expect(button.confirm.text.content).toContain('付款问题');
    expect(button.behaviors).toEqual([{ type: 'callback', value: { action: 'oncall_group_create' } }]);
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
    mocks.bot.config.oncallGroup.flowMode = 'classify'; expect(compose().confirm).toBeUndefined();
    const groups = new OncallGroupStore(dir); groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now(), forwardMode: 'none' });
    groups.finish(source, { status: 'succeeded', openChatId: 'oc_created', inviteLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created' }, groups.getRequest(source)!.attemptId);
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    expect(compose().confirm).toBeUndefined(); expect(compose().behaviors[0].type).toBe('open_url');
  });
});

describe('personal Oncall form callbacks', () => {
  it('uses the shared identity app for both opening and submitting a classified form', async () => {
    mocks.bot.config.oncallGroup.identitySource = 'shared';
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    vi.stubEnv('ONCALL_IDENTITY_APP_ID', 'cli_directory'); vi.stubEnv('ONCALL_IDENTITY_APP_SECRET', 'form-directory-secret');
    mocks.identityRequest.mockImplementation(async ({ url }) => url.includes('/tenant/') ? { code: 0, data: { tenant: { tenant_key: 'tenant' } } }
      : { code: 0, data: { user: { user_id: 'real_user', email: 'actual@example.test' } } });
    const callback = event('oncall_group_create'); callback.operator.user_id = 'real_user'; callback.operator.tenant_key = 'tenant';
    await handleOncallGroupAction(callback, 'app');
    await choosePublishedCategory(source.chatId);
    const d = draft();
    const submit = event('oncall_group_form_submit', d); submit.operator = callback.operator;
    fetcher.mockImplementation(async (url: string, options) => options?.method === 'POST'
      ? response({ oncall_flow_id: 123, open_chat_id: 'oc_created' })
      : url.includes('/workflow/') ? response({ tenant_id: 12, type_id: 34, config: '[]' }) : response({ region: { cn: [category] } }));
    await handleOncallFormAction(submit, 'app');
    expect(mocks.sender).not.toHaveBeenCalled();
    const post = fetcher.mock.calls.find(([, options]) => options?.method === 'POST');
    expect(post?.[1].headers['x-api-user']).toBe('actual');
    expect(new OncallGroupStore(dir).getRequest(source)?.status).toBe('succeeded');
  });
  it('rejects unsupported p2p containers without publishing a form or a ticket', async () => {
    mocks.mode.mockResolvedValue('p2p');
    expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('error');
    expect(mocks.reply).not.toHaveBeenCalled(); expect(mocks.ephemeral).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
  });
  it('publishes the thread classification card for both group and topic containers and cancellation never creates a ticket', async () => {
    expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('info');
    expect(mocks.reply).toHaveBeenCalledWith('app', 'om_reply', expect.any(String), 'interactive', true, expect.any(String));
    expect(mocks.ephemeral).not.toHaveBeenCalled();
    const d = draft();
    const cancelled = await handleOncallFormAction(event('oncall_group_form_cancel', d), 'app');
    expect(cancelled.toast.type).toBe('info');
    await cancelled.afterAck();
    expect(mocks.update).toHaveBeenCalledWith('app', 'om_public', expect.stringContaining('已取消'));
    expect(fetcher.mock.calls.every(call => !call[1]?.method || call[1].method === 'GET')).toBe(true);
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
  });
  it('rejects a different owner, stale version and changed configuration before any platform write', async () => {
    const d = draft();
    expect((await handleOncallFormAction(event('oncall_group_form_submit', d, 'ou_other'), 'app')).toast.type).toBe('error');
    expect((await handleOncallFormAction(event('oncall_group_form_submit', { ...d, version: 99 }), 'app')).toast.type).toBe('error');
    mocks.bot.config.oncallGroup.formDisplay = 'native';
    expect((await handleOncallFormAction(event('oncall_group_form_submit', d), 'app')).toast.type).toBe('error');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('keeps a rejected classified request on the form path instead of using the legacy fixed category', async () => {
    const store = new OncallGroupStore(dir); store.claim(source); store.finish(source, { status: 'failed' }, store.getRequest(source)!.attemptId);
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.ephemeral).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.every(call => !call[1]?.method || call[1].method === 'GET')).toBe(true);
  });
  it('allows an authenticated owner to cancel a classification form after the feature is disabled', async () => {
    const d = draft(); mocks.bot.config.oncallGroup.enabled = false;
    const cancelled = await handleOncallFormAction(event('oncall_group_form_cancel', d), 'app');
    expect(cancelled.toast.type).toBe('info');
    await cancelled.afterAck();
    expect(mocks.update).toHaveBeenCalledWith('app', 'om_public', expect.stringContaining('已取消'));
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('restores the existing group link after feedback and does not reactivate an older source', () => {
    const store = new OncallGroupStore(dir); store.claim(source); store.finish(source, { status: 'succeeded', openChatId: 'oc_created', inviteLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created' }, store.getRequest(source)!.attemptId);
    const base = { schema: '2.0', body: { elements: [] } };
    const restored = reconcileOncallReplyCard('app', source.messageId, base);
    const button = restored.body.elements[0].columns.at(-1).elements.find((e: any) => e.tag === 'button');
    expect(button.behaviors[0].type).toBe('open_url'); expect(button.behaviors[0].default_url).toContain('oc_created');
    store.registerTurn('app', 'session', 'om_next'); store.recordSource({ ...source, questionId: 'om_next', messageId: 'om_new' });
    expect(reconcileOncallReplyCard('app', source.messageId, restored).body.elements[0].columns.at(-1).elements[0].behaviors[0].default_url).toContain('oc_created');
  });
  it('folds legacy private_card config into thread_card and ignores retired private drafts when reopening', async () => {
    (mocks.bot.config.oncallGroup as any).formDisplay = 'private_card';
    const legacy = new OncallFormStore(dir).open({ appId: 'app', ownerOpenId: 'ou_owner', source, choices: { regions: { cn: [category] } }, region: 'cn', typeId: 34, priority: 'P2', description: 'question', visibility: 'private', messageId: 'om_legacy_private' });
    // Stale action on a retired ephemeral draft is rejected without calling ephemeral APIs.
    expect((await handleOncallFormAction(event('oncall_group_form_submit', legacy), 'app')).toast.type).toBe('error');
    // Reopening from the reply card publishes a fresh standard thread card instead of reusing the legacy private draft.
    const opened = await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(opened.toast.type).toBe('info');
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(mocks.ephemeral).not.toHaveBeenCalled();
    const fresh = draft();
    expect(fresh.id).not.toBe(legacy.id);
    expect(fresh.visibility).toBe('thread');
  });
  it('refreshes every card in the session after creating its shared group', async () => {
    const base = { schema: '2.0', body: { elements: [] } };
    const groups = new OncallGroupStore(dir);
    const second = { ...source, questionId: 'om_next', messageId: 'om_newest', turnNumber: 2, cardJson: JSON.stringify(base) };
    groups.registerTurn('app', 'session', second.questionId); groups.recordSource(second);
    groups.claim(second, 'ou_owner', { messageIds: [], cutoffMs: Date.now(), forwardMode: 'none' });
    groups.finish(second, { status: 'succeeded', openChatId: 'oc_created', inviteLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created' }, groups.getRequest(second)!.attemptId);
    await refreshOncallSessionCard(second);
    expect(mocks.update.mock.calls.map(call => call[1]).sort()).toEqual(['om_newest', 'om_reply']);
    for (const [, , raw] of mocks.update.mock.calls) {
      const button = JSON.parse(raw).body.elements[0].columns.at(-1).elements[0];
      expect(button.behaviors[0]).toMatchObject({ type: 'open_url', default_url: expect.stringContaining('oc_created') });
    }
    expect(groups.getRequest(source)?.openChatId).toBe('oc_created');
    expect(groups.pendingHandoffs('app')).toHaveLength(0);
    const fresh = attachOncallGroupButton(JSON.stringify(base), mocks.bot.config.oncallGroup, source.chatId, 'group',
      { appId: 'app', sessionId: 'new_session', questionId: 'om_fresh', phase: 'final' });
    expect(JSON.parse(fresh).body.elements[0].columns.at(-1).elements[0].behaviors[0].type).toBe('callback');
  });
  it('retains session state when an older round redraws after a newer one', () => {
    const base = { schema: '2.0', body: { elements: [] } };
    const groups = new OncallGroupStore(dir);
    groups.registerTurn('app', 'session', 'om_next');
    groups.recordSource({ ...source, questionId: 'om_next', messageId: 'om_newest', turnNumber: 2 });
    groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now(), forwardMode: 'none' });
    groups.finish(source, { status: 'succeeded', openChatId: 'oc_created', inviteLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created' }, groups.getRequest(source)!.attemptId);
    recordOncallGroupDelivery(dir, { ...source, turnNumber: 1, card: base });
    expect(groups.latest('app', 'session')?.messageId).toBe('om_newest');
    const card = reconcileOncallReplyCard('app', source.messageId, base);
    expect(card.body.elements[0].columns.at(-1).elements[0].behaviors[0].default_url).toContain('oc_created');
  });
});

describe('original conversation handoff', () => {
  it('stops an initial handoff when disabled during a send and resumes only the remainder after re-enabling', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    mocks.bot.config.oncallGroup.flowMode = 'direct';
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: 'om_question', create_time: '100' }, { message_id: 'om_reply', create_time: '200' },
    ] });
    fetcher.mockResolvedValue(response({ oncall_flow_id: '123', open_chat_id: 'oc_created' }));
    mocks.forward.mockImplementationOnce(async () => { mocks.bot.config.oncallGroup.enabled = false; return 'om_firstReceipt'; });
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(mocks.forward.mock.calls.map(call => call[1])).toEqual(['om_question']);
    mocks.bot.config.oncallGroup.enabled = true;
    await retryPendingOncallHandoffs('app');
    expect(mocks.forward.mock.calls.map(call => call[1])).toEqual(['om_question', 'om_reply']);
  });
  it('isolates a registered new session before its first reply card has been published', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    new OncallGroupStore(dir).registerTurn('app', 'new-session', 'om_newquestion', { chatId: source.chatId, rootId: source.rootId });
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: 'om_question', create_time: '100' }, { message_id: 'om_reply', create_time: '200' },
      { message_id: 'om_newquestion', create_time: '300' }, { message_id: 'om_newfile', create_time: '400' },
    ] });
    expect((await snapshotOncallConversation(source)).messageIds).toEqual(['om_question', 'om_reply']);
  });
  it('collects all rounds and excludes a later new session in the same topic', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    const groups = new OncallGroupStore(dir);
    const second = { ...source, questionId: 'om_q2', messageId: 'om_a2' };
    groups.registerTurn('app', 'session', second.questionId); groups.recordSource(second);
    const fresh = { ...source, sessionId: 'fresh', questionId: 'om_q3', messageId: 'om_a3' };
    groups.registerTurn('app', 'fresh', fresh.questionId); groups.recordSource(fresh);
    groups.recordSource({ ...source, messageId: 'om_lateOld' });
    const control = new OncallFormStore(dir).open({ appId: 'app', ownerOpenId: 'ou_owner', source,
      choices: { regions: {} }, region: '', priority: 'P2', description: '', messageId: 'om_form' });
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: 'om_question', create_time: '100' }, { message_id: 'om_reply', create_time: '200' },
      { message_id: control.messageId, create_time: '250' }, { message_id: 'om_q2', create_time: '300' },
      { message_id: 'om_image', create_time: '350' }, { message_id: 'om_a2', create_time: '400' },
      { message_id: 'om_q3', create_time: '500' }, { message_id: 'om_a3', create_time: '600' },
      { message_id: 'om_lateOld', create_time: '550' },
    ] });
    expect((await snapshotOncallConversation(second)).messageIds).toEqual(['om_question', 'om_reply', 'om_q2', 'om_image', 'om_a2']);
    expect((await snapshotOncallConversation(fresh)).messageIds).toEqual(['om_q3', 'om_a3']);
  });
  it('adopts the per-question record and forwards only missing earlier rounds at the original cutoff', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    const groups = new OncallGroupStore(dir);
    const second = { ...source, questionId: 'om_q2', messageId: 'om_a2', cardJson: source.cardJson };
    groups.registerTurn('app', 'session', second.questionId); groups.recordSource(second);
    const key = createHash('sha256').update(JSON.stringify(['app', source.chatId, second.questionId])).digest('hex');
    mkdirSync(join(dir, 'oncall-groups', 'requests'), { recursive: true });
    writeFileSync(join(dir, 'oncall-groups', 'requests', key + '.json'), JSON.stringify({ status: 'succeeded', questionId: second.questionId,
      sourceMessageId: second.messageId, openChatId: 'oc_created', attemptId: 'attempt', submittedAtMs: 500, forwardMode: 'merge',
      messageIdsSnapshot: ['om_q2', 'om_a2'], forwarded: ['om_q2', 'om_a2'], forwardedMessageIds: { om_q2: 'om_oldbatch', om_a2: 'om_oldbatch' } }));
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: 'om_question', create_time: '100' }, { message_id: 'om_reply', create_time: '200' },
      { message_id: 'om_q2', create_time: '300' }, { message_id: 'om_a2', create_time: '400' }, { message_id: 'om_later', create_time: '600' },
    ] });
    mocks.merge.mockResolvedValue({ messageId: 'om_newbatch', invalidMessageIds: [] });
    expect(groups.getRequest(source)?.conversationScopePending).toBe(true);
    await forwardOncallConversation(second);
    expect(mocks.merge.mock.calls.map(call => call[1])).toEqual([['om_question', 'om_reply']]);
    const restored = new OncallGroupStore(dir);
    expect(restored.getRequest(source)).toMatchObject({ openChatId: 'oc_created', conversationScopePending: false, forwardedMessageIds: { om_q2: 'om_oldbatch', om_a2: 'om_oldbatch' } });
    expect(restored.getRequest(source)?.messageIdsSnapshot).toEqual(['om_question', 'om_reply', 'om_q2', 'om_a2']);
    await forwardOncallConversation(source);
    expect(mocks.merge).toHaveBeenCalledTimes(1);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('resolves a legacy uncertain batch with its original UUID before forwarding missing prior rounds', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    const groups = new OncallGroupStore(dir);
    const second = { ...source, questionId: 'om_q2', messageId: 'om_a2' };
    groups.registerTurn('app', 'session', second.questionId); groups.recordSource(second);
    const key = createHash('sha256').update(JSON.stringify(['app', source.chatId, second.questionId])).digest('hex');
    mkdirSync(join(dir, 'oncall-groups', 'requests'), { recursive: true });
    writeFileSync(join(dir, 'oncall-groups', 'requests', key + '.json'), JSON.stringify({ status: 'succeeded', questionId: second.questionId,
      sourceMessageId: second.messageId, openChatId: 'oc_created', attemptId: 'attempt', submittedAtMs: 500, forwardMode: 'merge',
      messageIdsSnapshot: ['om_q2', 'om_a2'], forwarding: { messageId: 'om_q2', messageIds: ['om_q2', 'om_a2'], startedAtMs: 500 } }));
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: 'om_question', create_time: '100' }, { message_id: 'om_reply', create_time: '200' },
      { message_id: 'om_q2', create_time: '300' }, { message_id: 'om_a2', create_time: '400' },
    ] });
    mocks.merge.mockResolvedValue({ messageId: 'om_batch', invalidMessageIds: [] });
    await forwardOncallConversation(second);
    expect(mocks.merge.mock.calls.map(call => call[1])).toEqual([['om_q2', 'om_a2'], ['om_question', 'om_reply']]);
    const originalUuid = createHash('sha256').update(JSON.stringify(['attempt', ['merge', ['om_q2', 'om_a2']]])).digest('hex').slice(0, 32);
    expect(mocks.merge.mock.calls[0][3]).toBe(originalUuid);
    expect(groups.getRequest(second)?.forwarded).toHaveLength(4);
  });
  it('includes non-triggering public image and attachment messages in chronological order and excludes a later turn', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: 'om_root', create_time: '50' }, { message_id: 'om_question', create_time: '100' },
      { message_id: 'om_image', create_time: '200', msg_type: 'image' }, { message_id: 'om_reply', create_time: '300' },
      { message_id: 'om_file', create_time: '400', msg_type: 'file' }, { message_id: 'om_later', create_time: '1100' },
    ] });
    expect(await snapshotOncallConversation(source)).toEqual({ forwardMode: 'individual', cutoffMs: 1000, messageIds: ['om_question', 'om_image', 'om_reply', 'om_file'] });
  });
  it('does not forward neighbouring sessions from a chat time window or an unverified thread fallback', async () => {
    const messages = [
      { message_id: 'om_question', create_time: '100' }, { message_id: 'om_foreign', create_time: '200' },
      { message_id: 'om_reply', create_time: '300' }, { message_id: 'om_file', parent_id: 'om_question', create_time: '400' },
    ];
    mocks.chat.mockResolvedValue(messages);
    expect((await snapshotOncallConversation({ ...source, rootId: undefined })).messageIds).toEqual(['om_question', 'om_reply', 'om_file']);
    mocks.thread.mockResolvedValue({ verifiedThread: false, messages });
    expect((await snapshotOncallConversation(source)).messageIds).toEqual(['om_question', 'om_reply', 'om_file']);
  });
  it('keeps an uncertain forward durable, retries with the same uuid inside the window, and blocks expired retries', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000);
    const store = new OncallGroupStore(dir); store.claim(source, 'ou_owner', { messageIds: ['om_question', 'om_reply'], cutoffMs: 1000 });
    const attempt = store.getRequest(source)!.attemptId; store.finish(source, { status: 'succeeded', openChatId: 'oc_created', inviteLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created' }, attempt);
    mocks.forward.mockRejectedValueOnce(new Error('timeout')); await forwardOncallConversation(source);
    expect(store.getRequest(source)?.forwarding?.messageId).toBe('om_question');
    await forwardOncallConversation(source);
    expect(mocks.forward.mock.calls[0][3]).toBe(mocks.forward.mock.calls[1][3]);
    expect(store.getRequest(source)?.forwarded).toEqual(['om_question', 'om_reply']);
    store.finish(source, { status: 'succeeded', forwarded: [], forwarding: { messageId: 'om_question', startedAtMs: 1000 } }, attempt);
    vi.setSystemTime(1000 + 60 * 60_000); const count = mocks.forward.mock.calls.length;
    await forwardOncallConversation(source);
    expect(mocks.forward).toHaveBeenCalledTimes(count); expect(store.getRequest(source)?.forwardingBlocked).toBe(true);
  });
});


describe('topic classification card and group handoff', () => {
  async function open() {
    mocks.bot.config.oncallGroup.formDisplay = 'thread_card'; mocks.mode.mockResolvedValue('topic');
    const result = await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(result.toast.type).toBe('info');
    const current = new OncallFormStore(dir).open({ appId: 'app', ownerOpenId: 'ou_owner', source, choices: { regions: { cn: [category] } }, region: 'cn', priority: 'P2', description: 'question' });
    expect(current.visibility).toBe('thread'); expect(current.messageId).toBe('om_public');
    return current;
  }
  it('waits for an explicit category even when the region has only one option', async () => {
    const d = await open();
    const elements = JSON.parse(mocks.reply.mock.calls[0]![2]).body.elements;
    const picker = elements[1].columns[1].elements[0];
    expect(picker.options).toHaveLength(1);
    expect(picker.placeholder.content).toBe('请选择问题分类');
    expect(picker.initial_option).toBeUndefined();
    expect(elements.at(-1).columns[0].elements[0].disabled).toBe(true);
    expect(fetcher.mock.calls.some(([url]) => url.includes('/workflow/'))).toBe(false);
    const submit = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
    expect(submit.toast.content).toContain('请完成问题区域和分类选择');
  });
  it('publishes a second ordinary card in the same topic and restricts interaction to its initiator', async () => {
    const d = await open();
    expect(mocks.reply).toHaveBeenCalledWith('app', 'om_reply', expect.any(String), 'interactive', true, d.id);
    expect(mocks.ephemeral).not.toHaveBeenCalled();
    expect((await handleOncallFormAction(event('oncall_group_form_submit', d, 'ou_other'), 'app')).toast.type).toBe('error');
    expect(fetcher.mock.calls.every(call => call[1]?.method !== 'POST')).toBe(true);
  });
  it('persists selection before ACK and recovers a lost post-ACK publication without applying stale input', async () => {
    const d = await open(); const e = event('oncall_group_form_category', d); e.action.option = '34';
    const result = await handleOncallFormAction(e, 'app');
    expect(result.toast.type).toBe('info'); expect(mocks.update).not.toHaveBeenCalled();
    await new OncallFormStore(dir).use('app', d.id, 'ou_owner', async current => {
      expect(current.version).toBe(1); expect(current.typeId).toBe(34);
    });
    // Simulate the deferred PATCH being lost: an old view only recovers state.
    e.action.option = 'invalid';
    const recovered = await handleOncallFormAction(e, 'app');
    expect(recovered.afterAck).toBeTypeOf('function');
    expect(mocks.update).not.toHaveBeenCalled();
    await recovered.afterAck();
    const submit = JSON.parse(mocks.update.mock.calls.at(-1)![2]).body.elements.at(-1).columns[0].elements[0];
    expect(submit.disabled).toBe(false); expect(submit.behaviors[0].value.version).toBe(1);
    await handleOncallGroupAction(event('oncall_group_create'), 'app');
    expect(mocks.reply).toHaveBeenCalledTimes(1); expect(mocks.update).toHaveBeenCalledTimes(2);
  });
  it('replays a cancelled terminal card after a lost post-ACK update without creating a ticket', async () => {
    const d = await open(); const e = event('oncall_group_form_cancel', d);
    const cancelled = await handleOncallFormAction(e, 'app');
    expect(mocks.update).not.toHaveBeenCalled();
    mocks.update.mockRejectedValueOnce(new Error('lost terminal update'));
    await expect(cancelled.afterAck()).rejects.toThrow();
    const recovered = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
    await recovered.afterAck();
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls.every(call => call[1]?.method !== 'POST')).toBe(true);
    expect((await handleOncallFormAction(event('oncall_group_form_cancel', d, 'ou_other'), 'app')).toast.type).toBe('error');
  });
  it('creates the selected category, waits for membership, resumes after restart and forwards only the original conversation', async () => {
    const d = await open(); const choose = event('oncall_group_form_category', d); choose.action.option = '34';
    await handleOncallFormAction(choose, 'app');
    const selected = { ...d, version: 1 };
    fetcher.mockImplementation(async (url: string, init: any) => url.endsWith('/chat/')
      ? response({ oncall_flow_id: '123', open_chat_id: 'oc_created' })
      : url.includes('/workflow/') ? response({ tenant_id: 12, type_id: 34, config: '[]' })
        : response({ region: { cn: [{ ...category, question_type_stage_list: ['doc_search', 'self_diagnose'] }] } }));
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: 'om_question', create_time: '100' }, { message_id: 'om_image', create_time: '200', msg_type: 'image' },
      { message_id: 'om_reply', create_time: '300' }, { message_id: 'om_file', create_time: '400', msg_type: 'file' },
      { message_id: 'om_public', create_time: '500', msg_type: 'interactive', body: { content: JSON.stringify({ elements: [{ tag: 'action', actions: [{ tag: 'select_static' }] }] }) } },
    ] });
    mocks.membership.mockResolvedValue(false);
    const result = await handleOncallFormAction(event('oncall_group_form_submit', selected), 'app');
    expect(result.toast.type).toBe('warning'); expect(mocks.forward).not.toHaveBeenCalled();
    await result.afterAck();
    expect(mocks.withdraw).toHaveBeenCalledWith('app', d.messageId, expect.objectContaining({ acceptWithdrawn: true }));
    expect(mocks.update.mock.calls.every(call => call[1] !== d.messageId)).toBe(true);
    const store = new OncallGroupStore(dir); expect(store.getRequest(source)).toMatchObject({ status: 'succeeded', openChatId: 'oc_created', handoffError: 'waiting_for_bot' });
    expect(store.pendingHandoffs('app')).toHaveLength(1);
    mocks.membership.mockResolvedValue(true); await retryPendingOncallHandoffs('app'); await refreshOncallSessionCard(source);
    expect(mocks.forward.mock.calls.map(call => call[1])).toEqual(['om_question', 'om_image', 'om_reply', 'om_file']);
    expect(store.pendingHandoffs('app')).toHaveLength(0);
    const creates = fetcher.mock.calls.filter(call => call[0].endsWith('/chat/'));
    expect(creates).toHaveLength(1); expect(JSON.parse(creates[0][1].body)).toMatchObject({ type_id: 34, region: 'cn', priority: 'P2' });
    expect(mocks.update.mock.calls.some(call => call[1] === 'om_reply' && call[2].includes('link_token=invite-oc_created'))).toBe(true);
    // A late callback leaves an already-retired form alone.
    const closed = await handleOncallFormAction(event('oncall_group_form_submit', selected), 'app');
    await closed.afterAck();
    expect(mocks.withdraw).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls.filter(call => call[0].endsWith('/chat/'))).toHaveLength(1);
  });
});


describe('preloaded custom-form confirmation', () => {
  const plain = { ...category, id: 56, workflow_id: 11 };
  async function openPrepared() {
    mocks.bot.config.oncallGroup.formDisplay = 'thread_card'; mocks.mode.mockResolvedValue('topic');
    fetcher.mockImplementation(async (url: string) => response(url.includes('/tools/')
      ? { lark_dialog_url: `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent('https://oncall.example.test/chat?tenant=12')}` }
      : url.includes('/workflow/') ? { tenant_id: 12, type_id: url.endsWith('/11') ? 56 : 34,
        config: url.endsWith('/11') ? '[]' : '[{"base":{"key":"custom","type":"input"}}]' }
        : { region: { cn: [category, plain] } }));
    const result = await handleOncallGroupAction(event('oncall_group_create'), 'app'); expect(result.toast.type).toBe('info');
    await choosePublishedCategory(source.chatId);
    return new OncallFormStore(dir).open({ appId: 'app', ownerOpenId: 'ou_owner', source, choices: { regions: { cn: [category, plain] } },
      region: 'cn', priority: 'P2', description: 'question' });
  }
  const primary = (raw: string) => JSON.parse(raw).body.elements.at(-1).columns[0].elements[0];
  const latest = (d: any) => new OncallFormStore(dir).use('app', d.id, 'ou_owner', async d => ({ ...d }));
  it('publishes the confirmation itself as a native sidebar URL, before any submit callback', async () => {
    const d = await openPrepared(); const button = primary(mocks.update.mock.calls.at(-1)![2]);
    expect(button).toMatchObject({ type: 'primary', disabled: false }); expect(button.behaviors[0].value).toBeUndefined();
    const outer = new URL(button.behaviors[0].default_url); const page = new URL(outer.searchParams.get('url')!);
    expect(outer.searchParams.get('mode')).toBe('sidebar-semi');
    expect(Object.fromEntries(page.searchParams)).toMatchObject({ type: '34', region: 'cn', level: 'P2', query: 'question' });
    expect(d.nativeFormLink).toBe(button.behaviors[0].default_url); expect(d.nativeEntry).toBeUndefined();
    expect(mocks.reply).toHaveBeenCalledOnce(); expect(mocks.update).toHaveBeenCalledOnce();
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
    expect(fetcher.mock.calls.every(call => call[1]?.method !== 'POST')).toBe(true);
  });
  it('keeps ordinary categories on the existing submit callback and restores the direct URL when returning to a custom category', async () => {
    let d = await openPrepared();
    const choose = event('oncall_group_form_category', d); choose.action.option = '56';
    await (await handleOncallFormAction(choose, 'app')).afterAck(); d = await latest(d);
    const button = primary(mocks.update.mock.calls.at(-1)![2]);
    expect(button.behaviors[0].default_url).toBeUndefined(); expect(button.behaviors[0].value).toMatchObject({ action: 'oncall_group_form_submit', version: d.version });
    expect(d.nativeFormLink).toBeUndefined();
    const restore = event('oncall_group_form_category', d); restore.action.option = '34';
    await (await handleOncallFormAction(restore, 'app')).afterAck();
    expect(primary(mocks.update.mock.calls.at(-1)![2]).behaviors[0].default_url).toBe((await latest(d)).nativeFormLink);
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
  });
  it('updates the preloaded priority before the confirmation is published', async () => {
    const d = await openPrepared(); const choose = event('oncall_group_form_priority', d); choose.action.option = 'P1';
    await (await handleOncallFormAction(choose, 'app')).afterAck();
    const page = new URL(new URL(primary(mocks.update.mock.calls.at(-1)![2]).behaviors[0].default_url).searchParams.get('url')!);
    expect(page.searchParams.get('level')).toBe('P1'); expect(mocks.reply).toHaveBeenCalledOnce();
  });
});

describe('Botmux custom Oncall form', () => {
  const input = (key: string, label: string, required = false) => ({
    base: { key, label, type: 'input', disabled: { sourceType: 'value', value: false }, ignoreReadonly: false,
      defaultValue: { sourceType: 'value', value: '' } },
    custom: { valueTrigger: 'onChange' },
    shown: { exist: { sourceType: 'value', value: true }, untouchable: { sourceType: 'value', value: false } },
    helper: {},
    ...(required ? { validate: { required: true } } : {}),
  });
  const fields = [input('biz_id1', '流程节点名称', true), input('biz_id2', '业务线')];
  const creates = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
  const plain = { ...category, id: 35, name: 'ordinary', workflow_id: 11 };
  const regional = { ...category, id: 36, name: 'regional', workflow_id: 12 };
  async function open(workflow: unknown[] = fields) {
    Object.assign(mocks.bot.config.oncallGroup, {
      customFormMode: 'botmux', formDisplay: 'thread_card',
    });
    mocks.mode.mockResolvedValue('topic');
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: source.questionId, create_time: '100' },
      { message_id: source.messageId, create_time: '200' },
    ] });
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return response({ oncall_flow_id: '123', open_chat_id: 'oc_created' });
      if (url.endsWith('/workflow/10')) return response({ tenant_id: 12, type_id: 34, config: JSON.stringify(workflow) });
      if (url.endsWith('/workflow/11')) return response({ tenant_id: 12, type_id: 35, config: '[]' });
      if (url.endsWith('/workflow/12')) return response({ tenant_id: 12, type_id: 36,
        config: JSON.stringify([{ base: { key: 'ref', type: 'input', label: '参考编号' } }]) });
      if (url.includes('/tools/')) return response({ lark_dialog_url: `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent('https://oncall.example.test/chat?tenant=12')}` });
      return response({ region: { cn: [category, plain], global: [regional] } });
    });
    expect((await handleOncallGroupAction(event('oncall_group_create'), 'app')).toast.type).toBe('info');
    await choosePublishedCategory(source.chatId);
    return draftForCurrentSource();
  }
  function draftForCurrentSource() {
    return new OncallFormStore(dir).open({ appId: 'app', ownerOpenId: 'ou_owner', source, choices: { regions: { cn: [category] } },
      region: 'cn', typeId: 34, priority: 'P2', description: 'question' });
  }
  function readCard(d: ReturnType<typeof draftForCurrentSource>) {
    const publish = d.visibility === 'thread' ? mocks.update : mocks.ephemeral;
    const card = JSON.parse(publish.mock.calls.at(-1)![d.visibility === 'thread' ? 2 : 3]);
    const elements = card.body?.elements ?? card.elements;
    return { draft: d, card: { ...card, elements }, form: elements.find((element: any) => element.tag === 'form') };
  }
  async function select(d: ReturnType<typeof draftForCurrentSource>, field: string, option: string) {
    const change = event(`oncall_group_form_${field}`, d);
    change.action.option = option;
    const result = await handleOncallFormAction(change, 'app');
    expect(result.toast.type).toBe('info');
    await result.afterAck?.();
    return readCard(draftForCurrentSource());
  }
  const formButtons = (form: any) => form.elements.at(-1).columns.map((column: any) => column.elements[0]);
  it('submits both configured fields once, then publishes the group link and forwards the conversation', async () => {
    const shown = readCard(await open());
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(creates()).toHaveLength(0);
    expect(shown.card.elements.find((element: any) => element.tag === 'column_set').columns.map((column: any) => column.elements[0].initial_option))
      .toEqual(['cn', '34', 'P2']);
    expect(shown.form.elements.slice(0, -1)).toMatchObject([
      { tag: 'input', name: 'oncall_field_0', required: true, label: { content: '流程节点名称' } },
      { tag: 'input', name: 'oncall_field_1', label: { content: '业务线' } },
    ]);
    expect(shown.form.elements.at(-1)).toMatchObject({ tag: 'column_set', flex_mode: 'none' });
    const buttons = formButtons(shown.form);
    expect(buttons).toMatchObject([
      { form_action_type: 'submit', behaviors: [{ type: 'callback', value: { action: 'oncall_group_form_botmux_submit', version: shown.draft.version } }] },
      { tag: 'interactive_container', behaviors: [{ type: 'callback', value: { action: 'oncall_group_form_cancel', version: shown.draft.version } }] },
    ]);
    const submit = event('oncall_group_form_botmux_submit', shown.draft);
    submit.action.value = buttons[0].behaviors[0].value;
    submit.action.form_value = { oncall_field_0: '结账', oncall_field_1: '核算' };
    const respond = fetcher.getMockImplementation()!;
    let finishCreate!: (response: Response) => void;
    const pendingCreate = new Promise<Response>(resolve => { finishCreate = resolve; });
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST' ? pendingCreate : respond(url, init));
    const submitted = await handleOncallFormAction(submit, 'app');
    expect(submitted.toast).toMatchObject({ type: 'info' });
    expect(mocks.withdraw).not.toHaveBeenCalled();
    expect(new OncallGroupStore(dir).getRequest(source)?.status).toBe('pending');
    expect((await handleOncallFormAction(submit, 'app')).toast.type).toBe('info');
    const finishing = submitted.afterAck();
    try {
      await vi.waitFor(() => {
        expect(mocks.update.mock.calls.some(([, messageId, raw]) => messageId === shown.draft.messageId && raw.includes('正在发起人工 Oncall…'))).toBe(true);
      });
      expect(mocks.withdraw).not.toHaveBeenCalled();
      expect(new OncallGroupStore(dir).getRequest(source)?.status).toBe('pending');
      expect(mocks.forward).not.toHaveBeenCalled();
    } finally {
      finishCreate(response({ oncall_flow_id: '123', open_chat_id: 'oc_created' }));
      await finishing;
    }
    expect(mocks.withdraw).toHaveBeenCalledWith('app', shown.draft.messageId, expect.objectContaining({ acceptWithdrawn: true }));
    await handleOncallFormAction(submit, 'app');
    expect(creates()).toHaveLength(1);
    expect(mocks.withdraw).toHaveBeenCalledOnce();
    const body = JSON.parse(creates()[0][1].body);
    expect(JSON.parse(body.workflow_config)).toEqual({
      biz_id1: { value: '结账', name: 'biz_id1', type: 'input' },
      biz_id2: { value: '核算', name: 'biz_id2', type: 'input' },
    });
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'succeeded', openChatId: 'oc_created', formClosePending: false });
    expect(mocks.update.mock.calls.some(call => call[1] === source.messageId && call[2].includes('link_token=invite-oc_created'))).toBe(true);
    expect(mocks.forward.mock.calls.map(call => call[1])).toEqual([source.questionId, source.messageId]);
  });
  it('keeps the form open with error feedback and preserved input after a confirmed create rejection', async () => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    let finishCreate!: (response: Response) => void;
    const pendingCreate = new Promise<Response>(resolve => { finishCreate = resolve; });
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST' ? pendingCreate : respond(url, init));
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '结账', oncall_field_1: '核算' };
    const accepted = await handleOncallFormAction(submit, 'app');
    const finished = expect(accepted.afterAck()).rejects.toThrow();
    try {
      await vi.waitFor(() => {
        expect(mocks.update.mock.calls.some(([, messageId, raw]) => messageId === d.messageId && raw.includes('正在发起人工 Oncall…'))).toBe(true);
      });
    } finally {
      finishCreate(new Response('{}', { status: 400 }));
      await finished;
    }
    expect(mocks.withdraw).not.toHaveBeenCalled();
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'failed', formClosePending: false });
    const latestFormPatch = mocks.update.mock.calls.filter(([, messageId]) => messageId === d.messageId).at(-1)![2];
    const restored = JSON.parse(latestFormPatch);
    expect(latestFormPatch).toContain('建群失败');
    const restoredForm = restored.body.elements.find((item: any) => item.tag === 'form');
    expect(restoredForm.elements.find((item: any) => item.name === 'oncall_field_0')).toMatchObject({ default_value: '结账' });
    expect(restoredForm.elements.find((item: any) => item.name === 'oncall_field_1')).toMatchObject({ default_value: '核算' });
    expect(restoredForm.elements.at(-1).columns[0].elements[0].disabled).toBeUndefined();

    // Retrying directly on the preserved card succeeds without re-opening or losing data.
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.resolve(response({ oncall_flow_id: '124', open_chat_id: 'oc_retried' })) : respond(url, init));
    const retry = await handleOncallFormAction(submit, 'app');
    await retry.afterAck();
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'succeeded', openChatId: 'oc_retried', formClosePending: false });
    expect(mocks.withdraw).toHaveBeenCalledOnce();
    expect(creates()).toHaveLength(2);
  });
  it('reopens the original reply action after the first rejection refresh fails', async () => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    const update = mocks.update.getMockImplementation()!;
    let finishCreate!: (response: Response) => void;
    const pendingCreate = new Promise<Response>(resolve => { finishCreate = resolve; });
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST' ? pendingCreate : respond(url, init));
    let shown: { disabled?: boolean; behaviors?: Array<{ value?: { action?: string } }> } | undefined;
    mocks.update.mockImplementation(async (appId, messageId, raw) => {
      if (messageId === source.messageId) {
        shown = JSON.parse(raw).body.elements.find((item: any) => item.element_id === 'botmux_oncall_group')
          ?.columns.at(-1)?.elements[0];
      }
      return update(appId, messageId, raw);
    });
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '结账' };
    const accepted = await handleOncallFormAction(submit, 'app');
    const finished = expect(accepted.afterAck()).rejects.toThrow();
    try {
      await vi.waitFor(() => expect(shown?.disabled).toBe(true));
      mocks.update.mockRejectedValueOnce(Error('PATCH unavailable'));
    } finally {
      finishCreate(new Response('{}', { status: 400 }));
      await finished;
    }

    const groups = new OncallGroupStore(dir);
    expect(groups.getRequest(source)).toMatchObject({ status: 'failed', cardRefreshPending: true, formClosePending: false });
    expect(shown?.disabled).toBe(true);
    const formPatches = mocks.update.mock.calls.filter(([, messageId]) => messageId === d.messageId).length;
    await retryPendingOncallHandoffs('app');
    expect(mocks.update.mock.calls.filter(([, messageId]) => messageId === d.messageId)).toHaveLength(formPatches);
    expect(mocks.withdraw).not.toHaveBeenCalled();
    expect(shown?.disabled).not.toBe(true);
    expect(shown?.behaviors).toContainEqual({ type: 'callback', value: { action: 'oncall_group_create' } });
    expect(groups.getRequest(source)).toMatchObject({ status: 'failed', cardRefreshPending: false });
    expect(creates()).toHaveLength(1);
  });
  it('restores a failed form via recovery when the post-rejection PATCH transiently fails', async () => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    const update = mocks.update.getMockImplementation()!;
    let finishCreate!: (response: Response) => void;
    const pendingCreate = new Promise<Response>(resolve => { finishCreate = resolve; });
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST' ? pendingCreate : respond(url, init));
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '结账' };
    const accepted = await handleOncallFormAction(submit, 'app');
    const finishing = accepted.afterAck();
    const rejection = expect(finishing).rejects.toThrow();
    let failedOnce = false;
    try {
      await vi.waitFor(() => {
        expect(mocks.update.mock.calls.some(([, messageId, raw]) => messageId === d.messageId && raw.includes('正在发起人工 Oncall…'))).toBe(true);
      });
      mocks.update.mockImplementation(async (appId, messageId, raw) => {
        if (messageId === d.messageId && !failedOnce) {
          failedOnce = true;
          throw new Error('PATCH temporarily unavailable');
        }
        return update(appId, messageId, raw);
      });
    } finally {
      finishCreate(new Response('{}', { status: 400 }));
      await rejection;
    }

    const groups = new OncallGroupStore(dir);
    expect(groups.getRequest(source)).toMatchObject({ status: 'failed', formClosePending: true });
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)).toMatchObject({ status: 'failed', formClosePending: false });
    expect(groups.pendingHandoffs('app')).toEqual([]);
    expect(mocks.withdraw).not.toHaveBeenCalled();
    const restoredRaw = mocks.update.mock.calls.filter(([, messageId]) => messageId === d.messageId).at(-1)![2];
    expect(restoredRaw).toContain('建群失败');
    expect(restoredRaw).toContain('结账');
    expect(creates()).toHaveLength(1);
  });
  it.each(['MessageWithdrawnError', 'MessageUpdateExpiredError'])('settles failed-form recovery when the persisted card is unchangeable: %s', async errorName => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    const update = mocks.update.getMockImplementation()!;
    let finishCreate!: (response: Response) => void;
    const pendingCreate = new Promise<Response>(resolve => { finishCreate = resolve; });
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST' ? pendingCreate : respond(url, init));
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '结账' };
    const accepted = await handleOncallFormAction(submit, 'app');
    const finishing = accepted.afterAck();
    const rejection = expect(finishing).rejects.toThrow();
    let failedOnce = false;
    try {
      await vi.waitFor(() => {
        expect(mocks.update.mock.calls.some(([, messageId, raw]) => messageId === d.messageId && raw.includes('正在发起人工 Oncall…'))).toBe(true);
      });
      mocks.update.mockImplementation(async (appId, messageId, raw) => {
        if (messageId === d.messageId && !failedOnce) {
          failedOnce = true;
          throw new Error('PATCH temporarily unavailable');
        }
        return update(appId, messageId, raw);
      });
    } finally {
      finishCreate(new Response('{}', { status: 400 }));
      await rejection;
    }
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'failed', formClosePending: true });

    mocks.update.mockImplementation(async (appId, messageId, raw) => {
      if (messageId === d.messageId) throw Object.assign(Error('unchangeable'), { name: errorName });
      return update(appId, messageId, raw);
    });
    await retryPendingOncallHandoffs('app');
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'failed', formClosePending: false });
    expect(new OncallGroupStore(dir).pendingHandoffs('app')).toEqual([]);
    expect(await new OncallFormStore(dir).use('app', d.id, 'ou_owner',
      async draft => draft.closed, { allowClosed: true })).toBe(true);
    expect(mocks.withdraw).not.toHaveBeenCalled();
    expect(creates()).toHaveLength(1);
  });
  it.each([
    ['succeeded', () => response({ oncall_flow_id: '123', open_chat_id: 'oc_created' })],
    ['failed', () => new Response('{}', { status: 400 })],
  ])('persists a %s platform result when the callback UI continuation is lost', async (status, platformResponse) => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.resolve(platformResponse()) : respond(url, init));
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '结账' };
    expect((await handleOncallFormAction(submit, 'app')).toast.type).toBe('info');
    const groups = new OncallGroupStore(dir);
    await vi.waitFor(() => expect(groups.getRequest(source)?.status).toBe(status));
    expect(mocks.withdraw).not.toHaveBeenCalled();
    if (status === 'succeeded') {
      await retryPendingOncallHandoffs('app');
      expect(groups.getRequest(source)?.formClosePending).toBe(false);
      expect(mocks.withdraw).toHaveBeenCalledOnce();
    }
    expect(creates()).toHaveLength(1);
  });
  it('retries retiring the original form via recovery if post-creation withdrawal failed', async () => {
    const d = await open();
    mocks.withdraw.mockResolvedValueOnce(false);
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '结账' };
    const accepted = await handleOncallFormAction(submit, 'app');
    await accepted.afterAck();
    expect(mocks.withdraw).toHaveBeenCalledOnce();
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'succeeded', formClosePending: true });
    await retryPendingOncallHandoffs('app');
    expect(mocks.withdraw).toHaveBeenCalledTimes(2);
    expect(creates()).toHaveLength(1);
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'succeeded', formClosePending: false });
  });
  it('cancels from the same row with required fields left empty', async () => {
    const shown = readCard(await open());
    const cancel = event('oncall_group_form_cancel', shown.draft);
    expect(shown.form.elements.some((element: any) => element.required)).toBe(true);
    expect(formButtons(shown.form)[1]).not.toHaveProperty('form_action_type');
    cancel.action.value = formButtons(shown.form)[1].behaviors[0].value;
    cancel.action.form_value = { oncall_field_0: '', oncall_field_1: '未提交的内容' };
    const result = await handleOncallFormAction(cancel, 'app');
    expect(result.toast.type).toBe('info');
    await result.afterAck();
    expect(await new OncallFormStore(dir).use('app', shown.draft.id, 'ou_owner',
      async draft => draft.closed, { allowClosed: true })).toBe(true);
    expect(mocks.update.mock.calls.at(-1)?.[1]).toBe(shown.draft.messageId);
    expect(creates()).toHaveLength(0);
  });
  it('rejects other users and missing required text, and replaces fields when the selection changes', async () => {
    const shown = readCard(await open());
    const submit = event('oncall_group_form_botmux_submit', shown.draft);
    expect((await handleOncallFormAction({ ...submit, operator: { open_id: 'ou_other' } }, 'app')).toast.type).toBe('error');
    expect((await handleOncallFormAction(submit, 'app')).toast.content).toContain('请填写「流程节点名称」');
    expect(mocks.withdraw).not.toHaveBeenCalled();
    const ordinary = await select(shown.draft, 'category', '35');
    expect(ordinary.form).toBeUndefined();
    expect(ordinary.card.body.elements.at(-1).columns[0].elements[0].behaviors[0].value.action).toBe('oncall_group_form_submit');
    submit.action.form_value = { oncall_field_0: 'stale text' };
    const stale = await handleOncallFormAction(submit, 'app');
    expect(stale.toast.type).toBe('info');
    const otherRegion = await select(ordinary.draft, 'region', 'global');
    expect(otherRegion.draft.region).toBe('global');
    expect(otherRegion.draft.typeId).toBeUndefined();
    expect(otherRegion.form).toBeUndefined();
    const regional = await select(otherRegion.draft, 'category', '36');
    expect(regional.form.elements.slice(0, -1)).toMatchObject([{ label: { content: '参考编号' } }]);
    expect(mocks.update.mock.calls.every(([, messageId]) => messageId === shown.draft.messageId)).toBe(true);
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(creates()).toHaveLength(0);
  });
  it.each(['😀', '𠀀'])('counts Unicode characters in Botmux form fields (%s)', async char => {
    const shown = readCard(await open());
    const submit = event('oncall_group_form_botmux_submit', shown.draft);
    submit.action.form_value = { oncall_field_0: char.repeat(1001) };
    expect((await handleOncallFormAction(submit, 'app')).toast.type).toBe('error');
    expect(creates()).toHaveLength(0);
    submit.action.form_value.oncall_field_0 = char.repeat(1000);
    const accepted = await handleOncallFormAction(submit, 'app');
    expect(accepted.toast.type).toBe('info');
    await accepted.afterAck();
    const body = JSON.parse(creates()[0][1].body);
    expect(JSON.parse(body.workflow_config).biz_id1.value).toBe(submit.action.form_value.oncall_field_0);
  });
  it('does not accept a rendered Botmux form after switching to native', async () => {
    const shown = readCard(await open());
    mocks.bot.config.oncallGroup.customFormMode = 'native';
    const submit = event('oncall_group_form_botmux_submit', shown.draft);
    submit.action.form_value = { oncall_field_0: '结账' };
    const changed = await handleOncallFormAction(submit, 'app');
    expect(changed.toast.content).toContain('表单配置已变更');
    await changed.afterAck();
    const refreshed = readCard(draftForCurrentSource());
    expect(refreshed.form).toBeUndefined();
    expect(refreshed.card.body.elements.at(-1).columns[0].elements[0].behaviors[0].default_url).toContain('/client/web_url/open');
    expect(creates()).toHaveLength(0);
  });
  it('keeps the same schema on one card when switching between inline and native categories', async () => {
    const first = await open();
    const respond = fetcher.getMockImplementation()!;
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/workflow/11')) {
        return response({ tenant_id: 12, type_id: 35, config: JSON.stringify([{ base: { key: 'img', type: 'imageUpload', label: '截图' } }]) });
      }
      return respond(url, init);
    });
    const initial = readCard(first);
    const native = await select(first, 'category', '35');
    const next = await select(native.draft, 'category', '34');
    for (const view of [initial, native, next]) {
      expect(view.card.schema).toBe('2.0');
      expect(view.card.body.elements.find((el: any) => el.tag === 'column_set').columns[1].elements[0].options)
        .toHaveLength(2);
    }
    expect(native.form).toBeUndefined();
    expect(JSON.stringify(native.card)).not.toContain('流程节点名称');
    expect(next.form.name).not.toBe(initial.form.name);
    expect(mocks.update.mock.calls.every(([, id]) => id === first.messageId)).toBe(true);
    expect(creates()).toHaveLength(0);
  });
  it('keeps P0 inline in the Botmux form, preserves form name on priority switches, and submits P0 with workflow_config', async () => {
    const d = await open();
    const initial = readCard(d);
    const workflowCallsBefore = fetcher.mock.calls.filter(([url]) => String(url).includes('/workflow/')).length;
    const p1 = await select(d, 'priority', 'P1');
    const p0 = await select(p1.draft, 'priority', 'P0');
    expect(p1.form.name).toBe(initial.form.name);
    expect(p0.form.name).toBe(initial.form.name);
    expect(p0.form.elements.filter((element: any) => element.tag === 'input')).toHaveLength(2);
    expect(p0.draft.nativeFormLink).toBeUndefined();
    expect(p0.draft.priority).toBe('P0');
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/workflow/'))).toHaveLength(workflowCallsBefore);

    const submit = event('oncall_group_form_botmux_submit', p0.draft);
    submit.action.form_value = { oncall_field_0: '核心节点', oncall_field_1: '对公' };
    const accepted = await handleOncallFormAction(submit, 'app');
    await accepted.afterAck();
    expect(creates()).toHaveLength(1);
    const payload = JSON.parse(creates()[0][1].body);
    expect(payload.priority).toBe('P0');
    expect(JSON.parse(payload.workflow_config)).toEqual({
      biz_id1: { value: '核心节点', name: 'biz_id1', type: 'input' },
      biz_id2: { value: '对公', name: 'biz_id2', type: 'input' },
    });
  });
  it('uses the native link for unsupported fields', async () => {
    const d = await open([{ base: { key: 'owner', type: 'person', label: '负责人' } }]);
    expect(d.nativeFormLink).toContain('/client/web_url/open');
    expect(d.botmuxFields).toBeUndefined();
    expect(d.nativeFormReason).toBeTruthy();
  });
  it('keeps oversized choice forms native without truncating their options', async () => {
    const workflow = Array.from({ length: 20 }, (_, index) => ({
      base: { key: `field_${index}`, label: `选项 ${index}`, type: 'select' },
      custom: { customOptions: Array.from({ length: 100 }, (_, value) => ({ value, displayName: '选项'.repeat(30) })) },
    }));
    const d = await open(workflow);
    expect(d.botmuxFields).toBeUndefined();
    expect(d.nativeFormReason).toBeTruthy();
    expect(d.nativeFormLink).toContain('/client/web_url/open');
    expect(creates()).toHaveLength(0);
  });
  it('falls back before retained submitting and failed cards exceed the capacity budget', async () => {
    const workflow = Array.from({ length: 20 }, (_, index) => ({
      base: { key: `field_${index}`, label: `字段 ${index}`, type: 'input' },
      ...(index === 0 ? { validations: [{ type: 'required', message: 'p'.repeat(72_000) }] } : {}),
    }));
    const botmuxFields = botmuxOncallFields(workflow)!;
    const base = {
      id: 'capacity', version: 0, formVersion: 0, appId: 'app', ownerOpenId: 'ou_owner', source,
      choices: { regions: { cn: [category] } }, region: 'cn', typeId: 34, priority: 'P2',
      description: 'question', createdAtMs: Date.now(), visibility: 'thread', botmuxFields,
    } as any;
    expect(Buffer.byteLength(buildOncallFormCard(base), 'utf8')).toBeLessThanOrEqual(ONCALL_FORM_CARD_MAX_BYTES);
    base.submittingAttemptId = 'attempt';
    base.formValues = Object.fromEntries(botmuxFields.map((_, index) => [`oncall_field_${index}`, '\u0001'.repeat(ONCALL_FIELD_LIMIT)]));
    expect(Buffer.byteLength(buildOncallFormCard(base), 'utf8')).toBeGreaterThan(ONCALL_FORM_CARD_MAX_BYTES);

    const d = await open(workflow);
    expect(d.botmuxFields).toBeUndefined();
    expect(d.nativeFormReason).toBeTruthy();
    expect(d.nativeFormLink).toContain('/client/web_url/open');
    expect(creates()).toHaveLength(0);
  });
  it('submits platform required text, multiline and static choices through the same card', async () => {
    const workflow = [
      { base: { key: 'reference', label: '参考编号', type: 'input' }, validations: [{ type: 'required' }] },
      { base: { key: 'scope', label: '影响范围', type: 'textArea' } },
      { base: { key: 'direction', label: '方向', type: 'radio' },
        custom: { customOptions: [{ value: 'billing', displayName: '账务' }, { value: 'refund', displayName: '退款' }] },
        validations: [{ type: 'required' }] },
      { base: { key: 'priority', label: '业务优先级', type: 'select' },
        custom: { customOptions: [{ value: 0, displayName: '普通' }] } },
    ];
    const shown = readCard(await open(workflow));
    expect(shown.card.schema).toBe('2.0');
    expect(shown.draft.nativeFormLink).toBeUndefined();
    expect(shown.draft.nativeFormReason).toBeUndefined();
    const submit = event('oncall_group_form_botmux_submit', shown.draft);
    submit.action.value = formButtons(shown.form)[0].behaviors[0].value;
    // Native client validation is not a substitute for checking the callback.
    submit.action.form_value = { oncall_field_0: 'R001' };
    expect((await handleOncallFormAction(submit, 'app')).toast.type).toBe('error');
    submit.action.form_value.oncall_field_2 = 'forged-option';
    expect((await handleOncallFormAction(submit, 'app')).toast.type).toBe('error');
    expect(creates()).toHaveLength(0);
    const selects = shown.form.elements.filter((item: any) => item.tag === 'select_static');
    submit.action.form_value = { oncall_field_0: 'R001', oncall_field_1: 'line 1\nline 2',
      oncall_field_2: selects[0].options[1].value, oncall_field_3: selects[1].options[0].value };
    const accepted = await handleOncallFormAction(submit, 'app');
    expect(accepted.toast.type).toBe('info');
    await accepted.afterAck();
    expect(creates()).toHaveLength(1);
    expect(JSON.parse(JSON.parse(creates()[0][1].body).workflow_config)).toEqual({
      reference: { name: 'reference', type: 'input', value: 'R001' },
      scope: { name: 'scope', type: 'textArea', value: 'line 1\nline 2' },
      direction: { name: 'direction', type: 'radio', value: 'refund' },
      priority: { name: 'priority', type: 'select', value: 0 },
    });
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'succeeded', formClosePending: false });
    expect(mocks.forward).toHaveBeenCalled();
  });
  it('refreshes the card rather than submitting an option whose platform meaning changed', async () => {
    const workflow = [{ base: { key: 'direction', label: '方向', type: 'select' },
      custom: { customOptions: [{ value: 'billing', displayName: '账务' }] } }];
    const shown = readCard(await open(workflow));
    const submit = event('oncall_group_form_botmux_submit', shown.draft);
    submit.action.form_value = { oncall_field_0: shown.form.elements.find((item: any) => item.tag === 'select_static').options[0].value };
    workflow[0].custom.customOptions[0].value = 'refund';
    const result = await handleOncallFormAction(submit, 'app');
    expect(result.toast.type).toBe('warning');
    await result.afterAck();
    expect(draftForCurrentSource().version).toBeGreaterThan(shown.draft.version);
    expect(creates()).toHaveLength(0);
  });
  it('keeps a category with no custom fields on the ordinary group path', async () => {
    const d = await open([]);
    const submitted = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
    expect(submitted.toast).toMatchObject({ type: 'success' });
    expect(creates()).toHaveLength(1);
    expect(JSON.parse(creates()[0][1].body)).not.toHaveProperty('workflow_config');
  });
  it('keeps a stale ACK continuation from a failed attempt out of the replacement request', async () => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.resolve(new Response('{}', { status: 400 })) : respond(url, init));
    const firstSubmit = event('oncall_group_form_botmux_submit', d);
    firstSubmit.action.form_value = { oncall_field_0: '结账' };
    const first = await handleOncallFormAction(firstSubmit, 'app');
    const groups = new OncallGroupStore(dir);
    await vi.waitFor(() => expect(groups.getRequest(source)?.status).toBe('failed'));
    const firstAttempt = groups.getRequest(source)?.attemptId;
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.resolve(response({ oncall_flow_id: '123', open_chat_id: 'oc_created' })) : respond(url, init));
    const secondSubmit = event('oncall_group_form_botmux_submit', d);
    secondSubmit.action.form_value = { oncall_field_0: '结账' };
    const second = await handleOncallFormAction(secondSubmit, 'app');
    await vi.waitFor(() => expect(groups.getRequest(source)?.status).toBe('succeeded'));
    expect(groups.getRequest(source)?.attemptId).not.toBe(firstAttempt);
    // The delayed continuation of the rejected attempt must not retire the live card.
    await first.afterAck();
    expect(mocks.withdraw).not.toHaveBeenCalled();
    expect(await new OncallFormStore(dir).use('app', d.id, 'ou_owner',
      async draft => draft.closed === true, { allowClosed: true })).toBe(false);
    // The current attempt's own continuation still owns the cleanup.
    await second.afterAck();
    expect(mocks.withdraw).toHaveBeenCalledOnce();
    expect(groups.getRequest(source)).toMatchObject({ status: 'succeeded', formClosePending: false });
  });
  it('does not let a late failure continuation settle a replacement failed attempt', async () => {
    const firstDraft = await open();
    const respond = fetcher.getMockImplementation()!;
    const baseUpdate = mocks.update.getMockImplementation()!;
    const creations: Array<(response: Response) => void> = [];
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? new Promise<Response>(resolve => { creations.push(resolve); }) : respond(url, init));
    const firstSubmit = event('oncall_group_form_botmux_submit', firstDraft);
    firstSubmit.action.form_value = { oncall_field_0: 'first' };
    const firstAccepted = await handleOncallFormAction(firstSubmit, 'app');
    expect(creations).toHaveLength(1);
    let releaseFirstPatch!: () => void;
    let blockedFirstPatch = false;
    mocks.update.mockImplementation(async (appId, messageId, raw) => {
      if (messageId === firstDraft.messageId && !blockedFirstPatch) {
        blockedFirstPatch = true;
        await new Promise<void>(resolve => { releaseFirstPatch = resolve; });
      }
      return baseUpdate(appId, messageId, raw);
    });
    const firstRun = firstAccepted.afterAck().catch((error: unknown) => error);
    await vi.waitFor(() => expect(releaseFirstPatch).toBeTypeOf('function'));
    creations[0](new Response('{}', { status: 400 }));
    const groups = new OncallGroupStore(dir);
    await vi.waitFor(() => expect(groups.getRequest(source)?.status).toBe('failed'));

    // Release the first attempt's pending PATCH after cancelling & opening a replacement draft.
    const secondDraftPromise = (async () => {
      releaseFirstPatch();
      await firstRun;
      const cancel = await handleOncallFormAction(event('oncall_group_form_cancel', firstDraft), 'app');
      await cancel.afterAck?.();
      mocks.reply.mockResolvedValueOnce('om_second_form');
      await handleOncallGroupAction(event('oncall_group_create'), 'app');
      await choosePublishedCategory(source.chatId);
      return draftForCurrentSource();
    })();
    const secondDraft = await secondDraftPromise;
    expect(secondDraft.id).not.toBe(firstDraft.id);
    const secondSubmit = event('oncall_group_form_botmux_submit', secondDraft);
    secondSubmit.action.form_value = { oncall_field_0: 'second' };
    const secondAccepted = await handleOncallFormAction(secondSubmit, 'app');
    expect(creations).toHaveLength(2);
    let failSecondRestore = true;
    mocks.update.mockImplementation(async (appId, messageId, raw) => {
      if (messageId === secondDraft.messageId && raw.includes('建群失败') && failSecondRestore) {
        failSecondRestore = false;
        throw new Error('transient patch failure');
      }
      return baseUpdate(appId, messageId, raw);
    });
    const secondError = secondAccepted.afterAck().catch((error: unknown) => error);
    creations[1](new Response('{}', { status: 400 }));
    expect(await secondError).toMatchObject({ status: 400 });
    const secondAttempt = groups.getRequest(source)?.attemptId;
    expect(groups.getRequest(source)).toMatchObject({ attemptId: secondAttempt, status: 'failed', formClosePending: true });

    // Re-running the stale first continuation must not disturb the second attempt.
    await firstAccepted.afterAck();
    expect(groups.getRequest(source)).toMatchObject({ attemptId: secondAttempt, status: 'failed', formClosePending: true });
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)).toMatchObject({ attemptId: secondAttempt, status: 'failed', formClosePending: false });
    expect(creates()).toHaveLength(2);
  });
  it('fails fast on local form validation without making any external RPCs', async () => {
    const d = await open();
    mocks.sender.mockClear();
    fetcher.mockClear();
    mocks.thread.mockClear();
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '   ', oncall_field_1: '核算' };
    const result = await handleOncallFormAction(submit, 'app');
    expect(result.toast.type).toBe('error');
    expect(mocks.sender).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
    expect(mocks.thread).not.toHaveBeenCalled();
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
  });
  it('reuses draft.oncallUsername and ignores display-only wording changes during submit', async () => {
    const dynamicWorkflow = [
      { ...input('biz_id1', '流程节点名称', true), helper: { tooltip: { sourceType: 'value', value: '旧提示' } } },
      input('biz_id2', '业务线'),
    ];
    const d = await open(dynamicWorkflow);
    expect(d.oncallUsername).toBe('owner');
    mocks.sender.mockClear();
    // Mutate only display copy (label, placeholder, helper) on platform while user fills the card.
    dynamicWorkflow[0] = {
      ...input('biz_id1', '新流程节点名称', true),
      base: { ...input('biz_id1', '新流程节点名称', true).base, placeholder: '请输入节点' } as any,
      helper: { tooltip: { sourceType: 'value', value: '新提示文案' } },
    };
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '月结节点', oncall_field_1: '核算' };
    const accepted = await handleOncallFormAction(submit, 'app');
    expect(accepted.toast.type).toBe('info');
    expect(mocks.sender).not.toHaveBeenCalled();
    await accepted.afterAck();
    expect(creates()).toHaveLength(1);
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'succeeded', formClosePending: false });
  });
  it('keeps the form retryable on HTTP 200 business error codes instead of locking into unknown', async () => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.resolve(new Response(JSON.stringify({ code: 40001, msg: 'invalid workflow_config' })))
      : respond(url, init));
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '错误节点' };
    const accepted = await handleOncallFormAction(submit, 'app');
    await expect(accepted.afterAck()).rejects.toMatchObject({ uncertain: false, reason: 'api', apiCode: 40001 });
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'failed', formClosePending: false });
    expect(mocks.withdraw).not.toHaveBeenCalled();
    const restoredRaw = mocks.update.mock.calls.filter(([, messageId]) => messageId === d.messageId).at(-1)![2];
    expect(restoredRaw).toContain('建群失败');
    expect(restoredRaw).toContain('错误节点');
  });
  it('closes the form with an uncertain notice on create timeout without allowing duplicate submission', async () => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' }))
      : respond(url, init));
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '结账' };
    const accepted = await handleOncallFormAction(submit, 'app');
    await expect(accepted.afterAck()).rejects.toMatchObject({ uncertain: true, reason: 'timeout' });
    expect(new OncallGroupStore(dir).getRequest(source)).toMatchObject({ status: 'unknown', formClosePending: false });
    expect(await new OncallFormStore(dir).use('app', d.id, 'ou_owner',
      async draft => draft.closed, { allowClosed: true })).toBe(true);
    const statusRaw = mocks.update.mock.calls.filter(([, messageId]) => messageId === d.messageId).at(-1)![2];
    expect(statusRaw).toContain('建群结果待确认');
    expect(creates()).toHaveLength(1);
  });
  it('points a closed thread card at the reply-card retry after a confirmed rejection', async () => {
    const d = await open();
    const respond = fetcher.getMockImplementation()!;
    fetcher.mockImplementation((url: string, init?: RequestInit) => init?.method === 'POST'
      ? Promise.resolve(new Response('{}', { status: 400 })) : respond(url, init));
    const submit = event('oncall_group_form_botmux_submit', d);
    submit.action.form_value = { oncall_field_0: '结账' };
    await handleOncallFormAction(submit, 'app');
    await vi.waitFor(() => expect(new OncallGroupStore(dir).getRequest(source)?.status).toBe('failed'));
    const cancel = await handleOncallFormAction(event('oncall_group_form_cancel', d), 'app');
    await cancel.afterAck?.();
    const again = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
    expect(again.toast).toMatchObject({ type: 'info' });
    expect(again.afterAck).toBeUndefined();
    expect(new OncallGroupStore(dir).getRequest(source)?.status).toBe('failed');
    expect(creates()).toHaveLength(1);
  });
});

describe('classified native Oncall form handoff', () => {
  const nativeAppLink = (tenant = 12) => `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(`https://oncall.example.test/chat?tenant=${tenant}&type=None&region=None`)}`;
  function nativeDraft() {
    mocks.bot.config.oncallGroup.formDisplay = 'thread_card';
    mocks.reply.mockResolvedValue('om_native_public');
    return new OncallFormStore(dir).open({ appId: 'app', ownerOpenId: 'ou_owner', source,
      choices: { regions: { cn: [category] } }, region: 'cn', typeId: 34, priority: 'P1',
      description: '完整的问题描述与上下文'.repeat(20), visibility: 'thread',
      messageId: 'om_public' });
  }
  function nativePlatform(link = nativeAppLink()) {
    fetcher.mockImplementation(async (url: string) => response(url.includes('/workflow/')
      ? { tenant_id: 12, type_id: 34, config: JSON.stringify([{ base: { key: 'test_field', type: 'input' } }]) }
      : url.includes('/tools/lark_dialog_url') ? { lark_dialog_url: link }
        : { region: { cn: [category] } }));
  }
  async function current(d: any) { return new OncallFormStore(dir).use('app', d.id, 'ou_owner', async value => ({ ...value })); }
  const nativeButton = (card: any) => card.body.elements.at(-1).columns[0].elements[0];
  it('replaces the classification card with a prefilled entry after ACK for thread without claiming a ticket', async () => {
    const visibility = 'thread' as const;
    const d = nativeDraft(); nativePlatform();
    const result = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
    expect(result.toast.type).toBe('info'); expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.ephemeral).not.toHaveBeenCalled();
    await result.afterAck();
    const card = JSON.parse(visibility === 'thread' ? mocks.update.mock.calls.at(-1)![2] : mocks.ephemeral.mock.calls.at(-1)![3]);
    const page = new URL(new URL(nativeButton(card).behaviors[0].default_url).searchParams.get('url')!);
    expect(Object.fromEntries(page.searchParams)).toMatchObject({ tenant: '12', type: '34', region: 'cn', level: 'P1', directly: 'true', query: d.description });
    expect(page.searchParams.has('step')).toBe(false);
    expect(JSON.parse(page.searchParams.get('context')!)).toEqual({ trigger_message: d.description });
    expect(card.body.elements.some((item: any) => item.tag === 'select_static' || item.tag === 'input')).toBe(false);
    const saved = await current(d); expect(saved).toMatchObject({ version: 1, nativeEntry: { categoryName: category.name } });
    expect(saved.messageId).toBe(visibility === 'thread' ? d.messageId : 'om_native_private');
    expect(new OncallFormStore(dir).publishedMessageIds(source)).toContain(saved.messageId);
    expect(saved.nativeMessageIds).toBeUndefined(); expect(saved.closed).not.toBe(true);
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
    expect(fetcher.mock.calls.every(call => call[1]?.method !== 'POST')).toBe(true);
    expect(mocks.thread).not.toHaveBeenCalled(); expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.membership).not.toHaveBeenCalled(); expect(mocks.forward).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
    if (visibility === 'thread') {
      expect(mocks.update.mock.calls[0][1]).toBe(d.messageId);
      expect(mocks.ephemeral).not.toHaveBeenCalled(); expect(mocks.remove).not.toHaveBeenCalled();
    } else {
      expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.remove).toHaveBeenCalledWith('app', d.messageId);
    }
  });
  it.each(['cancel', 'disable', 'target', 'claimed'] as const)('retires or rejects the entry when %s happens before ACK work runs', async intervention => {
    const d = nativeDraft(); nativePlatform();
    const result = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
    if (intervention === 'cancel') await handleOncallFormAction(event('oncall_group_form_cancel', await current(d)), 'app');
    if (intervention === 'disable') mocks.bot.config.oncallGroup.enabled = false;
    if (intervention === 'target') {
      const path = join(dir, 'oncall-group-targets.json'); const targets = JSON.parse(readFileSync(path, 'utf8'));
      targets.app.tenantId = 99; writeFileSync(path, JSON.stringify(targets));
    }
    if (intervention === 'claimed') new OncallGroupStore(dir).claim(source, 'ou_owner');
    if (intervention === 'cancel') {
      await result.afterAck();
      expect(mocks.update).toHaveBeenCalledOnce();
      const elements = JSON.parse(mocks.update.mock.calls[0][2]).body.elements;
      expect(elements.some((item: any) => item.tag === 'column_set')).toBe(false);
    } else {
      await expect(result.afterAck()).rejects.toThrow(); expect(mocks.update).not.toHaveBeenCalled();
    }
    expect(mocks.reply).not.toHaveBeenCalled(); expect(mocks.ephemeral).not.toHaveBeenCalled();
  });
  it('retries a public PATCH with the same classification message and saved native link', async () => {
    const d = nativeDraft(); nativePlatform();
    const first = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
    mocks.update.mockRejectedValueOnce(new Error('receipt lost'));
    await expect(first.afterAck()).rejects.toThrow();
    const calls = fetcher.mock.calls.length;
    await (await handleOncallFormAction(event('oncall_group_form_submit', d), 'app')).afterAck();
    expect(mocks.update.mock.calls.map(call => call[1])).toEqual([d.messageId, d.messageId]);
    expect(mocks.update.mock.calls[0][2]).toEqual(mocks.update.mock.calls[1][2]);
    expect(fetcher).toHaveBeenCalledTimes(calls); expect(mocks.reply).not.toHaveBeenCalled();
    expect((await current(d)).version).toBe(1);
  });
  it('refuses an invalid native URL without publishing or changing the draft', async () => {
    const d = nativeDraft(); nativePlatform(nativeAppLink(99));
    expect((await handleOncallFormAction(event('oncall_group_form_submit', d), 'app')).toast.type).toBe('error');
    expect((await current(d)).nativeMessageIds).toBeUndefined(); expect((await current(d)).version).toBe(0);
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.ephemeral).not.toHaveBeenCalled();
  });
  it('rejects cross-user and in-place policy changes while preparing the native URL', async () => {
    const d = nativeDraft(); nativePlatform();
    expect((await handleOncallFormAction(event('oncall_group_form_submit', d, 'ou_other'), 'app')).toast.type).toBe('error'); expect(fetcher).not.toHaveBeenCalled();
    fetcher.mockImplementation(async (url: string) => {
      if (url.includes('/tools/')) { mocks.bot.config.oncallGroup.enabled = false; return response({ lark_dialog_url: nativeAppLink() }); }
      return response(url.includes('/workflow/') ? { tenant_id: 12, type_id: 34, config: '[{}]' } : { region: { cn: [category] } });
    });
    expect((await handleOncallFormAction(event('oncall_group_form_submit', d), 'app')).toast.type).toBe('error');
    expect((await current(d)).nativeMessageIds).toBeUndefined(); expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
  });

});

describe('Oncall forwarding delivery mode', () => {
  it('does not read conversation history when forwarding is disabled', async () => {
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    mocks.thread.mockRejectedValueOnce(new Error('history unavailable'));
    expect(await snapshotOncallConversation(source)).toMatchObject({ messageIds: [], forwardMode: 'none' });
    expect(mocks.thread).not.toHaveBeenCalled(); expect(mocks.chat).not.toHaveBeenCalled();
  });
  it.each(['direct', 'classify'])('creates a group through %s without forwarding or waiting for membership', async flowMode => {
    mocks.bot.config.oncallGroup = { ...mocks.bot.config.oncallGroup, flowMode, forwardMode: 'none' };
    fetcher.mockImplementation(async (url: string) => url.endsWith('/chat/')
      ? response({ oncall_flow_id: '123', open_chat_id: 'oc_created' })
      : url.includes('/workflow/') ? response({ tenant_id: 12, type_id: 34, config: '[]' })
        : response({ region: { cn: [category] } }));
    if (flowMode === 'direct') await handleOncallGroupAction(event('oncall_group_create'), 'app');
    else expect((await handleOncallFormAction(event('oncall_group_form_submit', draft()), 'app')).toast.type).toBe('success');
    const request = new OncallGroupStore(dir).getRequest(source)!;
    expect(request).toMatchObject({ status: 'succeeded', openChatId: 'oc_created', forwardMode: 'none', messageIdsSnapshot: [] });
    expect(request.handoffError).toBeUndefined();
    expect(mocks.thread).not.toHaveBeenCalled(); expect(mocks.chat).not.toHaveBeenCalled();
    expect(mocks.forward).not.toHaveBeenCalled(); expect(mocks.merge).not.toHaveBeenCalled(); expect(mocks.membership).not.toHaveBeenCalled();
    // A restarted worker must retain the submitted mode, even if configuration changed.
    mocks.bot.config.oncallGroup.forwardMode = 'individual';
    await forwardOncallConversation(source); await retryPendingOncallHandoffs('app');
    expect(new OncallGroupStore(dir).pendingHandoffs('app')).toEqual([]);
    expect(mocks.forward).not.toHaveBeenCalled(); expect(mocks.membership).not.toHaveBeenCalled();
    const card = JSON.parse(attachOncallGroupButton(JSON.stringify({ schema: '2.0', body: { elements: [] } }), mocks.bot.config.oncallGroup,
      source.chatId, 'group', { appId: 'app', sessionId: 'session', questionId: source.questionId, phase: 'final', messageId: source.messageId }));
    const elements = card.body.elements[0].columns.at(-1).elements;
    expect(elements.filter((e: any) => e.tag === 'button')).toHaveLength(1);
    expect(elements[0].behaviors[0]).toMatchObject({ type: 'open_url', default_url: expect.stringContaining('oc_created') });
  });

  const seed = (ids: string[], mode: 'merge' | 'individual') => {
    const store = new OncallGroupStore(dir); store.claim(source, 'ou_owner', { messageIds: ids, cutoffMs: Date.now(), forwardMode: mode });
    store.finish(source, { status: 'succeeded', openChatId: 'oc_created', inviteLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created' }, store.getRequest(source)!.attemptId); return store;
  };
  const handoffElements = () => JSON.parse(attachOncallGroupButton(JSON.stringify({ schema: '2.0', body: { elements: [] } }),
    mocks.bot.config.oncallGroup, source.chatId, 'group', {
      appId: 'app', sessionId: 'session', questionId: source.questionId, phase: 'final', messageId: source.messageId,
    })).body.elements[0].columns.at(-1).elements;

  it.each([
    larkApiError('forward message', { code: 230070, msg: 'restricted' }),
    { response: { data: { code: 230070, msg: 'restricted' } } },
  ])('skips a restricted original without blocking later messages or treating it as delivered (%#)', async error => {
    const store = seed(['om_question', 'om_restricted', 'om_reply'], 'individual');
    mocks.forward.mockResolvedValueOnce('om_first').mockRejectedValueOnce(error).mockResolvedValueOnce('om_last');
    await forwardOncallConversation(source);
    const request = new OncallGroupStore(dir).getRequest(source)!;
    expect(mocks.forward.mock.calls.map(call => call[1])).toEqual(['om_question', 'om_restricted', 'om_reply']);
    expect(request.forwarded).toEqual(['om_question', 'om_reply']);
    expect(request.forwardedMessageIds).toEqual({ om_question: 'om_first', om_reply: 'om_last' });
    expect(request.restrictedMessageIds).toEqual(['om_restricted']);
    expect(request.forwarding).toBeUndefined();
    expect(request.cardRefreshPending).toBe(true);

    // A restarted reconciler and even a stale retry callback must not resend
    // successful originals or retry a known restricted one.
    await retryPendingOncallHandoffs('app');
    expect(store.pendingHandoffs('app')).toEqual([]);
    const result = await handleOncallGroupAction(event('oncall_group_forward'), 'app');
    expect(result.toast.type).toBe('success');
    expect(mocks.forward).toHaveBeenCalledTimes(3);
    const elements = handoffElements();
    expect(elements.filter((item: any) => item.tag === 'button')).toHaveLength(1);
    expect(elements.some((item: any) => item.tag === 'markdown')).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('preserves a temporary failure after a restricted message and retries only the uncertain original with its UUID', async () => {
    const store = seed(['om_restricted', 'om_reply'], 'individual');
    mocks.forward.mockRejectedValueOnce(larkApiError('forward message', { code: 230070 }))
      .mockRejectedValueOnce(new Error('lost receipt'));
    await forwardOncallConversation(source);
    const pending = store.getRequest(source)!;
    expect(pending.restrictedMessageIds).toEqual(['om_restricted']);
    expect(pending.forwarding?.messageId).toBe('om_reply');
    expect(handoffElements().filter((item: any) => item.tag === 'button')).toHaveLength(2);
    await retryPendingOncallHandoffs('app');
    expect(mocks.forward.mock.calls.map(call => call[1])).toEqual(['om_restricted', 'om_reply', 'om_reply']);
    expect(mocks.forward.mock.calls[1][3]).toBe(mocks.forward.mock.calls[2][3]);
    expect(store.getRequest(source)?.forwarded).toEqual(['om_reply']);
    expect(store.pendingHandoffs('app')).toEqual([]);
  });

  it('does not label an entire restricted merge as delivered or silently discard its other originals', async () => {
    const store = seed(['om_question', 'om_reply'], 'merge');
    mocks.merge.mockRejectedValueOnce(larkApiError('merge forward messages', { code: 230070 }));
    await forwardOncallConversation(source);
    const request = new OncallGroupStore(dir).getRequest(source)!;
    expect(request.handoffError).toBe('restricted_merge');
    expect(request.forwarded ?? []).toEqual([]);
    expect(request.restrictedMessageIds ?? []).toEqual([]);
    expect(request.messageIdsSnapshot).toEqual(['om_question', 'om_reply']);
    expect(request.forwarding).toBeUndefined();
    expect(request.cardRefreshPending).toBe(true);
    // A failed card update retries the presentation, never the rejected merge.
    mocks.update.mockRejectedValueOnce(new Error('card update unavailable'));
    await retryPendingOncallHandoffs('app');
    expect(store.pendingHandoffs('app')).toHaveLength(1);
    await retryPendingOncallHandoffs('app');
    await forwardOncallConversation(source);
    expect(store.pendingHandoffs('app')).toEqual([]);
    expect(mocks.merge).toHaveBeenCalledTimes(1);
    expect(mocks.forward).not.toHaveBeenCalled();
    const elements = handoffElements();
    expect(elements.filter((item: any) => item.tag === 'button')).toHaveLength(1);
    expect(elements.some((item: any) => item.tag === 'markdown')).toBe(true);
    expect((await handleOncallGroupAction(event('oncall_group_forward'), 'app')).toast.type).toBe('error');
  });

  it('freezes merge mode at submission, chunks by 100 and resumes an uncertain batch with the same UUID', async () => {
    const ids = Array.from({ length: 102 }, (_, i) => `om_m${i}`); const store = seed(ids, 'merge');
    mocks.merge.mockResolvedValueOnce({ messageId: 'om_batch1', invalidMessageIds: [] }).mockRejectedValueOnce(new Error('lost receipt'));
    await forwardOncallConversation(source);
    expect(store.getRequest(source)?.forwarded).toHaveLength(100);
    expect(mocks.merge.mock.calls.map(call => call[1].length)).toEqual([100, 2]);
    mocks.bot.config.oncallGroup.forwardMode = 'none';
    mocks.merge.mockResolvedValueOnce({ messageId: 'om_batch2', invalidMessageIds: [] });
    await retryPendingOncallHandoffs('app');
    expect(mocks.merge.mock.calls[2][3]).toBe(mocks.merge.mock.calls[1][3]);
    expect(store.getRequest(source)?.forwarded).toEqual(ids);
    expect(store.pendingHandoffs('app')).toHaveLength(0); expect(mocks.forward).not.toHaveBeenCalled();
  });
  it('marks only valid merged originals as delivered and preserves missing originals for retry', async () => {
    const store = seed(['om_q', 'om_missing'], 'merge');
    mocks.merge.mockResolvedValueOnce({ messageId: 'om_batch', invalidMessageIds: ['om_missing'] });
    await forwardOncallConversation(source);
    expect(store.getRequest(source)?.forwarded).toEqual(['om_q']);
    expect(store.getRequest(source)?.forwardedMessageIds).toEqual({ om_q: 'om_batch' });
    expect(store.pendingHandoffs('app')).toHaveLength(1);
    mocks.merge.mockResolvedValueOnce({ messageId: 'om_recovered', invalidMessageIds: [] });
    await forwardOncallConversation(source); expect(mocks.merge.mock.calls.at(-1)![1]).toEqual(['om_missing']);
    expect(store.getRequest(source)?.forwarded).toEqual(['om_q', 'om_missing']);
  });
});


describe('public entry to a created Oncall group', () => {
  function seedWithoutInvite() {
    const groups = new OncallGroupStore(dir);
    groups.claim(source, 'ou_owner', { messageIds: [], cutoffMs: Date.now(), forwardMode: 'none' });
    groups.finish(source, { status: 'succeeded', openChatId: 'oc_created' }, groups.getRequest(source)!.attemptId);
    return groups;
  }
  it('lets a different clicker enter after the feature is disabled without resolving an email or creating a ticket', async () => {
    const groups = seedWithoutInvite(); mocks.bot.config.oncallGroup.enabled = false;
    vi.stubEnv('ONCALL_SERVICE_SECRET', '');
    const original = groups.getRequest(source)!;
    const result = await handleOncallGroupAction(event('oncall_group_join', undefined, 'ou_other'), 'app');
    expect(result.toast.type).toBe('success');
    expect(mocks.update).not.toHaveBeenCalled();
    await result.afterAck();
    expect(mocks.invite).toHaveBeenCalledWith('app', 'oc_created');
    expect(mocks.sender).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
    const after = groups.getRequest(source)!;
    expect(after).toMatchObject({ status:'succeeded',operatorOpenId:'ou_owner',openChatId:'oc_created',attemptId:original.attemptId });
    expect(after.inviteLink).toContain('/client/chat/chatter/add_by_link?');
    const card = JSON.parse(mocks.update.mock.calls.at(-1)![2]);
    const button = card.body.elements[0].columns.at(-1).elements[0];
    expect(button.behaviors).toEqual([{type:'open_url',default_url:after.inviteLink}]);
    expect(button.confirm).toBeUndefined();
  });
  it('retries invitation failure on the same existing group and shares one link across concurrent clickers', async () => {
    const groups=seedWithoutInvite(); mocks.invite.mockRejectedValueOnce(Error('not in group'));
    expect((await handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app')).toast.type).toBe('error');
    expect(groups.getRequest(source)?.inviteLink).toBeUndefined();
    const results=await Promise.all(['ou_one','ou_two'].map(id=>handleOncallGroupAction(event('oncall_group_join',undefined,id),'app')));
    expect(results.map(r=>r.toast.type)).toEqual(['success','success']);
    expect(mocks.invite).toHaveBeenCalledTimes(2);expect(fetcher).not.toHaveBeenCalled();
    expect(groups.getRequest(source)).toMatchObject({status:'succeeded',openChatId:'oc_created',operatorOpenId:'ou_owner'});
  });
  it('rejects missing operators, forged source chats and uncreated group entries', async () => {
    const groups=seedWithoutInvite();
    const forged=event('oncall_group_join');forged.context.open_chat_id='oc_other';
    for(const e of [forged,event('oncall_group_join',undefined,'')])expect((await handleOncallGroupAction(e,'app')).toast.type).toBe('error');
    expect(mocks.invite).not.toHaveBeenCalled();
    expect(groups.getRequest(source)?.inviteLink).toBeUndefined();
    const unknown=event('oncall_group_join');unknown.context.open_message_id='om_missing';
    expect((await handleOncallGroupAction(unknown,'app')).toast.type).toBe('error');
  });
  it('keeps retrying an unavailable invite after its fallback card has been acknowledged',async()=>{
    const groups=seedWithoutInvite();mocks.invite.mockRejectedValueOnce(Error('not in group'));
    await refreshOncallSessionCard(source);
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
    expect(groups.getRequest(source)?.inviteLink).toBeUndefined();
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)?.inviteLink).toContain('add_by_link');
    expect(groups.pendingHandoffs('app')).toEqual([]);
  });
  it('does not acknowledge an old rendered state after its invitation changes',async()=>{
    const groups=seedWithoutInvite();const before=groups.getRequest(source)!;
    groups.markCardsRefreshed(source,before);
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
    groups.finish(source,{status:'succeeded',inviteLink:'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created'},before.attemptId);
    groups.markCardsRefreshed(source,before);
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(true);
  });
  it.each(['invite-waits','forward-waits'])('retains partial handoff receipts and the invite when %s',async order=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:['om_done','om_question'],cutoffMs:Date.now(),forwardMode:'individual'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created',forwarded:['om_done'],forwardedMessageIds:{om_done:'om_forwarded_done'}},groups.getRequest(source)!.attemptId);
    let release!:()=>void;
    const waiting=new Promise<void>(resolve=>{release=resolve;});
    const link='https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created';
    if(order==='invite-waits') {
      mocks.invite.mockImplementationOnce(async()=>{await waiting;return link;});
      const invite=prepareOncallGroupInvite(source);await vi.waitFor(()=>expect(mocks.invite).toHaveBeenCalledOnce());
      await forwardOncallConversation(source);release();await invite;
    } else {
      mocks.forward.mockImplementationOnce(async()=>{await waiting;return 'om_forwarded';});
      const forward=forwardOncallConversation(source);await vi.waitFor(()=>expect(mocks.forward).toHaveBeenCalledOnce());
      await prepareOncallGroupInvite(source);release();await forward;
    }
    expect(groups.getRequest(source)).toMatchObject({inviteLink:link,forwarded:['om_done','om_question'],forwardedMessageIds:{om_done:'om_forwarded_done',om_question:'om_forwarded'}});
  });
  it('backfills an old invite without forwarding conversations beyond the handoff window',async()=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:['om_question'],cutoffMs:Date.now()-25*60*60_000,forwardMode:'individual'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created'},groups.getRequest(source)!.attemptId);
    groups.markCardsRefreshed(source,groups.getRequest(source)!);
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)?.inviteLink).toContain('add_by_link');
    expect(mocks.update).toHaveBeenCalled();
    expect(mocks.forward).not.toHaveBeenCalled();expect(mocks.membership).not.toHaveBeenCalled();
  });
  it('retries an old invitation card patch after disabling new Oncall creation, once its backoff has passed',async()=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:[],cutoffMs:Date.now()-25*60*60_000,forwardMode:'none'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created'},groups.getRequest(source)!.attemptId);
    mocks.bot.config.oncallGroup.enabled=false;mocks.update.mockRejectedValueOnce(Error('PATCH unavailable'));
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)).toMatchObject({cardRefreshPending:true,inviteLink:expect.stringContaining('add_by_link')});
    await retryPendingOncallHandoffs('app');
    expect(mocks.update).toHaveBeenCalledOnce();
    const later=Date.now()+31*60_000;const clock=vi.spyOn(Date,'now').mockReturnValue(later);
    try { await retryPendingOncallHandoffs('app'); } finally { clock.mockRestore(); }
    expect(mocks.update).toHaveBeenCalledTimes(2);expect(mocks.invite).toHaveBeenCalledOnce();
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
    expect(mocks.forward).not.toHaveBeenCalled();
  });
  it('settles an old card past the edit window instead of patching it every cycle',async()=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:[],cutoffMs:Date.now()-20*24*60*60_000,forwardMode:'none'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created'},groups.getRequest(source)!.attemptId);
    mocks.update.mockRejectedValue(Object.assign(Error('past the edit window'),{name:'MessageUpdateExpiredError'}));
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)).toMatchObject({inviteLink:expect.stringContaining('add_by_link'),cardRefreshPending:false});
    expect(groups.pendingHandoffs('app')).toEqual([]);
    await retryPendingOncallHandoffs('app');
    expect(mocks.update).toHaveBeenCalledOnce();
  });
  it('backs off a lasting invitation failure for an old group instead of calling the share API every cycle',async()=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:[],cutoffMs:Date.now()-25*60*60_000,forwardMode:'none'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created'},groups.getRequest(source)!.attemptId);
    groups.markCardsRefreshed(source,groups.getRequest(source)!);
    mocks.invite.mockRejectedValue(Error('share disabled'));
    const start=Date.now();const clock=vi.spyOn(Date,'now');const attempts:number[]=[];
    try {
      for(let ms=0;ms<=60*60_000;ms+=5_000){
        clock.mockReturnValue(start+ms);const before=mocks.invite.mock.calls.length;
        await retryPendingOncallHandoffs('app');
        if(mocks.invite.mock.calls.length>before)attempts.push(ms);
      }
    } finally { clock.mockRestore(); }
    const cycles=60*60_000/5_000+1;
    expect(attempts[0]).toBe(0);
    expect(attempts.length).toBeGreaterThan(2);
    expect(attempts.length*10).toBeLessThan(cycles);
    const gaps=attempts.slice(1).map((at,i)=>at-attempts[i]);
    expect(gaps[0]).toBeGreaterThan(5_000);
    expect(gaps.every((gap,i)=>i===0||gap>=gaps[i-1])).toBe(true);
    expect(groups.getRequest(source)?.inviteLink).toBeUndefined();
  });
  it('backs off a lasting invitation failure inside the handoff window and skips the membership check when only the invite is missing',async()=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:['om_question'],cutoffMs:Date.now(),forwardMode:'individual'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created',forwarded:['om_question']},groups.getRequest(source)!.attemptId);
    groups.markCardsRefreshed(source,groups.getRequest(source)!);
    mocks.invite.mockRejectedValue(Error('share disabled'));
    const start=Date.now();const clock=vi.spyOn(Date,'now');
    try {
      for(let ms=0;ms<=10*60_000;ms+=5_000){clock.mockReturnValue(start+ms);await retryPendingOncallHandoffs('app');}
    } finally { clock.mockRestore(); }
    expect(mocks.invite.mock.calls.length).toBeGreaterThan(1);
    expect(mocks.invite.mock.calls.length*10).toBeLessThan(10*60_000/5_000);
    expect(mocks.membership).not.toHaveBeenCalled();expect(mocks.update).not.toHaveBeenCalled();
  });
  it('retries a backed-off invitation as soon as the handoff makes progress',async()=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:['om_question'],cutoffMs:Date.now(),forwardMode:'individual'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created'},groups.getRequest(source)!.attemptId);
    mocks.membership.mockResolvedValue(false);mocks.invite.mockRejectedValueOnce(Error('bot not in group yet'));
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)).toMatchObject({handoffError:'waiting_for_bot'});
    await retryPendingOncallHandoffs('app');
    const before=mocks.invite.mock.calls.length;
    await retryPendingOncallHandoffs('app');
    expect(mocks.invite.mock.calls.length).toBe(before);
    mocks.membership.mockResolvedValue(true);
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)?.forwarded).toEqual(['om_question']);
    await retryPendingOncallHandoffs('app');
    expect(mocks.invite.mock.calls.length).toBeGreaterThan(before);
    expect(groups.getRequest(source)?.inviteLink).toContain('add_by_link');
  });
  it('backs off the invitation with Oncall disabled too, beyond the short in-window wait',async()=>{
    seedWithoutInvite();mocks.bot.config.oncallGroup.enabled=false;mocks.invite.mockRejectedValue(Error('share disabled'));
    const start=Date.now();const clock=vi.spyOn(Date,'now');const attempts:number[]=[];
    try {
      for(let ms=0;ms<=40*60_000;ms+=5_000){
        clock.mockReturnValue(start+ms);const before=mocks.invite.mock.calls.length;
        await retryPendingOncallHandoffs('app');
        if(mocks.invite.mock.calls.length>before)attempts.push(ms);
      }
    } finally { clock.mockRestore(); }
    const gaps=attempts.slice(1).map((at,i)=>at-attempts[i]);
    expect(Math.max(...gaps)).toBeGreaterThan(5*60_000);
  });
  it('does not reply an empty invitation for a legacy record without a created group id',async()=>{
    const groups=new OncallGroupStore(dir);
    const legacy=join(dir,'oncall-groups','requests',`${createHash('sha256').update(JSON.stringify(['app',source.chatId,source.questionId])).digest('hex')}.json`);
    mkdirSync(join(dir,'oncall-groups','requests'),{recursive:true});
    writeFileSync(legacy,JSON.stringify({status:'succeeded',flowId:'f1'}));
    expect(groups.getRequest(source)?.status).toBe('succeeded');
    mocks.update.mockRejectedValue(Object.assign(Error('past the edit window'),{name:'MessageUpdateExpiredError'}));
    const result=await handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app');
    await result.afterAck?.();
    expect(mocks.update).toHaveBeenCalled();expect(mocks.reply).not.toHaveBeenCalled();expect(mocks.invite).not.toHaveBeenCalled();
  });
  it('refreshes a pending card inside the window without checking membership when nothing is left to forward',async()=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:['om_question'],cutoffMs:Date.now(),forwardMode:'individual'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created',forwarded:['om_question'],inviteLink:'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created'},groups.getRequest(source)!.attemptId);
    mocks.update.mockRejectedValueOnce(Error('PATCH unavailable'));
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(true);
    await retryPendingOncallHandoffs('app');
    expect(mocks.update).toHaveBeenCalledTimes(2);expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
    expect(mocks.membership).not.toHaveBeenCalled();
  });
  it('does not call the share API from a card refresh retried by the cycle while the invitation is backed off',async()=>{
    const groups=seedWithoutInvite();mocks.invite.mockRejectedValue(Error('share disabled'));
    mocks.update.mockRejectedValue(Error('PATCH unavailable'));
    for(let i=0;i<6;i++) await retryPendingOncallHandoffs('app');
    expect(mocks.update.mock.calls.length).toBeGreaterThan(3);
    expect(mocks.invite.mock.calls.length).toBeLessThan(3);
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(true);
  });
  it('replies with the invitation when the clicked card is past the edit window',async()=>{
    const groups=seedWithoutInvite();groups.markCardsRefreshed(source,groups.getRequest(source)!);
    mocks.update.mockRejectedValue(Object.assign(Error('past the edit window'),{name:'MessageUpdateExpiredError'}));
    const result=await handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app');
    expect(result.toast.type).toBe('success');expect(mocks.reply).not.toHaveBeenCalled();
    await result.afterAck();
    const link=groups.getRequest(source)!.inviteLink!;
    expect(link).toContain('add_by_link');
    expect(mocks.reply).toHaveBeenCalledWith('app','om_reply',expect.stringContaining(link),'text',true);
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
  });
  it('replies the invitation once when an expired card is clicked again or by several people at once',async()=>{
    const groups=seedWithoutInvite();groups.markCardsRefreshed(source,groups.getRequest(source)!);
    mocks.update.mockRejectedValue(Object.assign(Error('past the edit window'),{name:'MessageUpdateExpiredError'}));
    const click=()=>handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app');
    const [one,two]=await Promise.all([click(),click()]);
    await Promise.all([one.afterAck(),two.afterAck()]);
    expect(mocks.reply).toHaveBeenCalledOnce();
    const again=await click();
    expect(again.toast.type).toBe('info');expect(again.afterAck).toBeUndefined();
    expect(mocks.reply).toHaveBeenCalledOnce();
  });
  it('replies again after a failed invitation reply',async()=>{
    const groups=seedWithoutInvite();groups.markCardsRefreshed(source,groups.getRequest(source)!);
    mocks.update.mockRejectedValue(Object.assign(Error('past the edit window'),{name:'MessageUpdateExpiredError'}));
    mocks.reply.mockRejectedValueOnce(Error('reply unavailable'));
    const click=()=>handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app');
    await expect((await click()).afterAck()).rejects.toThrow();
    await (await click()).afterAck();
    expect(mocks.reply).toHaveBeenCalledTimes(2);
  });
  it('does not reply for an expired card in the session when another, updatable card was clicked',async()=>{
    const groups=seedWithoutInvite();
    groups.registerTurn('app','session','om_question_old');
    groups.recordSource({...source,messageId:'om_reply_old',questionId:'om_question_old',cardJson:JSON.stringify({schema:'2.0',body:{elements:[]}})});
    mocks.update.mockImplementation(async(_app:string,id:string)=>{ if(id==='om_reply_old') throw Object.assign(Error('past the edit window'),{name:'MessageUpdateExpiredError'}); });
    await (await handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app')).afterAck();
    expect(mocks.update.mock.calls.map(call=>call[1]).sort()).toEqual(['om_reply','om_reply_old']);
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
  });
  it('shows the invitation within minutes of a late bot join while the handoff window is open',async()=>{
    const groups=seedWithoutInvite();groups.markCardsRefreshed(source,groups.getRequest(source)!);
    const start=Date.now();const joinedAt=start+1_300_000;const clock=vi.spyOn(Date,'now');
    mocks.invite.mockImplementation(async()=>{ if(Date.now()<joinedAt) throw Error('bot not in group yet'); return 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created'; });
    let shownAt:number|undefined;
    try {
      for(let ms=0;ms<=1_800_000&&shownAt===undefined;ms+=5_000){
        clock.mockReturnValue(start+ms);await retryPendingOncallHandoffs('app');
        if(groups.getRequest(source)?.inviteLink) shownAt=start+ms;
      }
    } finally { clock.mockRestore(); }
    expect(shownAt).toBeDefined();
    expect(shownAt!-joinedAt).toBeLessThanOrEqual(150_000);
    expect(mocks.update).toHaveBeenCalled();
  });
  it('settles a reply card that the turn store has recorded as withdrawn',async()=>{
    const groups=seedWithoutInvite();const published=groups.findSource('app',source.messageId)!;
    const cards=new TurnReplyCardStore(dir);
    const key={larkAppId:'app',sessionId:'session',turnId:source.questionId,dispatchAttempt:undefined};
    await cards.prepare(key,{mode:'unified',chatId:'oc_source',rootId:'om_root'} as any);
    const file=join(cards.directory,`${cards.id(key)}.json`);
    writeFileSync(file,JSON.stringify({...JSON.parse(readFileSync(file,'utf8')),messageId:source.messageId,phase:'completed',finalText:'answer',finalDelivered:true,lastCard:'{}',withdrawn:true}));
    await refreshOncallSessionCard(published);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
    expect(groups.pendingHandoffs('app')).toEqual([]);
  });
  it('does not reply when the clicked card was updated, or was withdrawn meanwhile',async()=>{
    seedWithoutInvite();
    const first=await handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app');
    await first.afterAck();
    expect(mocks.update).toHaveBeenCalled();expect(mocks.reply).not.toHaveBeenCalled();
    mocks.update.mockRejectedValue(Object.assign(Error('withdrawn'),{name:'MessageWithdrawnError'}));
    const second=await handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app');
    await second.afterAck();
    expect(mocks.reply).not.toHaveBeenCalled();
  });
  it('settles a card withdrawn under the stop topic policy, but keeps an unconfirmed topic check pending',async()=>{
    const groups=seedWithoutInvite();const published=groups.findSource('app',source.messageId)!;
    mocks.update.mockRejectedValueOnce(new TopicSendError('TOPIC_SEND_CHECK_FAILED','synthetic'));
    await expect(refreshOncallSessionCard(published)).rejects.toThrow();
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(true);
    mocks.update.mockRejectedValueOnce(new TopicSendError('TOPIC_SEND_BLOCKED','synthetic'));
    await refreshOncallSessionCard(published);
    expect(mocks.update).toHaveBeenCalledTimes(2);
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
    expect(groups.pendingHandoffs('app')).toEqual([]);
  });
  it('forgets an old group backoff once a click has repaired it, so a later card is refreshed at once',async()=>{
    const groups=new OncallGroupStore(dir);
    groups.claim(source,'ou_owner',{messageIds:[],cutoffMs:Date.now()-25*60*60_000,forwardMode:'none'});
    groups.finish(source,{status:'succeeded',openChatId:'oc_created'},groups.getRequest(source)!.attemptId);
    groups.markCardsRefreshed(source,groups.getRequest(source)!);
    mocks.invite.mockRejectedValueOnce(Error('share disabled'));
    await retryPendingOncallHandoffs('app');
    const result=await handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app');
    await result.afterAck();
    expect(groups.pendingHandoffs('app')).toEqual([]);
    await retryPendingOncallHandoffs('app');
    const patches=mocks.update.mock.calls.length;
    groups.recordSource({...source,messageId:'om_reply_next',cardJson:JSON.stringify({schema:'2.0',body:{elements:[]}})});
    await retryPendingOncallHandoffs('app');
    expect(mocks.update.mock.calls.length).toBeGreaterThan(patches);
    expect(groups.getRequest(source)?.cardRefreshPending).toBe(false);
  });
  it('refuses to prepare an invitation before group creation has succeeded',async()=>{
    const groups=new OncallGroupStore(dir);
    const join=()=>handleOncallGroupAction(event('oncall_group_join',undefined,'ou_other'),'app');
    expect((await join()).toast.type).toBe('error');
    groups.claim(source,'ou_owner',{messageIds:[],cutoffMs:Date.now(),forwardMode:'none'});
    expect((await join()).toast.type).toBe('error');
    groups.finish(source,{status:'failed'},groups.getRequest(source)!.attemptId);
    expect((await join()).toast.type).toBe('error');
    expect(mocks.invite).not.toHaveBeenCalled();expect(mocks.update).not.toHaveBeenCalled();expect(mocks.reply).not.toHaveBeenCalled();
  });
  it('prepares missing invites even when the handoff mode is none',async()=>{
    const groups=seedWithoutInvite();
    await retryPendingOncallHandoffs('app');
    expect(groups.getRequest(source)?.inviteLink).toContain('add_by_link');
    expect(groups.pendingHandoffs('app')).toEqual([]);
    expect(mocks.forward).not.toHaveBeenCalled();expect(mocks.sender).not.toHaveBeenCalled();
  });
});
