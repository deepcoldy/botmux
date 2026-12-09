import { selectOncallCategory } from './helpers/oncall-category.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { logger } from '../src/utils/logger.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = {
  bot: {
    botOpenId: 'ou_bot',
    config: {
      brand: 'feishu' as const,
      oncallGroup: { enabled: true, chatIds: [] as string[], flowMode: 'classify' as const } as any,
    },
  },
  config: { session: { dataDir: '' } },
  mode: vi.fn(),
  reply: vi.fn(),
  update: vi.fn(),
  withdraw: vi.fn(),
  sender: vi.fn(),
  detail: vi.fn(),
  invite: vi.fn(),
  membership: vi.fn(),
  thread: vi.fn(),
  forward: vi.fn(),
  merge: vi.fn(),
  userReceipt: vi.fn(),
  sourceMembers: vi.fn(),
  evaluateTalk: vi.fn(),
};

vi.mock('../src/bot-registry.js', () => ({ getBot: () => mocks.bot }));
vi.mock('../src/config.js', () => ({ get config() { return mocks.config; } }));
vi.mock('../src/im/lark/md-card.js', () => ({ omitReplyCardImages: (card: string) => card }));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({ evaluateTalk: (...a: any[]) => mocks.evaluateTalk(...a) }));
vi.mock('../src/im/lark/identity-cache.js', () => ({ resolveSender: (...a: any[]) => mocks.sender(...a) }));
vi.mock('../src/im/lark/client.js', () => ({
  getChatModeStrict: (...a: any[]) => mocks.mode(...a),
  replyMessage: (...a: any[]) => mocks.reply(...a),
  updateMessage: (...a: any[]) => mocks.update(...a),
  deleteMessage: (...a: any[]) => mocks.withdraw(...a),
  resolveSender: (...a: any[]) => mocks.sender(...a),
  getMessageDetail: (...a: any[]) => mocks.detail(...a),
  getChatInviteLink: (...a: any[]) => mocks.invite(...a),
  isBotInChat: (...a: any[]) => mocks.membership(...a),
  listThreadMessagesWithContext: (...a: any[]) => mocks.thread(...a),
  forwardMessage: (...a: any[]) => mocks.forward(...a),
  mergeForwardMessages: (...a: any[]) => mocks.merge(...a),
  sendUserMessageReceipt: (...a: any[]) => mocks.userReceipt(...a),
  findCurrentChatUserMembers: (...a: any[]) => mocks.sourceMembers(...a),
}));

import {
  attachOncallGroupButton,
  handleOncallFormAction,
  handleOncallGroupAction,
  reconcileNativeOncallSubmissions,
  retryPendingOncallHandoffs,
} from '../src/im/lark/oncall-group.js';
import { OncallFormStore } from '../src/services/oncall-form-store.js';
import { oncallCreationSource, resolveOncallGroupTarget } from '../src/services/oncall-group-client.js';
import { normalizeOncallGroupPolicy } from '../src/services/oncall-group-policy.js';
import { OncallGroupStore, type OncallGroupSource } from '../src/services/oncall-group-store.js';

const response = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));

describe('oncall multi-route runtime, form isolation, private intake and recovery', () => {
  let dir: string;
  let fetcher: ReturnType<typeof vi.fn>;

  const corpSource: OncallGroupSource = {
    appId: 'app',
    sessionId: 'sess-corp',
    chatId: 'oc_corp',
    rootId: 'om_corpq',
    messageId: 'om_corpa',
    questionId: 'om_corpq',
    answer: 'corp answer',
  };
  const settleSource: OncallGroupSource = {
    appId: 'app',
    sessionId: 'sess-settle',
    chatId: 'oc_settle',
    rootId: 'om_settleq',
    messageId: 'om_settlea',
    questionId: 'om_settleq',
    answer: 'settle answer',
  };

  function multiPolicy(extra?: Partial<Parameters<typeof normalizeOncallGroupPolicy>[0]>) {
    return normalizeOncallGroupPolicy({
      enabled: true,
      chatIds: [],
      forwardMode: 'individual',
      formDisplay: 'thread_card',
      customFormMode: 'botmux',
      button: { timing: 'final', minTurns: 1 },
      routes: [
        {
          id: 'rule_corp',
          name: '对公业务',
          chatIds: ['oc_corp', 'oc_corpprivate'],
          privateIntakeChatIds: ['oc_corpprivate'],
          target: { tenantId: 1001 },
          flowMode: 'classify',
          overrides: { forwardMode: 'none' },
        },
        {
          id: 'rule_settle',
          name: '结算业务',
          chatIds: ['oc_settle'],
          target: { tenantId: 2002, region: 'cn', typeId: 88 },
          flowMode: 'direct',
          overrides: { forwardMode: 'merge', button: { timing: 'first', minTurns: 1 } },
        },
      ],
      ...extra,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    dir = mkdtempSync(join(tmpdir(), 'oncall-multi-route-rt-'));
    mocks.config.session.dataDir = dir;
    mocks.bot.config.oncallGroup = multiPolicy();
    writeFileSync(join(dir, 'oncall-group-targets.json'), JSON.stringify({
      app: {
        endpoint: 'https://oncall.example.test/api/inf/v1/chat/',
        tenantId: 9999,
        typeId: 999,
        region: 'legacy',
        emailDomain: 'example.test',
      },
    }));
    vi.stubEnv('ONCALL_SERVICE_SECRET', 'secret');
    mocks.mode.mockResolvedValue('topic');
    mocks.reply.mockResolvedValue('om_formcard');
    mocks.update.mockResolvedValue(undefined);
    mocks.withdraw.mockResolvedValue(true);
    mocks.sender.mockResolvedValue({ email: 'owner@example.test' });
    mocks.detail.mockResolvedValue({ body: { content: '用户问题' } });
    mocks.invite.mockResolvedValue('https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-link');
    mocks.membership.mockResolvedValue(true);
    mocks.forward.mockResolvedValue('om_fwd');
    mocks.merge.mockResolvedValue({ messageId: 'om_merge_fwd', invalidMessageIds: [] });
    mocks.sourceMembers.mockResolvedValue(new Set(['ou_owner']));
    mocks.evaluateTalk.mockImplementation((_a: string, _c: string, _o: string, _su: unknown, _mu: unknown, chatType: string) =>
      chatType === 'group' ? { allowed: true, reason: 'oncall' } : { allowed: false, reason: 'none' });
    mocks.thread.mockImplementation(async (_appId: string, chatId: string) => ({
      verifiedThread: true,
      messages: chatId === 'oc_settle'
        ? [{ message_id: 'om_settleq', create_time: '100' }, { message_id: 'om_settlea', create_time: '200' }]
        : [{ message_id: 'om_corpq', create_time: '100' }, { message_id: 'om_corpa', create_time: '200' }],
    }));

    const store = new OncallGroupStore(dir);
    for (const s of [corpSource, settleSource]) {
      store.registerTurn('app', s.sessionId!, s.questionId, { chatId: s.chatId });
      store.recordSource({ ...s, cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }) });
    }

    fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('routes two groups to distinct tenants/modes and keeps an in-flight route-1 draft valid when route-2 changes', async () => {
    const corpCategory = { id: 101, name: '对公分类', tenant_id: 1001, type_action: 'create_chat', workflow_id: 501 };
    const corpWorkflow = [{ base: { key: 'biz_id', type: 'input', label: '业务单号' }, validate: { required: true } }];
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        return response({ oncall_flow_id: `flow-${body.tenant_id}`, open_chat_id: `oc_created${body.tenant_id}` });
      }
      if (url.includes('/workflow/501')) return response({ tenant_id: 1001, type_id: 101, config: JSON.stringify(corpWorkflow) });
      if (url.includes('tenant_id=1001')) return response({ region: { cn: [corpCategory] } });
      throw new Error(`Unexpected fetch: ${url}`);
    });

    // Route 2 (direct, timing=first) shows confirmation button on first phase; route 1 (classify, timing=final) hides on first phase.
    const emptyCard = JSON.stringify({ schema: '2.0', body: { elements: [] } });
    expect(attachOncallGroupButton(emptyCard, mocks.bot.config.oncallGroup, 'oc_settle', 'group', {
      appId: 'app', sessionId: settleSource.sessionId, questionId: settleSource.questionId, phase: 'first',
    })).toContain('confirm');
    expect(attachOncallGroupButton(emptyCard, mocks.bot.config.oncallGroup, 'oc_corp', 'group', {
      appId: 'app', sessionId: corpSource.sessionId, questionId: corpSource.questionId, phase: 'first',
    })).toBe(emptyCard);

    // 1. Direct create on oc_settle hits tenant 2002 (never legacy 9999) and merge-forwards.
    await handleOncallGroupAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_settle', open_message_id: 'om_settlea' },
      action: { value: { action: 'oncall_group_create' } },
    } as any, 'app');
    const settleCreate = fetcher.mock.calls.find(([, init]) => init?.method === 'POST');
    expect(JSON.parse(String(settleCreate![1].body))).toMatchObject({ tenant_id: 2002, type_id: 88, region: 'cn' });
    expect(mocks.merge).toHaveBeenCalledOnce();
    expect(new OncallGroupStore(dir).getRequest(settleSource)).toMatchObject({ status: 'succeeded', openChatId: 'oc_created2002', forwardMode: 'merge' });

    // 2. Classify Botmux form on oc_corp opens for tenant 1001, survives unrelated edit to rule_settle, and submits P0 directly in card.
    const opened = await handleOncallGroupAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_corp', open_message_id: 'om_corpa' },
      action: { value: { action: 'oncall_group_create' } },
    } as any, 'app');
    expect(opened.toast.type).toBe('info');
    await selectOncallCategory(mocks.reply.mock.calls[0]![2], 'app', 'ou_owner', 'oc_corp', 'om_formcard', '101');
    const formCard = JSON.parse(mocks.update.mock.calls.at(-1)![2]);
    const formEl = formCard.body.elements.find((e: any) => e.tag === 'form');
    const submitValue = formEl.elements.at(-1).columns[0].elements[0].behaviors[0].value;

    // Mutate unrelated route_settle while corp draft is open.
    mocks.bot.config.oncallGroup.routes[1].target = { tenantId: 3003, region: 'us', typeId: 99 };

    // Switch priority to P0 on corp draft (must stay in Botmux card, no forced native sidebar).
    const prioRes = await handleOncallFormAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_corp', open_message_id: 'om_formcard' },
      action: { value: { action: 'oncall_group_form_priority', draftId: submitValue.draftId, version: submitValue.version }, option: 'P0' },
    } as any, 'app');
    expect(prioRes.toast.type).toBe('info');
    await prioRes.afterAck();

    // Submit P0 inline Botmux form on corp draft.
    const subRes = await handleOncallFormAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_corp', open_message_id: 'om_formcard' },
      action: {
        value: { action: 'oncall_group_form_botmux_submit', draftId: submitValue.draftId, version: submitValue.version + 1 },
        form_value: { oncall_field_0: 'ORD-9981' },
      },
    } as any, 'app');
    expect(subRes.toast.type).toBe('info');
    await subRes.afterAck();

    const corpCreate = fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').at(-1)!;
    expect(JSON.parse(String(corpCreate[1].body))).toMatchObject({ tenant_id: 1001, type_id: 101, region: 'cn', priority: 'P0' });
    expect(mocks.withdraw).toHaveBeenCalledOnce();
    expect(new OncallGroupStore(dir).getRequest(corpSource)).toMatchObject({ status: 'succeeded', openChatId: 'oc_created1001', forwardMode: 'none', formClosePending: false });
  });

  it('recovers uncertain creation and native sidebar submission using the matched route target rather than legacy default', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.parse('2026-06-01T10:00:00+08:00'));

    // 1. Creation recovery for oc_settle (tenant 2002, not legacy 9999).
    const store = new OncallGroupStore(dir);
    const route2Target = resolveOncallGroupTarget(dir, 'app', mocks.bot.config.oncallGroup, 'oc_settle');
    store.claim(settleSource, 'ou_owner', { messageIds: [], cutoffMs: Date.now(), forwardMode: 'none' }, {
      target: route2Target,
      username: 'owner',
      region: 'cn',
      typeId: 88,
    });
    const attemptId = store.getRequest(settleSource)!.attemptId!;
    store.finish(settleSource, { status: 'unknown' }, attemptId);

    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/oncall_flow/list')) {
        expect(JSON.parse(String(init?.body)).filter_fields).toContainEqual({ field: 'tenant_id', value: [2002], operator: 'in' });
        return response([{
          id: 777,
          tenant_id: 2002,
          region: 'cn',
          oncall_question_type_id: 88,
          originator_user: 'owner',
          chat_id: 'chat_777',
          source_location: oncallCreationSource(attemptId),
          create_time: '2026-06-01 10:00:05',
        }]);
      }
      if (url.includes('/chat_id_to_open_chat_id')) return response('oc_recovered2002');
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await retryPendingOncallHandoffs('app');
    expect(store.getRequest(settleSource)).toMatchObject({ status: 'succeeded', openChatId: 'oc_recovered2002' });

    // 2. Native sidebar reconciliation for private-intake DM belonging to rule_corp (tenant 1001).
    const dmSource: OncallGroupSource = {
      appId: 'app',
      sessionId: 'sess-priv-corp',
      chatId: 'oc_dmpriv',
      rootId: 'om_dmroot',
      messageId: 'om_dma',
      questionId: 'om_dmroot',
      answer: '',
      privateIntake: {
        appId: 'app',
        groupChatId: 'oc_corpprivate',
        groupMessageId: 'om_pubq',
        chatId: 'oc_dmpriv',
        rootMessageId: 'om_dmroot',
        ownerOpenId: 'ou_owner',
        createdAtMs: Date.now(),
      },
    };
    store.registerTurn('app', dmSource.sessionId!, dmSource.questionId, { chatId: dmSource.chatId });
    store.recordSource({ ...dmSource, cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }) });
    const forms = new OncallFormStore(dir);
    const route1Target = resolveOncallGroupTarget(dir, 'app', mocks.bot.config.oncallGroup, 'oc_corpprivate');
    const draft = forms.open({
      appId: 'app',
      ownerOpenId: 'ou_owner',
      source: dmSource,
      choices: { regions: { cn: [{ id: 101, name: '对公分类', tenant_id: 1001, type_action: 'create_chat', workflow_id: 501 }] } },
      region: 'cn',
      typeId: 101,
      priority: 'P2',
      description: '',
      visibility: 'thread',
      messageId: 'om_dmform',
      targetFingerprint: JSON.stringify(route1Target),
      oncallUsername: 'owner',
    });
    const sourceLocation = `https://oncall.example.test/chat?bm_form=${draft.id}.0123456789abcdef01234567&tenant=1001`;
    await forms.use('app', draft.id, 'ou_owner', async current => {
      current.nativeSubmission = {
        attempts: [{
          sourceLocation,
          username: 'owner',
          preparedAtMs: Date.now(),
          policyFingerprint: JSON.stringify({ enabled: true, flowMode: 'classify', formDisplay: 'thread_card', forwardMode: 'none' }),
          forwardMode: 'none',
          typeId: 101,
          region: 'cn',
        }],
      };
    });
    vi.setSystemTime(Date.now() + 5_000);
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/oncall_flow/list')) {
        expect(JSON.parse(String(init?.body)).filter_fields).toContainEqual({ field: 'tenant_id', value: [1001], operator: 'in' });
        return response([{
          id: 888,
          tenant_id: 1001,
          region: 'cn',
          oncall_question_type_id: 101,
          originator_user: 'owner',
          stage: 'launch_oncall',
          chat_id: 'chat_888',
          source_location: sourceLocation,
          oncall_start_time: '2026-06-01 10:00:03',
        }]);
      }
      if (url.includes('/chat_id_to_open_chat_id')) return response('oc_native1001');
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await reconcileNativeOncallSubmissions('app');
    expect(store.getRequest(dmSource)).toMatchObject({ status: 'succeeded', flowId: '888', openChatId: 'oc_native1001', forwardMode: 'none' });
  });

  it('matches legacy targetFingerprint key order across single-to-multi-route upgrade and pauses quietly on ineligible drafts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T02:00:00Z'));
    try {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_corp', 'oc_settle'],
      privateIntakeChatIds: ['oc_settle'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
      forwardMode: 'merge',
      routes: [
        {
          id: 'rule_corp',
          chatIds: ['oc_corp'],
          target: { tenantId: 1001, typeId: 98057, region: 'cn_all' },
          flowMode: 'classify',
        },
        {
          id: 'rule_settle',
          chatIds: ['oc_settle'],
          privateIntakeChatIds: ['oc_settle'],
          target: { tenantId: 2002 },
          flowMode: 'classify',
        },
      ],
    };
    const store = new OncallGroupStore(dir);
    const forms = new OncallFormStore(dir);

    // 1. Legacy single-route targetFingerprint had endpoint/emailDomain serialized before tenantId/typeId/region.
    const legacyCorpSource: OncallGroupSource = {
      ...corpSource,
      cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }),
    };
    store.registerTurn('app', legacyCorpSource.sessionId!, legacyCorpSource.questionId, { chatId: legacyCorpSource.chatId });
    store.recordSource(legacyCorpSource);
    const legacyTargetFingerprint = JSON.stringify({
      endpoint: 'https://oncall.example.test/api/inf/v1/chat/',
      emailDomain: 'example.test',
      tenantId: 1001,
      typeId: 98057,
      region: 'cn_all',
    });
    const corpDraft = forms.open({
      appId: 'app',
      ownerOpenId: 'ou_owner',
      source: legacyCorpSource,
      choices: { regions: { cn_all: [{ id: 101, name: '对公分类', tenant_id: 1001, type_action: 'create_chat', workflow_id: 501 }] } },
      region: 'cn_all',
      typeId: 101,
      priority: 'P2',
      description: 'legacy',
      visibility: 'thread',
      messageId: 'om_legacy_form',
      targetFingerprint: legacyTargetFingerprint,
      oncallUsername: 'owner',
    });
    const corpSourceLocation = `https://oncall.example.test/chat?bm_form=${corpDraft.id}.0123456789abcdef01234567&tenant=1001`;
    await forms.use('app', corpDraft.id, 'ou_owner', async current => {
      current.nativeSubmission = {
        attempts: [{
          sourceLocation: corpSourceLocation,
          username: 'owner',
          preparedAtMs: Date.now(),
          policyFingerprint: JSON.stringify({ enabled: true, flowMode: 'classify', formDisplay: 'thread_card', forwardMode: 'merge' }),
          forwardMode: 'merge',
          typeId: 101,
          region: 'cn_all',
          sidebarLink: { token: 'tok_legacy', href: 'https://applink.feishu.cn/client/web_url/open?url=https%3A%2F%2Foncall.example.test%2Fchat' },
          hostedSourceLocation: corpSourceLocation,
        }],
      };
    });
    expect(forms.readNativeSidebarLink('app', corpDraft.id, 'tok_legacy', () => mocks.bot.config.oncallGroup)).toContain('applink.feishu.cn');

    // 2. Public group draft whose group later switched to privateIntakeChatIds should pause quietly without warning spam.
    const settleSource: OncallGroupSource = {
      appId: 'app',
      sessionId: 'sess-switched-private',
      chatId: 'oc_settle',
      rootId: 'om_settle_q',
      messageId: 'om_settle_a',
      questionId: 'om_settle_q',
      answer: 'reply',
      cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }),
    };
    const settleDraft = forms.open({
      appId: 'app',
      ownerOpenId: 'ou_owner',
      source: settleSource,
      choices: { regions: { cn: [{ id: 201, name: '结算分类', tenant_id: 2002, type_action: 'create_chat', workflow_id: 601 }] } },
      region: 'cn',
      typeId: 201,
      priority: 'P2',
      description: 'switched',
      visibility: 'thread',
      messageId: 'om_settle_form',
      targetFingerprint: JSON.stringify(resolveOncallGroupTarget(dir, 'app', mocks.bot.config.oncallGroup, 'oc_settle')),
      oncallUsername: 'owner',
    });
    await forms.use('app', settleDraft.id, 'ou_owner', async current => {
      current.nativeSubmission = {
        attempts: [{
          sourceLocation: `https://oncall.example.test/chat?bm_form=${settleDraft.id}.abcdef0123456789abcdef01&tenant=2002`,
          username: 'owner',
          preparedAtMs: Date.now(),
          policyFingerprint: JSON.stringify({ enabled: true, flowMode: 'classify', formDisplay: 'thread_card', forwardMode: 'merge' }),
          forwardMode: 'merge',
          typeId: 201,
          region: 'cn',
        }],
      };
    });

    vi.setSystemTime(Date.now() + 5_000);
    const warnings = vi.spyOn(logger, 'warn');
    fetcher.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/oncall_flow/list')) {
        expect(JSON.parse(String(init?.body)).filter_fields).toContainEqual({ field: 'tenant_id', value: [1001], operator: 'in' });
        return response([{
          id: 901,
          tenant_id: 1001,
          region: 'cn_all',
          oncall_question_type_id: 101,
          originator_user: 'owner',
          stage: 'launch_oncall',
          chat_id: 'chat_901',
          source_location: corpSourceLocation,
          oncall_start_time: '2026-06-01 10:00:03',
        }]);
      }
      if (url.includes('/chat_id_to_open_chat_id')) return response('oc_legacy901');
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await reconcileNativeOncallSubmissions('app');
    vi.setSystemTime(Date.now() + 6_000);
    await reconcileNativeOncallSubmissions('app');
    expect(store.getRequest(legacyCorpSource)).toMatchObject({ status: 'succeeded', flowId: '901', openChatId: 'oc_legacy901' });
    expect(store.getRequest(settleSource)).toBeUndefined();
    expect(warnings).not.toHaveBeenCalledWith(expect.stringContaining('Native submission reconciliation will retry'));
    } finally {
      vi.useRealTimers();
    }
  });
});
