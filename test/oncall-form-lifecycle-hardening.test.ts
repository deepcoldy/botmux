import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: { session: { dataDir: '' } },
  bot: { botOpenId: 'ou_bot', config: { brand: 'feishu' as const, oncallGroup: {} as any } },
  publicBase: null as string | null,
  createNativeLinkOverride: undefined as ((...args: any[]) => Promise<string>) | undefined,
  createOncallGroupOverride: undefined as ((...args: any[]) => Promise<{ flowId: string; openChatId: string }>) | undefined,
  invite: vi.fn(),
  mode: vi.fn(),
  reply: vi.fn(),
  update: vi.fn(),
  withdraw: vi.fn(),
  membership: vi.fn(),
  sender: vi.fn(),
  detail: vi.fn(),
  forward: vi.fn(),
  merge: vi.fn(),
  thread: vi.fn(),
  chat: vi.fn(),
  sourceMembers: vi.fn(),
  evaluateTalk: vi.fn(),
  userReceipt: vi.fn(),
  ephemeral: vi.fn(),
  remove: vi.fn(),
}));

vi.mock('../src/im/lark/md-card.js', () => ({ omitReplyCardImages: (card: string) => card }));
vi.mock('../src/config.js', () => ({ config: mocks.config }));
vi.mock('../src/bot-registry.js', () => ({ getBot: () => mocks.bot }));
vi.mock('../src/platform/binding.js', () => ({ publicReverseProxyBaseUrl: () => mocks.publicBase }));
vi.mock('../src/im/lark/event-dispatcher.js', () => ({ evaluateTalk: mocks.evaluateTalk }));
vi.mock('../src/im/lark/client.js', () => ({
  getChatInviteLink: mocks.invite,
  getChatModeStrict: mocks.mode,
  sendEphemeralCard: mocks.ephemeral,
  sendUserMessageReceipt: mocks.userReceipt,
  deleteEphemeralCard: mocks.remove,
  deleteMessage: mocks.withdraw,
  replyMessage: mocks.reply,
  updateMessage: mocks.update,
  resolveSender: mocks.sender,
  getMessageDetail: mocks.detail,
  forwardMessage: mocks.forward,
  mergeForwardMessages: mocks.merge,
  isBotInChat: mocks.membership,
  listThreadMessagesWithContext: mocks.thread,
  listChatMessagesUntil: mocks.chat,
  findCurrentChatUserMembers: mocks.sourceMembers,
}));
vi.mock('../src/im/lark/identity-cache.js', () => ({ resolveSender: mocks.sender }));
vi.mock('../src/services/oncall-platform.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/oncall-platform.js')>();
  return {
    ...actual,
    createNativeOncallLink: (...args: Parameters<typeof actual.createNativeOncallLink>) =>
      mocks.createNativeLinkOverride
        ? mocks.createNativeLinkOverride(...args)
        : actual.createNativeOncallLink(...args),
  };
});
vi.mock('../src/services/oncall-group-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/oncall-group-client.js')>();
  return {
    ...actual,
    createOncallGroup: (...args: Parameters<typeof actual.createOncallGroup>) =>
      mocks.createOncallGroupOverride
        ? mocks.createOncallGroupOverride(...args)
        : actual.createOncallGroup(...args),
  };
});

import { handleOncallFormAction, openOncallForm } from '../src/im/lark/oncall-form-lifecycle.js';
import { retryPendingOncallHandoffs } from '../src/im/lark/oncall-recovery.js';
import { OncallFormStore, type OncallFormDraft } from '../src/services/oncall-form-store.js';
import { OncallGroupApiError, oncallGroupTargetFingerprint } from '../src/services/oncall-group-client.js';
import { OncallGroupStore, type OncallGroupSource } from '../src/services/oncall-group-store.js';
import { nativeFormPolicyFingerprint } from '../src/services/oncall-group-policy.js';
import type { OncallCategory } from '../src/services/oncall-platform.js';

const TARGET = {
  endpoint: 'https://oncall.example.test/api/inf/v1/chat/',
  tenantId: 12,
  typeId: 999,
  region: 'cn',
  emailDomain: 'example.test',
};

const APP_ID = 'cli_app123';

const BASE_SOURCE: OncallGroupSource = {
  appId: APP_ID,
  sessionId: 'session',
  chatId: 'oc_source',
  rootId: 'om_root',
  messageId: 'om_reply',
  questionId: 'om_question',
  answer: 'answer',
};

const BASE_CATEGORY: OncallCategory = {
  id: 34,
  name: 'category-34',
  tenant_id: 12,
  type_action: 'create_chat',
  workflow_id: 10,
};

const SECOND_CATEGORY: OncallCategory = {
  id: 35,
  name: 'category-35',
  tenant_id: 12,
  type_action: 'create_chat',
  workflow_id: 11,
};

const BOTMUX_WORKFLOW = [
  { base: { key: 'summary', label: '问题描述', type: 'input', required: true } },
];

const NATIVE_ONLY_WORKFLOW = [
  { base: { key: 'unsupported_widget', label: '复杂组件', type: 'cascader', required: true } },
];

let dir: string;
let fetcher: ReturnType<typeof vi.fn>;

function apiResponse(data: unknown): Response {
  return new Response(JSON.stringify({ code: 0, data }), {
    headers: { 'content-type': 'application/json' },
  });
}

function draftFilePath(appId: string, draftId: string): string {
  const hash = createHash('sha256').update(JSON.stringify([appId, draftId])).digest('hex');
  return join(dir, 'oncall-groups', 'forms', `${hash}.json`);
}

function readDraftFromDisk(appId: string, draftId: string): OncallFormDraft {
  return JSON.parse(readFileSync(draftFilePath(appId, draftId), 'utf8')) as OncallFormDraft;
}

function writeDraftToDisk(draft: OncallFormDraft): void {
  writeFileSync(draftFilePath(draft.appId, draft.id), JSON.stringify(draft));
}

function listFormFiles(): string[] {
  const formsDir = join(dir, 'oncall-groups', 'forms');
  if (!existsSync(formsDir)) return [];
  return readdirSync(formsDir).filter(name => name.endsWith('.json'));
}

function makeActionEvent(
  action: string,
  draft: Partial<OncallFormDraft> & { id: string; version?: number; messageId?: string },
  options: {
    owner?: string;
    chatId?: string | undefined;
    messageId?: string | undefined;
    omitContext?: boolean;
    option?: string;
    formValue?: Record<string, string>;
  } = {},
): any {
  const hasChatOverride = 'chatId' in options;
  const hasMsgOverride = 'messageId' in options;
  return {
    operator: { open_id: options.owner ?? 'ou_owner' },
    context: options.omitContext
      ? undefined
      : {
          open_chat_id: hasChatOverride ? options.chatId : (draft.source?.chatId ?? BASE_SOURCE.chatId),
          open_message_id: hasMsgOverride ? options.messageId : draft.messageId,
        },
    action: {
      value: { action, draftId: draft.id, version: draft.version ?? 0 },
      ...(options.option !== undefined ? { option: options.option } : {}),
      ...(options.formValue !== undefined ? { form_value: options.formValue } : {}),
    },
  };
}

function createPrivateSource(ownerOpenId = 'ou_owner'): OncallGroupSource {
  return {
    appId: APP_ID,
    sessionId: 'oncall-private-session',
    chatId: 'oc_dm',
    rootId: 'om_dm_entry',
    messageId: 'om_dm_entry',
    questionId: 'om_dm_entry',
    publicQuestionId: 'om_question',
    answer: '',
    privateIntake: {
      appId: APP_ID,
      groupChatId: 'oc_source',
      groupMessageId: 'om_reply',
      chatId: 'oc_dm',
      rootMessageId: 'om_dm_entry',
      ownerOpenId,
      createdAtMs: Date.now(),
    },
  };
}

function openStoredDraft(overrides: Partial<Omit<OncallFormDraft, 'id' | 'version' | 'createdAtMs'>> = {}): OncallFormDraft {
  return new OncallFormStore(dir).open({
    appId: APP_ID,
    ownerOpenId: 'ou_owner',
    source: BASE_SOURCE,
    choices: { regions: { cn: [BASE_CATEGORY, SECOND_CATEGORY] } },
    region: 'cn',
    typeId: BASE_CATEGORY.id,
    priority: 'P2',
    description: 'question',
    oncallUsername: 'owner',
    formVersion: 0,
    targetFingerprint: oncallGroupTargetFingerprint(TARGET),
    visibility: 'thread',
    messageId: 'om_form_card',
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'oncall-form-lifecycle-hardening-'));
  mocks.config.session.dataDir = dir;
  mocks.publicBase = null;
  mocks.createNativeLinkOverride = undefined;
  mocks.createOncallGroupOverride = undefined;
  mocks.bot.config.oncallGroup = {
    enabled: true,
    chatIds: ['oc_source'],
    flowMode: 'classify',
    formDisplay: 'thread_card',
  };
  mocks.invite.mockResolvedValue('https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=invite-oc_created');
  mocks.mode.mockResolvedValue('group');
  mocks.sender.mockResolvedValue({ email: 'owner@example.test' });
  mocks.detail.mockResolvedValue({ body: { content: 'question' } });
  mocks.reply.mockResolvedValue('om_form_card');
  mocks.update.mockResolvedValue(undefined);
  mocks.withdraw.mockResolvedValue(true);
  mocks.membership.mockResolvedValue(true);
  mocks.forward.mockResolvedValue('om_forwarded');
  mocks.thread.mockResolvedValue([]);
  mocks.chat.mockResolvedValue([]);
  mocks.sourceMembers.mockResolvedValue(new Set(['ou_owner']));
  mocks.evaluateTalk.mockImplementation(
    (_appId: string, _chatId: string, _openId: string, _senderUnionId: undefined, _memberUnionId: string | undefined, chatType: 'group' | 'p2p') =>
      chatType === 'group' ? { allowed: true, reason: 'oncall' } : { allowed: false, reason: 'none' },
  );

  writeFileSync(join(dir, 'oncall-group-targets.json'), JSON.stringify({ [APP_ID]: TARGET }));
  const groups = new OncallGroupStore(dir);
  groups.registerTurn(APP_ID, 'session', BASE_SOURCE.questionId);
  groups.recordSource({
    ...BASE_SOURCE,
    cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }),
  });

  vi.stubEnv('ONCALL_SERVICE_SECRET', 'secret-token');
  fetcher = vi.fn().mockImplementation(async (url: string) => {
    if (url.includes('/workflow/10')) {
      return apiResponse({ tenant_id: 12, type_id: 34, config: JSON.stringify(BOTMUX_WORKFLOW) });
    }
    if (url.includes('/workflow/11')) {
      return apiResponse({ tenant_id: 12, type_id: 35, config: '[]' });
    }
    if (url.includes('tools/lark_dialog_url')) {
      return apiResponse({
        lark_dialog_url: 'https://applink.feishu.cn/client/web_url/open?url=https%3A%2F%2Foncall.example.test%2Fchat%3Ftenant%3D12',
      });
    }
    return apiResponse({ region: { cn: [BASE_CATEGORY, SECOND_CATEGORY] } });
  });
  vi.stubGlobal('fetch', fetcher);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('openOncallForm fail-closed pre-gates', () => {
  it.each([
    ['missing open_id', {}],
    ['empty open_id', { open_id: '' }],
    ['non-ou_ open_id', { open_id: 'cli_attacker' }],
  ])('rejects invalid operator identity (%s) before any upstream RPC or disk draft write', async (_label, operator) => {
    await expect(openOncallForm(BASE_SOURCE, operator as any)).rejects.toThrow('无法确认表单身份');
    expect(fetcher).not.toHaveBeenCalled();
    expect(mocks.mode).not.toHaveBeenCalled();
    expect(mocks.sender).not.toHaveBeenCalled();
    expect(mocks.detail).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(listFormFiles()).toEqual([]);
  });

  it.each([
    ['direct flowMode', { enabled: true, chatIds: ['oc_source'], flowMode: 'direct', formDisplay: 'thread_card' }],
    ['native formDisplay', { enabled: true, chatIds: ['oc_source'], flowMode: 'classify', formDisplay: 'native' }],
    ['disabled feature', { enabled: false, chatIds: ['oc_source'], flowMode: 'classify', formDisplay: 'thread_card' }],
  ])('rejects disallowed route policy (%s) before upstream RPC or creating orphan drafts', async (_label, policy) => {
    mocks.bot.config.oncallGroup = policy;
    await expect(openOncallForm(BASE_SOURCE, { open_id: 'ou_owner' })).rejects.toThrow('转人工配置已变更，请重新打开');
    expect(fetcher).not.toHaveBeenCalled();
    expect(mocks.mode).not.toHaveBeenCalled();
    expect(mocks.sender).not.toHaveBeenCalled();
    expect(listFormFiles()).toEqual([]);
  });

  it('rejects revoked private intake member before upstream RPC or creating orphan drafts', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      privateIntakeChatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
    };
    mocks.sourceMembers.mockResolvedValue(new Set(['ou_other']));
    const privateSource = createPrivateSource('ou_owner');

    await expect(openOncallForm(privateSource, { open_id: 'ou_owner' })).rejects.toThrow('暂时无法确认咨询权限');
    expect(fetcher).not.toHaveBeenCalled();
    expect(mocks.sender).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(listFormFiles()).toEqual([]);
  });

  it('rejects opening a form when a non-failed request already exists before upstream RPC or draft writes', async () => {
    const groups = new OncallGroupStore(dir);
    groups.claim(BASE_SOURCE, 'ou_owner');

    await expect(openOncallForm(BASE_SOURCE, { open_id: 'ou_owner' })).rejects.toThrow('表单配置或请求状态已变更');
    expect(fetcher).not.toHaveBeenCalled();
    expect(mocks.mode).not.toHaveBeenCalled();
    expect(listFormFiles()).toEqual([]);
  });

  it('allows reopening and refreshing the published draft owned by the pending attempt', async () => {
    const groups = new OncallGroupStore(dir);
    groups.claim(BASE_SOURCE, 'ou_owner');
    const attemptId = groups.getRequest(BASE_SOURCE)?.attemptId;
    expect(attemptId).toBeTruthy();
    openStoredDraft({ messageId: 'om_form_card', submittingAttemptId: attemptId });

    const result = await openOncallForm(BASE_SOURCE, { open_id: 'ou_owner' });

    expect(result.toast.type).toBe('info');
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(mocks.update).toHaveBeenCalledWith(
      APP_ID,
      'om_form_card',
      expect.any(String),
      expect.objectContaining({ beforeWrite: expect.any(Function) }),
    );
  });

  it('rejects reopening a pending attempt when messageId is empty', async () => {
    const groups = new OncallGroupStore(dir);
    groups.claim(BASE_SOURCE, 'ou_owner');
    const attemptId = groups.getRequest(BASE_SOURCE)?.attemptId;
    openStoredDraft({ messageId: '', submittingAttemptId: attemptId });

    await expect(openOncallForm(BASE_SOURCE, { open_id: 'ou_owner' }))
      .rejects.toThrow('表单配置或请求状态已变更');
    expect(mocks.reply).not.toHaveBeenCalled();
  });
});

describe('draft transactional rollback atomicity', () => {
  it('rolls back nested sidebarLink refresh and draft fields when openOncallForm post-check fails after prepareOncallFormSelection', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      privateIntakeChatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
    };
    const privateSource = createPrivateSource('ou_owner');
    const groups = new OncallGroupStore(dir);
    groups.registerTurn(APP_ID, privateSource.sessionId!, privateSource.questionId);
    groups.recordSource({
      ...privateSource,
      cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }),
    });

    const policyFingerprint = nativeFormPolicyFingerprint(mocks.bot.config.oncallGroup, 'oc_source')!;
    const existing = openStoredDraft({
      source: privateSource,
      messageId: 'om_form_card',
      typeId: BASE_CATEGORY.id,
      nativeFormLink: undefined,
      botmuxFields: undefined,
    });
    const marker = `${existing.id}.0123456789abcdef01234567`;
    const originalHref = `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(`https://oncall.example.test/chat?tenant=12&bm_form=${marker}&query=old`)}`;
    existing.nativeSubmission = {
      attempts: [{
        sourceLocation: `https://oncall.example.test/chat?tenant=12&bm_form=${marker}&query=old`,
        username: 'owner',
        preparedAtMs: Date.now() - 1000,
        policyFingerprint,
        forwardMode: 'individual',
        typeId: BASE_CATEGORY.id,
        region: 'cn',
        sidebarLink: { token: 'stable-token', href: originalHref },
      }],
    };
    writeDraftToDisk(existing);
    const beforeDisk = readDraftFromDisk(APP_ID, existing.id);

    // Allow pre-gate access check, let prepareOncallFormSelection fully mutate current (refreshing
    // duplicate.sidebarLink.href and setting nativeFormLink), then revoke membership for the
    // in-lock post-check so openOncallForm must roll back all nested and top-level mutations.
    mocks.sourceMembers
      .mockResolvedValueOnce(new Set(['ou_owner']))
      .mockResolvedValueOnce(new Set(['ou_other']));
    mocks.createNativeLinkOverride = async () =>
      `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(`https://oncall.example.test/chat?tenant=12&bm_form=${marker}&query=new`)}`;

    await expect(openOncallForm(privateSource, { open_id: 'ou_owner' })).rejects.toThrow('暂时无法确认咨询权限');

    const afterDisk = readDraftFromDisk(APP_ID, existing.id);
    expect(afterDisk).toEqual(beforeDisk);
    expect(afterDisk.nativeSubmission?.attempts[0]?.sidebarLink?.href).toBe(originalHref);
    expect(afterDisk.nativeFormLink).toBeUndefined();
    expect(afterDisk.botmuxFields).toBeUndefined();
  });

  it('rolls back selection and preparation mutations when route validation fails before attempt recording', async () => {
    const policyFingerprint = nativeFormPolicyFingerprint(mocks.bot.config.oncallGroup, 'oc_source')!;
    const existing = openStoredDraft({
      typeId: BASE_CATEGORY.id,
      priority: 'P2',
      oncallUsername: 'owner',
    });
    const marker = `${existing.id}.abcdef0123456789abcdef01`;
    const originalHref = `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(`https://oncall.example.test/chat?tenant=12&bm_form=${marker}&query=old`)}`;
    existing.nativeSubmission = {
      attempts: [{
        sourceLocation: `https://oncall.example.test/chat?tenant=12&bm_form=${marker}&query=old`,
        username: 'owner',
        preparedAtMs: Date.now() - 1000,
        policyFingerprint,
        forwardMode: 'individual',
        typeId: BASE_CATEGORY.id,
        region: 'cn',
        sidebarLink: { token: 'stable-token', href: originalHref },
      }],
    };
    writeDraftToDisk(existing);
    const beforeDisk = readDraftFromDisk(APP_ID, existing.id);

    // Trigger native form preparation with a mutated policy during link generation so assertOncallRouteUnchanged throws.
    mocks.createNativeLinkOverride = async () => {
      mocks.bot.config.oncallGroup = {
        ...mocks.bot.config.oncallGroup,
        formDisplay: 'native',
      };
      return `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(`https://oncall.example.test/chat?tenant=12&bm_form=${marker}&query=refreshed`)}`;
    };

    const result = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', existing, { option: 'P1' }),
      APP_ID,
    );
    expect(result.toast.type).toBe('error');

    const afterDisk = readDraftFromDisk(APP_ID, existing.id);
    expect(afterDisk).toEqual(beforeDisk);
    expect(afterDisk.priority).toBe('P2');
    expect(afterDisk.nativeSubmission?.attempts[0]?.sidebarLink?.href).toBe(originalHref);
  });

  it('does not persist oncallUsername or description when submit fails before persist', async () => {
    const existing = openStoredDraft({
      oncallUsername: undefined,
      description: '',
    });
    const beforeDisk = readDraftFromDisk(APP_ID, existing.id);

    fetcher.mockImplementation(async (url: string) => {
      if (url.includes('multi_region_type_with_user')) {
        return new Response('boom', { status: 500 });
      }
      return apiResponse({});
    });

    const result = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_submit', existing),
      APP_ID,
    );
    expect(result.toast.type).toBe('error');

    const afterDisk = readDraftFromDisk(APP_ID, existing.id);
    expect(afterDisk).toEqual(beforeDisk);
    expect(afterDisk.oncallUsername).toBeUndefined();
  });
});

describe('native form link validation, hostedSourceLocation preservation, and attempts resilience', () => {
  it.each([
    ['javascript protocol in nested url', 'https://applink.feishu.cn/client/web_url/open?url=javascript%3Aalert(1)'],
    ['file protocol in nested url', 'https://applink.feishu.cn/client/web_url/open?url=file%3A%2F%2F%2Fetc%2Fpasswd'],
    ['data protocol in nested url', 'https://applink.feishu.cn/client/web_url/open?url=data%3Atext%2Fhtml%2C%3Cscript%3Ealert(1)%3C%2Fscript%3E'],
    ['missing url query param', 'https://applink.feishu.cn/client/web_url/open?foo=bar'],
    ['malformed outer url', 'not-a-valid-url'],
    ['javascript outer protocol', 'javascript:alert(1)?url=https%3A%2F%2Foncall.example.test%2Fchat'],
  ])('rejects malformed or dangerous native form link (%s) without throwing TypeError or persisting', async (_label, badLink) => {
    const existing = openStoredDraft({ typeId: BASE_CATEGORY.id, priority: 'P2' });
    const beforeDisk = readDraftFromDisk(APP_ID, existing.id);
    mocks.createNativeLinkOverride = async () => badLink;

    const result = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', existing, { option: 'P1' }),
      APP_ID,
    );
    expect(result.toast.type).toBe('error');
    expect(result.toast.content).toBe('人工 Oncall 表单链接无效，请重试');

    const afterDisk = readDraftFromDisk(APP_ID, existing.id);
    expect(afterDisk).toEqual(beforeDisk);
    expect(afterDisk.nativeFormLink).toBeUndefined();
    expect(afterDisk.nativeSubmission).toBeUndefined();
  });

  it('computes hostedSourceLocation from the full page URL even when bm_form appears past char 200', async () => {
    mocks.publicBase = 'https://proxy.example.test';
    const existing = openStoredDraft({ typeId: BASE_CATEGORY.id, priority: 'P2' });
    const marker = `${existing.id}.0123456789abcdef01234567`;
    const longPadding = 'a'.repeat(230);
    const innerUrl = `https://oncall.example.test/chat?tenant=12&padding=${longPadding}&bm_form=${marker}`;
    const fullAppLink = `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(innerUrl)}`;
    mocks.createNativeLinkOverride = async () => fullAppLink;

    const result = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', existing, { option: 'P1' }),
      APP_ID,
    );
    expect(result.toast.type).toBe('info');

    const afterDisk = readDraftFromDisk(APP_ID, existing.id);
    const attempt = afterDisk.nativeSubmission?.attempts.at(-1);
    expect(attempt).toBeDefined();
    expect(attempt!.sourceLocation.length).toBeLessThanOrEqual(200);
    expect(attempt!.hostedSourceLocation).toBe(`https://oncall.example.test/chat?bm_form=${marker}`);
    expect(attempt!.hostedSourceLocation).not.toContain('bm_form=null');
    expect(attempt!.sidebarLink?.hostedHref).toContain('https%3A%2F%2Fproxy.example.test');
  });

  it('filters corrupted nativeSubmission.attempts and retains every valid selection', async () => {
    const categories: OncallCategory[] = Array.from({ length: 40 }, (_, index) => ({
      id: 100 + index,
      name: `cat-${100 + index}`,
      tenant_id: 12,
      type_action: 'create_chat',
      workflow_id: 200 + index,
    }));

    fetcher.mockImplementation(async (url: string) => {
      const match = url.match(/\/workflow\/(\d+)/);
      if (match) {
        const wfId = Number(match[1]);
        return apiResponse({ tenant_id: 12, type_id: wfId - 100, config: JSON.stringify(NATIVE_ONLY_WORKFLOW) });
      }
      return apiResponse({ region: { cn: categories } });
    });

    const existing = openStoredDraft({
      choices: { regions: { cn: categories } },
      region: 'cn',
      typeId: categories[0]!.id,
    });

    // Inject non-array attempts first.
    const corruptedNonArray = readDraftFromDisk(APP_ID, existing.id) as any;
    corruptedNonArray.nativeSubmission = { attempts: 'corrupted-string' };
    writeDraftToDisk(corruptedNonArray);

    mocks.createNativeLinkOverride = async (_target, _secret, _user, _desc, _brand, _fetcher, selection) => {
      const inner = `https://oncall.example.test/chat?tenant=12&type=${selection.typeId}&bm_form=${selection.formId}`;
      return `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(inner)}`;
    };

    const first = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_category', readDraftFromDisk(APP_ID, existing.id), { option: String(categories[1]!.id) }),
      APP_ID,
    );
    expect(first.toast.type).toBe('info');
    expect(readDraftFromDisk(APP_ID, existing.id).nativeSubmission?.attempts).toHaveLength(1);

    // Inject null and partial malformed elements alongside the valid attempt.
    const withGarbage = readDraftFromDisk(APP_ID, existing.id) as any;
    withGarbage.nativeSubmission.attempts.unshift(null, { sourceLocation: 123 }, { sourceLocation: 'https://x.test' });
    writeDraftToDisk(withGarbage);

    // Switch through 40 distinct native categories.
    for (let i = 0; i < 40; i++) {
      const current = readDraftFromDisk(APP_ID, existing.id);
      const nextCat = categories[i]!;
      if (current.typeId === nextCat.id) continue;
      const res = await handleOncallFormAction(
        makeActionEvent('oncall_group_form_category', current, { option: String(nextCat.id) }),
        APP_ID,
      );
      expect(res.toast.type).toBe('info');
    }

    const finalDraft = readDraftFromDisk(APP_ID, existing.id);
    const finalAttempts = finalDraft.nativeSubmission?.attempts ?? [];
    expect(finalAttempts).toHaveLength(40);
    expect(finalAttempts.at(-1)?.typeId).toBe(categories[39]!.id);
    expect(finalAttempts.every(item => item && typeof item.sourceLocation === 'string' && Number.isSafeInteger(item.typeId))).toBe(true);
  });

  it('retains the refreshed duplicate attempt when the bounded list is full', async () => {
    const policyFingerprint = nativeFormPolicyFingerprint(mocks.bot.config.oncallGroup, 'oc_source')!;
    const existing = openStoredDraft({ typeId: BASE_CATEGORY.id, priority: 'P2', oncallUsername: 'owner' });
    const marker = `${existing.id}.${createHash('sha256')
      .update(JSON.stringify([existing.region, BASE_CATEGORY.id, existing.priority, 'owner', policyFingerprint, null]))
      .digest('hex').slice(0, 24)}`;
    const sourceLocation = `https://oncall.example.test/chat?tenant=12&bm_form=${marker}`;
    const newHref = `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(sourceLocation)}&refreshed=1`;
    const attempts = Array.from({ length: 33 }, (_, index) => ({
      sourceLocation: index === 0
        ? sourceLocation
        : `https://oncall.example.test/chat?tenant=12&type=${100 + index}&bm_form=${marker}`,
      username: 'owner',
      preparedAtMs: Date.now() - index,
      policyFingerprint,
      forwardMode: 'individual' as const,
      typeId: index === 0 ? BASE_CATEGORY.id : 100 + index,
      region: 'cn',
      sidebarLink: {
        token: index === 0 ? 'current-token' : `token-${index}`,
        href: index === 0 ? 'https://old.example.test/link' : `https://example.test/${index}`,
      },
    }));
    writeDraftToDisk({ ...existing, nativeSubmission: { attempts } } as any);
    mocks.createNativeLinkOverride = async () => newHref;

    const result = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', readDraftFromDisk(APP_ID, existing.id), { option: 'P2' }),
      APP_ID,
    );

    expect(result.toast.type).toBe('info');
    const finalDraft = readDraftFromDisk(APP_ID, existing.id);
    const finalAttempts = finalDraft.nativeSubmission?.attempts ?? [];
    expect(finalAttempts).toHaveLength(33);
    const current = finalAttempts.find(item => item.typeId === BASE_CATEGORY.id);
    expect(current?.sidebarLink?.href).toBe(newHref);
    expect(current?.sidebarLink?.token).toBe('current-token');
    expect(finalAttempts.at(-1)?.typeId).toBe(BASE_CATEGORY.id);
    expect(finalDraft.nativeFormLink).toBe(newHref);
  });

  it('preserves every valid old selection, including unreceipted links, after adding a new one', async () => {
    const policyFingerprint = nativeFormPolicyFingerprint(mocks.bot.config.oncallGroup, 'oc_source')!;
    const existing = openStoredDraft({ typeId: BASE_CATEGORY.id, priority: 'P2', oncallUsername: 'owner' });
    const marker = `${existing.id}.${'0'.repeat(24)}`;
    const attempts = Array.from({ length: 33 }, (_, index) => ({
      sourceLocation: `https://oncall.example.test/chat?bm_form=${marker}&type=${100 + index}`,
      username: 'owner',
      preparedAtMs: Date.now() - index,
      policyFingerprint,
      forwardMode: 'individual' as const,
      typeId: 100 + index,
      region: 'cn',
      ...(index === 0 ? { receipt: { flowId: 'flow-receipt', openChatId: 'oc_receipt' } } : {}),
    }));
    writeDraftToDisk({ ...existing, nativeSubmission: { attempts } } as any);
    mocks.createNativeLinkOverride = async () =>
      `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(`https://oncall.example.test/chat?bm_form=${marker}&type=34`)}`;

    const result = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', readDraftFromDisk(APP_ID, existing.id), { option: 'P2' }),
      APP_ID,
    );

    expect(result.toast.type).toBe('info');
    const finalAttempts = readDraftFromDisk(APP_ID, existing.id).nativeSubmission?.attempts ?? [];
    expect(finalAttempts).toHaveLength(34);
    expect(finalAttempts[0]?.typeId).toBe(100);
    expect(finalAttempts.some(item => item.receipt?.flowId === 'flow-receipt')).toBe(true);
  });

  it('does not dedupe long links whose marker differs after the 200-character prefix', async () => {
    mocks.publicBase = 'https://proxy.example.test';
    const policyFingerprint = nativeFormPolicyFingerprint(mocks.bot.config.oncallGroup, 'oc_source')!;
    const existing = openStoredDraft({ typeId: BASE_CATEGORY.id, priority: 'P2', oncallUsername: 'owner' });
    const markerP2 = `${existing.id}.${'0'.repeat(24)}`;
    const markerP1 = `${existing.id}.${'f'.repeat(24)}`;
    const padding = 'a'.repeat(230);
    const pageP2 = `https://oncall.example.test/chat?tenant=12&padding=${padding}&bm_form=${markerP2}`;
    const pageP1 = `https://oncall.example.test/chat?tenant=12&padding=${padding}&bm_form=${markerP1}`;
    const oldAttempt = {
      sourceLocation: pageP2.slice(0, 200),
      hostedSourceLocation: `https://oncall.example.test/chat?bm_form=${markerP2}`,
      username: 'owner',
      preparedAtMs: Date.now(),
      policyFingerprint,
      forwardMode: 'individual' as const,
      typeId: BASE_CATEGORY.id,
      region: 'cn',
      receipt: { flowId: 'flow-p2', openChatId: 'oc_p2' },
      sidebarLink: { token: 'p2-token', href: 'https://old.example.test/p2' },
    };
    writeDraftToDisk({ ...existing, nativeSubmission: { attempts: [oldAttempt] } } as any);
    mocks.createNativeLinkOverride = async () =>
      `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent(pageP1)}`;

    const result = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', readDraftFromDisk(APP_ID, existing.id), { option: 'P1' }),
      APP_ID,
    );

    expect(result.toast.type).toBe('info');
    const attempts = readDraftFromDisk(APP_ID, existing.id).nativeSubmission?.attempts ?? [];
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.receipt).toEqual({ flowId: 'flow-p2', openChatId: 'oc_p2' });
    const current = attempts.at(-1)!;
    expect(current.hostedSourceLocation).toContain(markerP1);
    expect(current.receipt).toBeUndefined();
    expect(current.sidebarLink?.token).not.toBe('p2-token');
  });

  it('preserves persisted attempts and receipts on read so recovery can still find them', () => {
    const policyFingerprint = nativeFormPolicyFingerprint(mocks.bot.config.oncallGroup, 'oc_source')!;
    const existing = openStoredDraft({ typeId: BASE_CATEGORY.id, oncallUsername: 'owner' });
    const attempts = Array.from({ length: 33 }, (_, index) => ({
      sourceLocation: `https://oncall.example.test/chat?bm_form=${existing.id}.${index.toString(16).padStart(24, '0')}`,
      username: 'owner',
      preparedAtMs: Date.now(),
      policyFingerprint,
      forwardMode: 'individual' as const,
      typeId: BASE_CATEGORY.id,
      region: 'cn',
      ...(index === 0 ? {
        sidebarLink: { token: 'receipt-token', href: 'https://old.example.test/link' },
        receipt: { flowId: 'flow-1', openChatId: 'oc_created' },
      } : {}),
    }));
    writeDraftToDisk({ ...existing, nativeSubmission: { attempts: [null, ...attempts] } } as any);

    const pending = new OncallFormStore(dir).pendingNativeSubmissions(APP_ID);
    const found = pending.find(draft => draft.id === existing.id);
    expect(found?.nativeSubmission?.attempts).toHaveLength(33);
    expect(found?.nativeSubmission?.attempts[0]?.sidebarLink?.token).toBe('receipt-token');
    expect(found?.nativeSubmission?.attempts[0]?.receipt).toEqual({ flowId: 'flow-1', openChatId: 'oc_created' });
  });
});

describe('concurrent failure monotonicity and submitError sanitization', () => {
  it('does not overwrite a newer user selection with a stale failed attempt error in delayed afterAck', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
      customFormMode: 'botmux',
      forwardMode: 'none',
    };

    const existing = openStoredDraft({
      typeId: BASE_CATEGORY.id,
      botmuxFields: [{ key: 'summary', label: '问题描述', type: 'input', required: true }],
      formVersion: 0,
    });

    let rejectCreation!: (err: unknown) => void;
    mocks.createOncallGroupOverride = () => new Promise((_resolve, reject) => {
      rejectCreation = reject;
    });

    const submitResult = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_botmux_submit', existing, { formValue: { oncall_field_0: 'hello issue' } }),
      APP_ID,
    );
    expect(submitResult.toast.type).toBe('info');
    expect(typeof submitResult.afterAck).toBe('function');

    // Attempt A1 fails on the platform and records status='failed' in OncallGroupStore.
    rejectCreation(new OncallGroupApiError(false, 422, 'http'));
    // Wait a microtask so creation's rejection handler persists status='failed'.
    await new Promise(resolve => setTimeout(resolve, 10));

    // Before delayed afterAck runs, the user switches category (which clears submittingAttemptId).
    const beforeSwitch = readDraftFromDisk(APP_ID, existing.id);
    expect(beforeSwitch.submittingAttemptId).toBeTruthy();

    const switchResult = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_category', beforeSwitch, { option: String(SECOND_CATEGORY.id) }),
      APP_ID,
    );
    expect(switchResult.toast.type).toBe('info');

    const afterSwitch = readDraftFromDisk(APP_ID, existing.id);
    expect(afterSwitch.typeId).toBe(SECOND_CATEGORY.id);
    expect(afterSwitch.submittingAttemptId).toBeUndefined();
    expect(afterSwitch.submitError).toBeUndefined();

    // Now the delayed afterAck from attempt A1 finally executes.
    await expect(submitResult.afterAck()).rejects.toThrow();

    const afterDelayedAck = readDraftFromDisk(APP_ID, existing.id);
    expect(afterDelayedAck.typeId).toBe(SECOND_CATEGORY.id);
    expect(afterDelayedAck.submitError).toBeUndefined();
    expect(afterDelayedAck.closed).toBeFalsy();
    const formUpdates = mocks.update.mock.calls.filter(call => call[1] === existing.messageId);
    expect(formUpdates.length).toBeGreaterThan(0);
    const refreshedCard = String(formUpdates.at(-1)![2]);
    expect(refreshedCard).toContain(SECOND_CATEGORY.name);
    expect(refreshedCard).not.toContain('建群失败，请检查表单内容');
    expect(new OncallGroupStore(dir).getRequest(BASE_SOURCE)?.formClosePending).toBe(false);
  });

  it('keeps formClosePending when a stale failed afterAck cannot refresh the current card', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
      customFormMode: 'botmux',
      forwardMode: 'none',
    };

    const existing = openStoredDraft({
      typeId: BASE_CATEGORY.id,
      botmuxFields: [{ key: 'summary', label: '问题描述', type: 'input', required: true }],
      formVersion: 0,
    });
    let rejectCreation!: (err: unknown) => void;
    mocks.createOncallGroupOverride = () => new Promise((_resolve, reject) => {
      rejectCreation = reject;
    });

    const submitResult = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_botmux_submit', existing, { formValue: { oncall_field_0: 'hello issue' } }),
      APP_ID,
    );
    rejectCreation(new OncallGroupApiError(false, 422, 'http'));
    await new Promise(resolve => setTimeout(resolve, 10));

    const beforeSwitch = readDraftFromDisk(APP_ID, existing.id);
    await handleOncallFormAction(
      makeActionEvent('oncall_group_form_category', beforeSwitch, { option: String(SECOND_CATEGORY.id) }),
      APP_ID,
    );
    mocks.update.mockImplementation(async (_appId: string, messageId: string) => {
      if (messageId === existing.messageId) throw new Error('patch failed');
    });

    await expect(submitResult.afterAck()).rejects.toThrow();

    expect(new OncallGroupStore(dir).getRequest(BASE_SOURCE)?.formClosePending).toBe(true);
  });

  it('retires the card when cancellation follows a published failure card with cleared marker', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
      customFormMode: 'botmux',
      forwardMode: 'none',
    };

    const existing = openStoredDraft({
      typeId: BASE_CATEGORY.id,
      botmuxFields: [{ key: 'summary', label: '问题描述', type: 'input', required: true }],
      formVersion: 0,
    });
    let rejectCreation!: (err: unknown) => void;
    mocks.createOncallGroupOverride = () => new Promise((_resolve, reject) => {
      rejectCreation = reject;
    });

    const submitResult = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_botmux_submit', existing, { formValue: { oncall_field_0: 'hello issue' } }),
      APP_ID,
    );
    rejectCreation(new OncallGroupApiError(false, 422, 'http'));
    await new Promise(resolve => setTimeout(resolve, 10));
    await expect(submitResult.afterAck()).rejects.toThrow();
    expect(new OncallGroupStore(dir).getRequest(BASE_SOURCE)?.formClosePending).toBe(false);

    const cancelResult = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_cancel', readDraftFromDisk(APP_ID, existing.id)),
      APP_ID,
    );
    expect(cancelResult.toast.type).toBe('info');
    await cancelResult.afterAck!();

    const closed = readDraftFromDisk(APP_ID, existing.id);
    expect(closed.closed).toBe(true);
    const lastCard = String(mocks.update.mock.calls.filter(call => call[1] === existing.messageId).at(-1)![2]);
    expect(lastCard).not.toContain('选择问题区域');
    expect(new OncallGroupStore(dir).getRequest(BASE_SOURCE)?.formClosePending).toBe(false);
  });

  it('does not close the draft when cancellation re-arm write fails', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
      customFormMode: 'botmux',
      forwardMode: 'none',
    };

    const existing = openStoredDraft({
      typeId: BASE_CATEGORY.id,
      botmuxFields: [{ key: 'summary', label: '问题描述', type: 'input', required: true }],
      formVersion: 0,
    });
    let rejectCreation!: (err: unknown) => void;
    mocks.createOncallGroupOverride = () => new Promise((_resolve, reject) => {
      rejectCreation = reject;
    });

    const submitResult = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_botmux_submit', existing, { formValue: { oncall_field_0: 'hello issue' } }),
      APP_ID,
    );
    rejectCreation(new OncallGroupApiError(false, 422, 'http'));
    await new Promise(resolve => setTimeout(resolve, 10));
    await expect(submitResult.afterAck()).rejects.toThrow();
    expect(new OncallGroupStore(dir).getRequest(BASE_SOURCE)?.formClosePending).toBe(false);

    const finishSpy = vi.spyOn(OncallGroupStore.prototype, 'finish').mockImplementationOnce(() => {
      throw new Error('finish write failed');
    });
    try {
      const cancelResult = await handleOncallFormAction(
        makeActionEvent('oncall_group_form_cancel', readDraftFromDisk(APP_ID, existing.id)),
        APP_ID,
      );
      expect(cancelResult.toast.type).toBe('error');
      const draft = readDraftFromDisk(APP_ID, existing.id);
      expect(draft.closed).toBeFalsy();
      expect(new OncallGroupStore(dir).getRequest(BASE_SOURCE)?.formClosePending).toBe(false);
    } finally {
      finishSpy.mockRestore();
    }
  });

  it('does not inject the stale failure banner during recovery after the user changed selection', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
      customFormMode: 'botmux',
      forwardMode: 'none',
    };

    const existing = openStoredDraft({
      typeId: BASE_CATEGORY.id,
      botmuxFields: [{ key: 'summary', label: '问题描述', type: 'input', required: true }],
      formVersion: 0,
    });
    let rejectCreation!: (err: unknown) => void;
    mocks.createOncallGroupOverride = () => new Promise((_resolve, reject) => {
      rejectCreation = reject;
    });

    const submitResult = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_botmux_submit', existing, { formValue: { oncall_field_0: 'hello issue' } }),
      APP_ID,
    );
    rejectCreation(new OncallGroupApiError(false, 422, 'http'));
    await new Promise(resolve => setTimeout(resolve, 10));

    const beforeSwitch = readDraftFromDisk(APP_ID, existing.id);
    await handleOncallFormAction(
      makeActionEvent('oncall_group_form_category', beforeSwitch, { option: String(SECOND_CATEGORY.id) }),
      APP_ID,
    );
    mocks.update.mockImplementation(async (_appId: string, messageId: string) => {
      if (messageId === existing.messageId) throw new Error('patch failed');
    });
    await expect(submitResult.afterAck()).rejects.toThrow();
    expect(new OncallGroupStore(dir).getRequest(BASE_SOURCE)?.formClosePending).toBe(true);

    mocks.update.mockResolvedValue(undefined);
    await retryPendingOncallHandoffs(APP_ID);

    const recovered = readDraftFromDisk(APP_ID, existing.id);
    expect(recovered.submitError).toBeUndefined();
    const lastCard = String(mocks.update.mock.calls.filter(call => call[1] === existing.messageId).at(-1)![2]);
    expect(lastCard).toContain(SECOND_CATEGORY.name);
    expect(lastCard).not.toContain('建群失败，请检查表单内容');
    expect(new OncallGroupStore(dir).getRequest(BASE_SOURCE)?.formClosePending).toBe(false);
  });

  it('sanitizes non-OncallGroupApiError into generic copy and strips control chars / bounds length on OncallGroupApiError', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
      customFormMode: 'botmux',
      forwardMode: 'none',
    };

    // Case 1: OncallGroupApiError with control characters and oversized message (>200 chars).
    const draft1 = openStoredDraft({
      typeId: BASE_CATEGORY.id,
      botmuxFields: [{ key: 'summary', label: '问题描述', type: 'input', required: true }],
      formVersion: 0,
    });
    const noisyApiError = new OncallGroupApiError(false, 422, 'api');
    noisyApiError.message = `异常\t详情\n换行 ${'A'.repeat(400)}`;
    mocks.createOncallGroupOverride = async () => {
      throw noisyApiError;
    };

    const res1 = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_botmux_submit', draft1, { formValue: { oncall_field_0: 'detail' } }),
      APP_ID,
    );
    await expect(res1.afterAck()).rejects.toThrow();

    const disk1 = readDraftFromDisk(APP_ID, draft1.id);
    expect(disk1.submitError).toBeDefined();
    expect(disk1.submitError!.length).toBeLessThanOrEqual(200);
    expect(disk1.submitError).not.toMatch(/[\u0000-\u001f\u007f]/);

    // Case 2: Non-OncallGroupApiError containing sensitive internal details when request settles as failed.
    const groups = new OncallGroupStore(dir);
    let rejectNonApi!: (err: unknown) => void;
    mocks.createOncallGroupOverride = () => new Promise((_resolve, reject) => {
      rejectNonApi = reject;
    });

    const currentDraft = readDraftFromDisk(APP_ID, draft1.id);
    const res2 = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_botmux_submit', currentDraft, { formValue: { oncall_field_0: 'detail-2' } }),
      APP_ID,
    );
    const attemptId2 = readDraftFromDisk(APP_ID, draft1.id).submittingAttemptId!;
    // Simulate a non-API error carrying sensitive internal info while request state is settled as failed.
    const sensitiveError = new Error(`INTERNAL_SECRET_HOST /var/run/secret ${'x'.repeat(2000)}`);
    rejectNonApi(sensitiveError);
    await new Promise(resolve => setTimeout(resolve, 10));
    const reqDir = join(dir, 'oncall-groups', 'session-requests');
    for (const file of readdirSync(reqDir).filter(name => name.endsWith('.json'))) {
      const fullPath = join(reqDir, file);
      const record = JSON.parse(readFileSync(fullPath, 'utf8'));
      if (record?.attemptId === attemptId2) {
        record.status = 'failed';
        record.formClosePending = true;
        writeFileSync(fullPath, JSON.stringify(record));
      }
    }

    await expect(res2.afterAck()).rejects.toThrow();

    const disk2 = readDraftFromDisk(APP_ID, draft1.id);
    expect(disk2.submitError).toBe('建群失败，请检查表单内容后重试或联系管理员');
    expect(disk2.submitError).not.toContain('INTERNAL_SECRET_HOST');
    expect(disk2.submitError!.length).toBeLessThanOrEqual(200);
    const patchedCards = mocks.update.mock.calls.map(call => String(call[2] ?? ''));
    expect(patchedCards.some(card => card.includes('INTERNAL_SECRET_HOST'))).toBe(false);
    expect(groups.getRequest(BASE_SOURCE)?.formClosePending).toBe(false);
  });

  it('short-circuits idempotently in unknown status cleanup when already closed with formClosePending=false', async () => {
    mocks.bot.config.oncallGroup = {
      enabled: true,
      chatIds: ['oc_source'],
      flowMode: 'classify',
      formDisplay: 'thread_card',
      customFormMode: 'botmux',
      forwardMode: 'none',
    };

    const existing = openStoredDraft({
      typeId: BASE_CATEGORY.id,
      botmuxFields: [{ key: 'summary', label: '问题描述', type: 'input', required: true }],
      formVersion: 0,
    });

    let rejectCreation!: (err: unknown) => void;
    mocks.createOncallGroupOverride = () => new Promise((_resolve, reject) => {
      rejectCreation = reject;
    });

    const submitResult = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_botmux_submit', existing, { formValue: { oncall_field_0: 'unknown test' } }),
      APP_ID,
    );
    const attemptId = readDraftFromDisk(APP_ID, existing.id).submittingAttemptId!;
    rejectCreation(new OncallGroupApiError(true, 504, 'timeout'));
    await new Promise(resolve => setTimeout(resolve, 10));

    // Simulate recovery already closed the draft and cleared formClosePending.
    const closedDraft = readDraftFromDisk(APP_ID, existing.id);
    closedDraft.closed = true;
    delete closedDraft.submittingAttemptId;
    writeDraftToDisk(closedDraft);
    new OncallGroupStore(dir).finish(BASE_SOURCE, { status: 'unknown', formClosePending: false }, attemptId);
    mocks.update.mockClear();

    await expect(submitResult.afterAck()).rejects.toThrow();

    // Form card must not be patched again because unknown cleanup is already settled.
    const formCardUpdates = mocks.update.mock.calls.filter(call => call[1] === existing.messageId);
    expect(formCardUpdates).toHaveLength(0);
  });
});

describe('context binding fail-closed, prototype-key resilience, and publishStartedAtMs bounds', () => {
  it('rejects callbacks missing open_chat_id, missing open_message_id, or targeting unpublished drafts (messageId=undefined)', async () => {
    const published = openStoredDraft({ messageId: 'om_form_card' });

    const missingContext = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_cancel', published, { omitContext: true }),
      APP_ID,
    );
    expect(missingContext.toast.type).toBe('error');
    expect(missingContext.toast.content).toBe('表单来源不匹配');

    const missingChat = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_cancel', published, { chatId: undefined }),
      APP_ID,
    );
    expect(missingChat.toast.type).toBe('error');
    expect(missingChat.toast.content).toBe('表单来源不匹配');

    const missingMsg = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_cancel', published, { messageId: undefined }),
      APP_ID,
    );
    expect(missingMsg.toast.type).toBe('error');
    expect(missingMsg.toast.content).toBe('请使用最新的分类卡片');

    // Published draft must stay open.
    expect(readDraftFromDisk(APP_ID, published.id).closed).toBeFalsy();

    // Unpublished draft (messageId === undefined) must reject even if context.open_message_id is also undefined.
    const unpublishedSource = { ...BASE_SOURCE, questionId: 'om_question_unpub', messageId: 'om_reply_unpub' };
    const unpublished = openStoredDraft({ source: unpublishedSource, messageId: undefined });
    const onUnpublished = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_cancel', unpublished, { chatId: unpublishedSource.chatId, messageId: undefined }),
      APP_ID,
    );
    expect(onUnpublished.toast.type).toBe('error');
    expect(onUnpublished.toast.content).toBe('请使用最新的分类卡片');
    expect(readDraftFromDisk(APP_ID, unpublished.id).closed).toBeFalsy();

    // Private intake unpublished draft must also fail closed with private mismatch error.
    const privateSource = createPrivateSource('ou_owner');
    const unpublishedPrivate = openStoredDraft({ source: privateSource, messageId: undefined });
    const onPrivateUnpublished = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_cancel', unpublishedPrivate, { chatId: privateSource.chatId, messageId: undefined }),
      APP_ID,
    );
    expect(onPrivateUnpublished.toast.type).toBe('error');
    expect(onPrivateUnpublished.toast.content).toBe('私聊表单来源不匹配');
    expect(readDraftFromDisk(APP_ID, unpublishedPrivate.id).closed).toBeFalsy();
  });

  it('accepts flat top-level chat/message fields from card.action.trigger envelopes', async () => {
    const published = openStoredDraft({ messageId: 'om_form_card' });
    const result = await handleOncallFormAction({
      operator: { open_id: 'ou_owner' },
      open_chat_id: BASE_SOURCE.chatId,
      open_message_id: published.messageId,
      action: {
        value: {
          action: 'oncall_group_form_cancel',
          draftId: published.id,
          version: published.version,
        },
      },
    } as any, APP_ID);
    expect(result.toast.type).toBe('info');
    expect(readDraftFromDisk(APP_ID, published.id).closed).toBe(true);
  });

  it('accepts the third-tier message_id field when context is absent', async () => {
    const published = openStoredDraft({ messageId: 'om_form_card' });
    const result = await handleOncallFormAction({
      operator: { open_id: 'ou_owner' },
      open_chat_id: BASE_SOURCE.chatId,
      message_id: published.messageId,
      action: {
        value: {
          action: 'oncall_group_form_cancel',
          draftId: published.id,
          version: published.version,
        },
      },
    } as any, APP_ID);
    expect(result.toast.type).toBe('info');
    expect(readDraftFromDisk(APP_ID, published.id).closed).toBe(true);
  });

  it('handles prototype-chain region keys and corrupted choices.regions without throwing TypeError', async () => {
    const existing = openStoredDraft({
      region: 'constructor',
      typeId: BASE_CATEGORY.id,
    });

    // Region callback with prototype key must fail cleanly.
    const regionRes = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_region', existing, { option: 'toString' }),
      APP_ID,
    );
    expect(regionRes.toast.type).toBe('error');
    expect(regionRes.toast.content).toBe('问题区域已失效，请重新加载');

    // Category callback on a dirty draft whose region is 'constructor' must not throw TypeError.
    const catRes = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_category', existing, { option: '34' }),
      APP_ID,
    );
    expect(catRes.toast.type).toBe('error');
    expect(catRes.toast.content).toBe('此分类不是人工提单渠道，请使用原生侧栏');

    // Priority callback invokes prepareOncallFormSelection on dirty region='constructor'; must not throw TypeError.
    const prioRes = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', existing, { option: 'P1' }),
      APP_ID,
    );
    expect(prioRes.toast.type).toBe('info');
    await expect(prioRes.afterAck!()).resolves.toBeUndefined();
    expect(mocks.update).toHaveBeenCalledWith(APP_ID, existing.messageId, expect.any(String), expect.any(Object));

    // Corrupted choices.regions (non-array value) must fail cleanly without TypeError.
    const corrupted = readDraftFromDisk(APP_ID, existing.id) as any;
    corrupted.choices = { regions: { cn: 'not-an-array' } };
    corrupted.region = 'cn';
    writeDraftToDisk(corrupted);

    const corruptedCat = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_category', corrupted, { option: '34' }),
      APP_ID,
    );
    expect(corruptedCat.toast.type).toBe('error');
    expect(corruptedCat.toast.content).toBe('此分类不是人工提单渠道，请使用原生侧栏');

    const corruptedPriority = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', readDraftFromDisk(APP_ID, existing.id), { option: 'P0' }),
      APP_ID,
    );
    expect(corruptedPriority.toast.type).toBe('info');
    await expect(corruptedPriority.afterAck!()).resolves.toBeUndefined();

    const invalidElements = readDraftFromDisk(APP_ID, existing.id) as any;
    invalidElements.choices = {
      regions: { cn: [null, { id: 34, name: 'valid-category' }, { id: '35', name: 'string-id' }] },
    };
    invalidElements.region = 'cn';
    writeDraftToDisk(invalidElements);
    const invalidPriority = await handleOncallFormAction(
      makeActionEvent('oncall_group_form_priority', readDraftFromDisk(APP_ID, existing.id), { option: 'P1' }),
      APP_ID,
    );
    expect(invalidPriority.toast.type).toBe('info');
    await expect(invalidPriority.afterAck!()).resolves.toBeUndefined();
    const invalidCard = String(mocks.update.mock.calls.filter(call => call[1] === existing.messageId).at(-1)![2]);
    expect(invalidCard).toContain('valid-category');
    expect(invalidCard).not.toContain('string-id');
  });

  it.each([
    ['NaN (serialized null or non-number)', Number.NaN],
    ['non-number string', 'bad-timestamp'],
    ['zero', 0],
    ['negative', -1000],
    ['expired (>55m ago)', Date.now() - 60 * 60_000],
    ['future skew (>5m ahead)', Date.now() + 10 * 60_000],
  ])('fails closed when unpublished draft has invalid publishStartedAtMs (%s)', async (_label, badTimestamp) => {
    const unpublished = openStoredDraft({
      messageId: undefined,
      typeId: undefined,
    });
    const raw = readDraftFromDisk(APP_ID, unpublished.id) as any;
    // Note: JSON.stringify turns NaN into null, which is still non-undefined & non-number; also test exact value via JSON.
    raw.publishStartedAtMs = badTimestamp;
    writeDraftToDisk(raw);

    await expect(openOncallForm(BASE_SOURCE, { open_id: 'ou_owner' })).rejects.toThrow(
      '分类卡片发布结果待确认，请刷新消息或联系管理员，避免重复发送',
    );
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('permits retrying an unpublished draft inside the valid publishStartedAtMs window', async () => {
    const unpublished = openStoredDraft({
      messageId: undefined,
      typeId: undefined,
      publishStartedAtMs: Date.now() - 60_000,
    });
    expect(unpublished.messageId).toBeUndefined();

    const result = await openOncallForm(BASE_SOURCE, { open_id: 'ou_owner' });
    expect(result.toast.type).toBe('info');
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(readDraftFromDisk(APP_ID, unpublished.id).messageId).toBe('om_form_card');
  });
});
