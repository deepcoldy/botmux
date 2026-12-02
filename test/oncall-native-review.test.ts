/**
 * Native Oncall review & lifecycle tests:
 *  - prepared native confirmation review (rollback, late ACK, SDK retry recheck)
 *  - native entry publication lifecycle & answer-card fallback
 *  - native submission snapshot history & reconciliation
 *
 * Uses real temp directories via SESSION_DATA_DIR — no config mocks.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadLarkClientFunction } from './helpers/lark-function-harness.js';

const mocks = {
  bot: { config: { brand: 'feishu', oncallGroup: {} as any } },
  update: vi.fn(),
  ephemeral: vi.fn(),
  remove: vi.fn(),
  reply: vi.fn(),
  withdraw: vi.fn(),
  mode: vi.fn(),
  sender: vi.fn(),
  detail: vi.fn(),
  thread: vi.fn(),
  merge: vi.fn(),
  membership: vi.fn(),
  invite: vi.fn(),
};

vi.mock('../src/bot-registry.js', () => ({ getBot: () => mocks.bot }));
vi.mock('../src/im/lark/md-card.js', () => ({ omitReplyCardImages: (card: string) => card }));
vi.mock('../src/im/lark/identity-cache.js', () => ({ resolveSender: (...a: any[]) => mocks.sender(...a) }));
vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: (...a: any[]) => mocks.update(...a),
  sendEphemeralCard: (...a: any[]) => mocks.ephemeral(...a),
  deleteEphemeralCard: (...a: any[]) => mocks.remove(...a),
  replyMessage: (...a: any[]) => mocks.reply(...a),
  deleteMessage: (...a: any[]) => mocks.withdraw(...a),
  getChatModeStrict: (...a: any[]) => mocks.mode(...a),
  resolveSender: (...a: any[]) => mocks.sender(...a),
  getMessageDetail: (...a: any[]) => mocks.detail(...a),
  getChatInviteLink: (...a: any[]) => mocks.invite(...a),
  listThreadMessagesWithContext: (...a: any[]) => mocks.thread(...a),
  mergeForwardMessages: (...a: any[]) => mocks.merge(...a),
  forwardMessage: vi.fn(),
  isBotInChat: (...a: any[]) => mocks.membership(...a),
}));

import {
  attachOncallGroupButton,
  handleOncallFormAction,
  handleOncallGroupAction,
  reconcileNativeOncallSubmissions,
  refreshOncallSessionCard,
} from '../src/im/lark/oncall-group.js';
import { OncallFormStore, type OncallNativeSubmissionAttempt } from '../src/services/oncall-form-store.js';
import { OncallGroupStore, type OncallGroupSource } from '../src/services/oncall-group-store.js';
import { loadOncallGroupTarget } from '../src/services/oncall-group-client.js';
import { executeWithLarkGate, __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';

const response = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));

function nativeWriter(sdk: ReturnType<typeof vi.fn>, name: 'updateMessage' | 'sendEphemeralCard' | 'replyMessage') {
  const scope: Record<string, unknown> = {
    assertLarkTransport() {},
    prepareLocalAddressContent: (text: string) => text,
    linkFieldContext: () => ({}),
    dedupeUuid: (uuid: string) => uuid,
    executeWithLarkGate,
    createTopicMessageLookupCache: () => ({ lookup: async () => undefined }),
    lookupWriteTopic() {},
    assertMessageWriteAllowed: async () => {},
    getBotClient: () => ({ request: sdk, im: { v1: { message: { patch: sdk, reply: sdk } } } }),
    stampBotmuxCallbackMarkers: (text: string) => text,
    getLarkErrorCode: () => undefined,
    LARK_CODE_MESSAGE_WITHDRAWN: 230001,
    LARK_CODE_MESSAGE_UPDATE_EXPIRED: 230004,
    logger: { info() {} },
    recordPublishedGroupContext: async () => {},
    emitOutboundHookIfAllowed: async () => {},
  };
  return loadLarkClientFunction(name, scope);
}

describe('prepared native confirmation & entry publication lifecycle', () => {
  let dir: string;
  const source: OncallGroupSource = {
    appId: 'app', sessionId: 'session', chatId: 'oc_source', rootId: 'om_root',
    messageId: 'om_reply', questionId: 'om_question', answer: 'answer',
  };
  const category = { id: 34, name: 'category', tenant_id: 12, type_action: 'create_chat', workflow_id: 10 };

  beforeEach(() => {
    vi.resetAllMocks();
    __testOnly_resetLarkGate();
    dir = mkdtempSync(join(tmpdir(), 'native-entry-review-'));
    vi.stubEnv('SESSION_DATA_DIR', dir);
    mocks.bot.config.oncallGroup = { enabled: true, chatIds: ['oc_source'], flowMode: 'classify', formDisplay: 'thread_card' };
    mocks.update.mockResolvedValue(undefined);
    mocks.ephemeral.mockResolvedValue('om_replacement');
    mocks.remove.mockResolvedValue(true);
    mocks.reply.mockResolvedValue('om_unexpected');
    mocks.mode.mockResolvedValue('topic');
    mocks.sender.mockResolvedValue({ email: 'owner@example.test' });
    mocks.detail.mockResolvedValue({ body: { content: 'question' } });
    writeFileSync(join(dir, 'oncall-group-targets.json'), JSON.stringify({
      app: { endpoint: 'https://oncall.example.test/api/inf/v1/chat/', tenantId: 12, typeId: 999, region: 'legacy', emailDomain: 'example.test' },
    }));
    const groups = new OncallGroupStore(dir);
    groups.registerTurn('app', 'session', source.questionId);
    groups.recordSource({ ...source, cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }) });
    vi.stubEnv('ONCALL_SERVICE_SECRET', 'secret');
    vi.stubGlobal('fetch', vi.fn(async (url: string) => response(url.includes('/workflow/')
      ? { tenant_id: 12, type_id: 34, config: '[{"base":{"key":"field","type":"input"}}]' }
      : url.includes('/tools/') ? { lark_dialog_url: `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent('https://oncall.example.test/chat?tenant=12')}` }
        : { region: { cn: [category] } })));
  });

  afterEach(() => {
    __testOnly_resetLarkGate();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  function draft(visibility: 'thread' | 'private' = 'thread') {
    mocks.bot.config.oncallGroup.formDisplay = visibility === 'thread' ? 'thread_card' : 'private_card';
    return new OncallFormStore(dir).open({
      appId: 'app', ownerOpenId: 'ou_owner', source, visibility,
      choices: { regions: { cn: [category] } }, region: 'cn', typeId: 34, priority: 'P2', description: 'synthetic question',
      targetFingerprint: JSON.stringify(loadOncallGroupTarget(dir, 'app')), messageId: 'om_form',
    });
  }

  const event = (action: string, d: any, option?: string) => ({
    operator: { open_id: 'ou_owner' },
    context: { open_chat_id: source.chatId, open_message_id: d.messageId },
    action: { value: { action, draftId: d.id, version: d.version }, ...(option ? { option } : {}) },
  }) as any;
  const current = (d: any) => new OncallFormStore(dir).use('app', d.id, 'ou_owner', async value => ({ ...value }), { allowClosed: true });
  const rawCards = () => mocks.update.mock.calls.map(([, , raw]) => String(raw));
  const click = () => ({
    operator: { open_id: 'ou_owner' },
    context: { open_chat_id: source.chatId, open_message_id: source.messageId },
    action: { value: { action: 'oncall_group_create' } },
  }) as any;
  const confirm = (raw: string) => JSON.parse(raw).body.elements.at(-1).columns[0].elements[0];
  const innerPage = (url: string) => new URL(new URL(url).searchParams.get('url')!);
  const page = (raw: string) => innerPage(confirm(raw).behaviors[0].default_url);
  function changeTenant() {
    const path = join(dir, 'oncall-group-targets.json');
    const targets = JSON.parse(readFileSync(path, 'utf8'));
    targets.app.tenantId = 99;
    writeFileSync(path, JSON.stringify(targets));
  }
  function nativeResponses(hook?: (url: string) => void) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      hook?.(url);
      return response(url.includes('/workflow/')
        ? { tenant_id: 12, type_id: 34, config: '[{"base":{"key":"field","type":"input"}}]' }
        : url.includes('/tools/') ? { lark_dialog_url: `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent('https://oncall.example.test/chat?tenant=12')}` }
          : { region: { cn: [category] } });
    }));
  }
  function limitedSDK() {
    let notifyCalled!: () => void;
    const called = new Promise<void>(resolve => { notifyCalled = resolve; });
    const fn = vi.fn(() => {
      notifyCalled();
      if (fn.mock.calls.length === 1) {
        return Promise.reject(Object.assign(new Error('limited'), {
          response: { status: 429, data: { code: 99991400 }, headers: { 'retry-after': '1' } },
        }));
      }
      return Promise.resolve({ code: 0, data: { message_id: 'om_form' } });
    });
    return Object.assign(fn, { called });
  }
  async function reachedSDK(sdk: ReturnType<typeof vi.fn> & { called?: Promise<void> }) {
    if (sdk.called) {
      await sdk.called;
      await Promise.resolve();
      expect(sdk).toHaveBeenCalledTimes(1);
      return;
    }
    for (let i = 0; i < 200 && !sdk.mock.calls.length; i++) await new Promise<void>(resolve => setImmediate(resolve));
    expect(sdk).toHaveBeenCalledTimes(1);
  }

  describe('prepared native confirmation review', () => {
    it('rolls back the selection and prepared URL when workflow preparation fails', async () => {
      const d = draft();
      await new OncallFormStore(dir).use('app', d.id, 'ou_owner', async latest => { latest.nativeFormLink = 'https://old.example.test/prepared'; });
      const old = await current(d);
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('workflow unavailable')));
      expect((await handleOncallFormAction(event('oncall_group_form_priority', old, 'P1'), 'app')).toast.type).toBe('error');
      expect(await current(d)).toEqual(old);
      expect(mocks.update).not.toHaveBeenCalled();
    });

    it('preserves an existing prepared URL when reopening fails to refresh the workflow', async () => {
      const d = draft();
      await new OncallFormStore(dir).use('app', d.id, 'ou_owner', async latest => { latest.nativeFormLink = 'https://old.example.test/prepared'; });
      const old = await current(d);
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (url.includes('/workflow/')) throw new Error('workflow unavailable');
        return response({ region: { cn: [category] } });
      }));
      expect((await handleOncallGroupAction(click(), 'app')).toast.type).toBe('error');
      expect(await current(d)).toEqual(old);
      expect(mocks.update).not.toHaveBeenCalled();
    });

    it('restores the old selection when policy changes during native URL preparation', async () => {
      const d = draft();
      const old = await current(d);
      nativeResponses(url => { if (url.includes('/tools/')) mocks.bot.config.oncallGroup.enabled = false; });
      expect((await handleOncallFormAction(event('oncall_group_form_priority', d, 'P1'), 'app')).toast.type).toBe('error');
      expect(await current(d)).toEqual(old);
      expect(mocks.update).not.toHaveBeenCalled();
    });

    it('does not persist a new prepared URL when the target changes during reopening', async () => {
      const d = draft();
      const old = await current(d);
      nativeResponses(url => { if (url.includes('/tools/')) changeTenant(); });
      expect((await handleOncallGroupAction(click(), 'app')).toast.type).toBe('error');
      expect(await current(d)).toEqual(old);
      expect(mocks.update).not.toHaveBeenCalled();
    });

    it('a late selection ACK renders the latest level and prepared URL together', async () => {
      const d = draft();
      const first = await handleOncallFormAction(event('oncall_group_form_priority', d, 'P1'), 'app');
      const second = await handleOncallFormAction(event('oncall_group_form_priority', await current(d), 'P0'), 'app');
      await second.afterAck();
      await first.afterAck();
      for (const [, id, raw] of mocks.update.mock.calls) {
        expect(id).toBe('om_form');
        expect(innerPage(confirm(raw).behaviors[0].default_url).searchParams.get('level')).toBe('P0');
        expect(confirm(raw).behaviors[0].value).toBeUndefined();
      }
      expect((await current(d)).priority).toBe('P0');
      expect(mocks.reply).not.toHaveBeenCalled();
    });

    it.each(['thread', 'private'] as const)('initial %s publication stops after the destination changes during SDK retry', async visibility => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '1');
      mocks.bot.config.oncallGroup.formDisplay = visibility === 'thread' ? 'thread_card' : 'private_card';
      mocks.mode.mockResolvedValue(visibility === 'thread' ? 'topic' : 'group');
      const sdk = limitedSDK();
      if (visibility === 'thread') mocks.reply.mockImplementation(nativeWriter(sdk, 'replyMessage'));
      else mocks.ephemeral.mockImplementation(nativeWriter(sdk, 'sendEphemeralCard'));
      const running = handleOncallGroupAction(click(), 'app');
      await reachedSDK(sdk);
      changeTenant();
      await vi.advanceTimersByTimeAsync(1500);
      expect((await running).toast.type).toBe('error');
      expect(sdk).toHaveBeenCalledTimes(1);
    });

    it('a private selection replacement stops when the feature is disabled during SDK retry', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '1');
      const d = draft('private');
      const sdk = limitedSDK();
      mocks.ephemeral.mockImplementation(nativeWriter(sdk, 'sendEphemeralCard'));
      const running = handleOncallFormAction(event('oncall_group_form_priority', d, 'P1'), 'app');
      await reachedSDK(sdk);
      mocks.bot.config.oncallGroup.enabled = false;
      await vi.advanceTimersByTimeAsync(1500);
      expect((await running).toast.type).toBe('error');
      expect(sdk).toHaveBeenCalledTimes(1);
      expect(await current(d)).toMatchObject({ priority: 'P2', version: d.version });
    });

    it('retains the issued sidebar if a private replacement reaches Lark but its response is lost', async () => {
      const d = draft('private');
      const forms = new OncallFormStore(dir);
      const policy = () => mocks.bot.config.oncallGroup;
      let issued: { token: string; href: string } | undefined;
      mocks.ephemeral.mockImplementationOnce(async () => {
        issued = forms.pendingNativeSubmissions('app')[0]?.nativeSubmission?.attempts[0]?.sidebarLink;
        expect(forms.readNativeSidebarLink('app', d.id, issued!.token, policy)).toBe(issued!.href);
        throw new Error('response lost');
      });
      expect((await handleOncallFormAction(event('oncall_group_form_priority', d, 'P1'), 'app')).toast.type).toBe('error');
      expect(await current(d)).toMatchObject({ priority: 'P2', version: d.version, messageId: d.messageId });
      expect(forms.readNativeSidebarLink('app', d.id, issued!.token, policy)).toBe(issued!.href);
      expect(innerPage(issued!.href).searchParams.get('level')).toBe('P1');
    });

    it('a public selection ACK stops when another process claims the request during SDK retry', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '1');
      const d = draft();
      const ready = await handleOncallFormAction(event('oncall_group_form_priority', d, 'P1'), 'app');
      const sdk = limitedSDK();
      mocks.update.mockImplementation(nativeWriter(sdk, 'updateMessage'));
      const settled = ready.afterAck().then(() => undefined, (error: Error) => error);
      await reachedSDK(sdk);
      new OncallGroupStore(dir).claim(source, 'ou_owner');
      await vi.advanceTimersByTimeAsync(1500);
      expect(await settled).toBeInstanceOf(Error);
      expect(sdk).toHaveBeenCalledTimes(1);
    });
  });

  describe('native entry publication lifecycle', () => {
    it('a late selection ACK reads the frozen native entry on the same classification message', async () => {
      const d = draft();
      const selected = await handleOncallFormAction(event('oncall_group_form_priority', d, 'P1'), 'app');
      const ready = await handleOncallFormAction(event('oncall_group_form_submit', await current(d)), 'app');
      await ready.afterAck();
      await selected.afterAck();
      expect(mocks.update.mock.calls.map(([, id]) => id)).toEqual(['om_form', 'om_form']);
      for (const raw of rawCards()) {
        expect(page(raw).searchParams.get('level')).toBe('P1');
        expect(page(raw).searchParams.get('query')).toBe(d.description);
        expect(JSON.parse(raw).body.elements.some((e: any) => e.tag === 'select_static')).toBe(false);
      }
      expect(mocks.reply).not.toHaveBeenCalled();
      expect((await current(d)).nativeEntry).toBeDefined();
      expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
    });

    it('a latest-version selection cannot change the category snapshot already handed to the platform', async () => {
      const d = draft();
      await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
      const ready = await current(d);
      const changed = await handleOncallFormAction(event('oncall_group_form_priority', ready, 'P1'), 'app');
      await changed.afterAck();
      const saved = await current(d);
      expect(saved.priority).toBe('P2');
      expect(saved.version).toBe(ready.version);
      expect(page(rawCards()[0]).searchParams.get('level')).toBe(saved.priority);
    });

    it('cancellation between native readiness and old ACK leaves every late view without the entry', async () => {
      const d = draft();
      const ready = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
      const cancelled = await handleOncallFormAction(event('oncall_group_form_cancel', await current(d)), 'app');
      await ready.afterAck();
      await cancelled.afterAck();
      expect((await current(d)).closed).toBe(true);
      expect(mocks.update).toHaveBeenCalledTimes(2);
      for (const raw of rawCards()) expect(raw).not.toContain('open_url');
      expect(mocks.reply).not.toHaveBeenCalled();
    });

    it('a failed public PATCH recovers on reopening without allocating another classification card', async () => {
      const d = draft();
      const ready = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
      mocks.update.mockRejectedValueOnce(new Error('ack lost'));
      await expect(ready.afterAck()).rejects.toThrow('ack lost');
      expect((await current(d)).nativeEntry).toBeDefined();
      const reopened = await handleOncallGroupAction(click(), 'app');
      expect(reopened.toast.type).toBe('info');
      expect(mocks.update).toHaveBeenCalledTimes(2);
      expect(mocks.update.mock.calls.every(([, id]) => id === d.messageId)).toBe(true);
      expect(mocks.reply).not.toHaveBeenCalled();
    });

    it('a failed private replacement retains the selected entry and retries from the same source', async () => {
      mocks.mode.mockResolvedValue('group');
      const d = draft('private');
      const ready = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
      mocks.ephemeral.mockRejectedValueOnce(new Error('delivery failed'));
      await expect(ready.afterAck()).rejects.toThrow('delivery failed');
      expect((await current(d)).messageId).toBe('om_form');
      await handleOncallGroupAction(click(), 'app');
      expect((await current(d)).messageId).toBe('om_replacement');
      expect(mocks.remove).toHaveBeenCalledWith('app', 'om_form');
      expect(mocks.reply).not.toHaveBeenCalled();
    });

    it.each(['thread', 'private'].flatMap(visibility => ['disabled', 'target', 'claim'].map(intervention => [visibility, intervention] as const)))(
      'the %s writer rechecks authority on rate-limit retry after %s changes',
      async (visibility, intervention) => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
        vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '1');
        const d = draft(visibility as 'thread' | 'private');
        const ready = await handleOncallFormAction(event('oncall_group_form_submit', d), 'app');
        const sdk = limitedSDK();
        if (visibility === 'thread') mocks.update.mockImplementation(nativeWriter(sdk, 'updateMessage'));
        else mocks.ephemeral.mockImplementation(nativeWriter(sdk, 'sendEphemeralCard'));
        const settled = ready.afterAck().then(() => undefined, (error: Error) => error);
        await reachedSDK(sdk);
        if (intervention === 'disabled') mocks.bot.config.oncallGroup.enabled = false;
        if (intervention === 'target') changeTenant();
        if (intervention === 'claim') new OncallGroupStore(dir).claim(source, 'ou_owner');
        await vi.advanceTimersByTimeAsync(1500);
        expect(await settled).toBeInstanceOf(Error);
        expect(sdk).toHaveBeenCalledTimes(1);
        expect((await current(d)).messageId).toBe('om_form');
        expect(mocks.remove).not.toHaveBeenCalled();
      },
    );
  });

  describe('native answer-card fallback', () => {
    function nativeSource(withExistingButton = false) {
      mocks.bot.config.oncallGroup.formDisplay = 'native';
      const base = JSON.stringify({ schema: '2.0', body: { elements: [] } });
      const cardJson = withExistingButton
        ? attachOncallGroupButton(base, mocks.bot.config.oncallGroup, source.chatId, 'group', {
          appId: source.appId, sessionId: source.sessionId, questionId: source.questionId, messageId: source.messageId, phase: 'final',
        })
        : base;
      new OncallGroupStore(dir).recordSource({ ...source, cardJson });
    }
    const open = () => handleOncallGroupAction(click(), 'app');
    const button = (raw: string) => JSON.parse(raw).body.elements.at(-1).columns.at(-1).elements[0];

    it('replaces the callback already recorded on the delivered answer card with the native URL', async () => {
      nativeSource(true);
      const ready = await open();
      await ready.afterAck();
      expect(new OncallGroupStore(dir).findSource('app', source.messageId)?.nativeLink).toBeDefined();
      expect(button(rawCards()[0]).behaviors[0].type).toBe('open_url');
      expect(mocks.reply).not.toHaveBeenCalled();
    });

    it('a late fallback ACK cannot overwrite an already-created group invitation', async () => {
      nativeSource(true);
      const ready = await open();
      const groups = new OncallGroupStore(dir);
      groups.claim(source, 'ou_owner');
      groups.finish(source, {
        status: 'succeeded', openChatId: 'oc_created',
        inviteLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=existing',
      }, groups.getRequest(source)!.attemptId);
      await expect(ready.afterAck()).rejects.toThrow();
      expect(mocks.update).not.toHaveBeenCalled();
      expect(groups.getRequest(source)).toMatchObject({ status: 'succeeded', inviteLink: 'https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=existing' });
      expect(mocks.reply).not.toHaveBeenCalled();
    });

    it('recovers a persisted native URL after a failed PATCH from a new store instance', async () => {
      nativeSource();
      const ready = await open();
      mocks.update.mockRejectedValueOnce(new Error('lost patch'));
      await expect(ready.afterAck()).rejects.toThrow();
      expect(new OncallGroupStore(dir).findSource('app', source.messageId)?.nativeLink).toBeDefined();
      const next = await open();
      await next.afterAck();
      expect(button(rawCards().at(-1)!).behaviors[0].type).toBe('open_url');
      expect(mocks.reply).not.toHaveBeenCalled();
    });

    it('does not revive a persisted old-destination URL after a failed PATCH and destination change', async () => {
      nativeSource();
      const ready = await open();
      mocks.update.mockRejectedValueOnce(new Error('lost patch'));
      await expect(ready.afterAck()).rejects.toThrow();
      changeTenant();
      mocks.update.mockClear();
      await refreshOncallSessionCard(new OncallGroupStore(dir).findSource('app', source.messageId)!, { prepareInvite: false });
      expect(button(rawCards()[0]).behaviors[0].type).toBe('callback');
    });

    it('rejects a changed destination before ACK persistence and leaves the prior source intact', async () => {
      nativeSource();
      const ready = await open();
      changeTenant();
      await expect(ready.afterAck()).rejects.toThrow();
      expect(new OncallGroupStore(dir).findSource('app', source.messageId)?.nativeLink).toBeUndefined();
      expect(mocks.update).not.toHaveBeenCalled();
    });

    it.each(['disabled', 'target', 'claim'])('stops a stale native URL PATCH on retry after %s intervenes', async intervention => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '1');
      nativeSource();
      const ready = await open();
      const sdk = limitedSDK();
      mocks.update.mockImplementation(nativeWriter(sdk, 'updateMessage'));
      const settled = ready.afterAck().then(() => undefined, (error: Error) => error);
      await reachedSDK(sdk);
      if (intervention === 'disabled') mocks.bot.config.oncallGroup.enabled = false;
      if (intervention === 'claim') new OncallGroupStore(dir).claim(source, 'ou_owner');
      if (intervention === 'target') changeTenant();
      await vi.advanceTimersByTimeAsync(1500);
      expect(await settled).toBeInstanceOf(Error);
      expect(sdk).toHaveBeenCalledTimes(1);
    });
  });
});

describe('native submission snapshot history', () => {
  const target = { endpoint: 'https://oncall.example.test/api/inf/v1/chat/', tenantId: 12, emailDomain: 'example.test' };
  const categoryA = { id: 34, tenant_id: 12, name: 'custom A', type_action: 'create_chat', workflow_id: 10 };
  const categoryB = { id: 56, tenant_id: 12, name: 'custom B', type_action: 'create_chat', workflow_id: 11 };
  const categoryEmpty = { id: 78, tenant_id: 12, name: 'empty', type_action: 'create_chat', workflow_id: 12 };
  const choices = { regions: { cn: [categoryA], other: [categoryB], empty: [categoryEmpty] } };
  const source: OncallGroupSource = {
    appId: 'app', sessionId: 'session', chatId: 'oc_source', rootId: 'om_q1',
    questionId: 'om_q1', messageId: 'om_a1', answer: 'answer',
    cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }),
  };

  let dir: string;
  let now: number;
  let rows: any[];
  let fetcher: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    now = Date.parse('2026-01-01T00:00:00Z');
    vi.setSystemTime(now);
    dir = mkdtempSync(join(tmpdir(), 'oncall-native-history-'));
    vi.stubEnv('SESSION_DATA_DIR', dir);
    mocks.bot.config.oncallGroup = { enabled: true, chatIds: [source.chatId], flowMode: 'classify', formDisplay: 'private_card', forwardMode: 'none' };
    writeFileSync(join(dir, 'oncall-group-targets.json'), JSON.stringify({ app: target }));
    vi.stubEnv('ONCALL_SERVICE_SECRET', 'service-secret');
    mocks.reply.mockResolvedValue('om_form');
    mocks.ephemeral.mockResolvedValue('om_form');
    mocks.update.mockResolvedValue(undefined);
    mocks.withdraw.mockResolvedValue(true);
    mocks.remove.mockResolvedValue(true);
    mocks.mode.mockResolvedValue('group');
    mocks.sender.mockResolvedValue({ email: 'actor@example.test' });
    mocks.detail.mockResolvedValue({ body: { content: 'question' } });
    mocks.invite.mockResolvedValue('https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=fixture');
    mocks.membership.mockResolvedValue(true);
    mocks.merge.mockResolvedValue({ messageId: 'om_receipt', invalidMessageIds: [] });
    mocks.thread.mockResolvedValue({
      verifiedThread: true,
      messages: [
        { message_id: 'om_q1', create_time: String(now - 1000) },
        { message_id: 'om_a1', create_time: String(now) },
      ],
    });
    const groups = new OncallGroupStore(dir);
    groups.registerTurn('app', 'session', source.questionId);
    groups.recordSource(source);
    rows = [];
    fetcher = vi.fn(async (url: string) => {
      if (url.includes('/workflow/')) {
        const workflowId = Number(url.split('/workflow/')[1]!.split('?')[0]);
        return response({
          tenant_id: 12,
          type_id: workflowId === 10 ? 34 : workflowId === 11 ? 56 : 78,
          config: workflowId === 12 ? '[]' : '[{"base":{"key":"field","type":"input"}}]',
        });
      }
      if (url.includes('/tools/')) return response({ lark_dialog_url: `https://applink.feishu.cn/client/web_url/open?url=${encodeURIComponent('https://oncall.example.test/chat?tenant=12')}` });
      if (url.includes('/oncall_flow/list')) return response(rows);
      if (url.includes('/chat_id_to_open_chat_id')) return response('oc_destination');
      return response({ region: choices.regions });
    });
    vi.stubGlobal('fetch', fetcher);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  const current = (id: string) => new OncallFormStore(dir).use('app', id, 'ou_actor', async value => ({ ...value }), { allowClosed: true });
  function useThread() { mocks.bot.config.oncallGroup.formDisplay = 'thread_card'; mocks.mode.mockResolvedValue('topic'); }
  async function openDraft() {
    await handleOncallGroupAction({
      operator: { open_id: 'ou_actor' },
      context: { open_chat_id: source.chatId, open_message_id: source.messageId },
      action: { value: { action: 'oncall_group_create' } },
    } as any, 'app');
    return new OncallFormStore(dir).pendingNativeSubmissions('app')[0]!;
  }
  async function changeRegion(draft: any, region: string) {
    const changed = await handleOncallFormAction({
      operator: { open_id: 'ou_actor' },
      context: { open_chat_id: source.chatId, open_message_id: draft.messageId },
      action: { value: { action: 'oncall_group_form_region', draftId: draft.id, version: draft.version }, option: region },
    } as any, 'app');
    expect(changed.toast.type).toBe('info');
    await changed.afterAck();
  }
  function submitted(attempt: OncallNativeSubmissionAttempt, id: number, launchedAtMs: number) {
    return {
      id, tenant_id: 12, source_location: attempt.sourceLocation, originator_user: 'actor',
      oncall_question_type_id: attempt.typeId, region: attempt.region, stage: 'launch_oncall',
      chat_id: '123456789', oncall_start_time: new Date(launchedAtMs).toISOString(),
    };
  }
  const request = () => new OncallGroupStore(dir).getRequest(source);
  const listCalls = () => fetcher.mock.calls.filter(([url]) => String(url).includes('/oncall_flow/list')).length;

  it('adopts A after the published card changes to custom B without a second submission', async () => {
    useThread();
    const draft = await openDraft();
    const attemptA = draft.nativeSubmission!.attempts[0]!;
    rows = [submitted(attemptA, 1234, now + 1000)];
    vi.setSystemTime(now + 2000);
    await changeRegion(draft, 'other');
    const changed = await current(draft.id);
    expect(changed.nativeSubmission?.attempts).toHaveLength(2);
    expect(changed.nativeSubmission?.attempts[0]).toEqual(attemptA);
    expect(new URL(changed.nativeSubmission!.attempts[1]!.sourceLocation).searchParams.get('bm_form'))
      .not.toBe(new URL(attemptA.sourceLocation).searchParams.get('bm_form'));
    vi.setSystemTime(now + 5000);
    await reconcileNativeOncallSubmissions('app');
    expect(request()).toMatchObject({ status: 'succeeded', flowId: '1234', openChatId: 'oc_destination' });
    expect((await current(draft.id)).nativeSubmission?.completed).toBe(true);
  });

  it('refuses to guess when both published selections were submitted', async () => {
    useThread();
    const draft = await openDraft();
    const attemptA = draft.nativeSubmission!.attempts[0]!;
    rows = [submitted(attemptA, 1234, now + 1000)];
    vi.setSystemTime(now + 2000);
    await changeRegion(draft, 'other');
    const attemptB = (await current(draft.id)).nativeSubmission!.attempts[1]!;
    rows.push(submitted(attemptB, 5678, now + 3000));
    vi.setSystemTime(now + 5000);
    mocks.update.mockClear();
    await reconcileNativeOncallSubmissions('app');
    expect(request()).toBeUndefined();
    expect(mocks.update).not.toHaveBeenCalled();
    expect((await current(draft.id)).nativeSubmission?.completed).not.toBe(true);
  });

  it('retains A when the next selection has an ordinary empty form', async () => {
    useThread();
    const draft = await openDraft();
    const attemptA = draft.nativeSubmission!.attempts[0]!;
    rows = [submitted(attemptA, 1234, now + 1000)];
    vi.setSystemTime(now + 2000);
    await changeRegion(draft, 'empty');
    const changed = await current(draft.id);
    expect(changed.nativeFormLink).toBeUndefined();
    expect(changed.nativeSubmission?.attempts).toEqual([attemptA]);
    vi.setSystemTime(now + 5000);
    await reconcileNativeOncallSubmissions('app');
    expect(request()).toMatchObject({ status: 'succeeded', flowId: '1234' });
  });

  it('resolves the verified actor before publishing a native link from an upgraded draft', async () => {
    useThread();
    const draft = new OncallFormStore(dir).open({
      appId: 'app', ownerOpenId: 'ou_actor', source, visibility: 'thread',
      choices, region: 'cn', typeId: 34, priority: 'P2', description: 'question',
      targetFingerprint: JSON.stringify(loadOncallGroupTarget(dir, 'app')), messageId: 'om_form',
    });
    const changed = await handleOncallFormAction({
      operator: { open_id: 'ou_actor' },
      context: { open_chat_id: source.chatId, open_message_id: draft.messageId },
      action: { value: { action: 'oncall_group_form_priority', draftId: draft.id, version: draft.version }, option: 'P1' },
    } as any, 'app');
    expect(changed.toast.type).toBe('info');
    await changed.afterAck();
    const saved = await current(draft.id);
    const attempt = saved.nativeSubmission!.attempts[0]!;
    expect(attempt).toMatchObject({ username: 'actor', typeId: 34, region: 'cn' });
    expect(mocks.sender).toHaveBeenCalledWith('app', 'ou_actor', 'user');
    rows = [submitted(attempt, 1234, now + 1000)];
    vi.setSystemTime(now + 5000);
    await reconcileNativeOncallSubmissions('app');
    expect(request()).toMatchObject({ status: 'succeeded', flowId: '1234' });
  });

  it('keeps private cleanup pending after deletion fails and completes it on retry', async () => {
    const draft = await openDraft();
    const attempt = draft.nativeSubmission!.attempts[0]!;
    rows = [submitted(attempt, 1234, now + 1000)];
    vi.setSystemTime(now + 5000);
    mocks.remove.mockResolvedValue(false);
    await reconcileNativeOncallSubmissions('app');
    expect(mocks.remove).toHaveBeenCalledWith('app', 'om_form', { acceptWithdrawn: true });
    expect((await current(draft.id)).nativeSubmission?.completed).not.toBe(true);
    const attemptId = request()!.attemptId;
    const queries = listCalls();
    mocks.remove.mockResolvedValue(true);
    vi.setSystemTime(now + 70_000);
    await reconcileNativeOncallSubmissions('app');
    expect((await current(draft.id)).nativeSubmission?.completed).toBe(true);
    expect(request()?.attemptId).toBe(attemptId);
    expect(listCalls()).toBe(queries);
    expect(mocks.remove).toHaveBeenCalledTimes(2);
  });

  it('migrates the previous single-slot persisted submission without losing its route', async () => {
    useThread();
    const draft = new OncallFormStore(dir).open({
      appId: 'app', ownerOpenId: 'ou_actor', source, visibility: 'thread',
      choices, region: 'cn', typeId: 34, priority: 'P2', description: 'question', oncallUsername: 'actor',
      targetFingerprint: JSON.stringify(loadOncallGroupTarget(dir, 'app')), messageId: 'om_form',
      nativeSubmission: {
        sourceLocation: 'https://oncall.example.test/chat?bm_form=legacy',
        username: 'actor', preparedAtMs: now,
        policyFingerprint: JSON.stringify(mocks.bot.config.oncallGroup), forwardMode: 'none',
      } as any,
    });
    const pending = new OncallFormStore(dir).pendingNativeSubmissions('app');
    expect(pending[0]?.nativeSubmission?.attempts).toHaveLength(1);
    const attempt = pending[0]!.nativeSubmission!.attempts[0]!;
    expect(attempt).toMatchObject({ typeId: 34, region: 'cn', username: 'actor' });
    rows = [submitted(attempt, 1234, now + 1000)];
    vi.setSystemTime(now + 5000);
    await reconcileNativeOncallSubmissions('app');
    expect(request()).toMatchObject({ status: 'succeeded', flowId: '1234' });
    expect((await current(draft.id)).nativeSubmission).toMatchObject({ completed: true });
  });
});
