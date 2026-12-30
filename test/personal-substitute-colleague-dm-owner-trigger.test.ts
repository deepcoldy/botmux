import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
  PERSONAL_SUBSTITUTE_CONFIG_KEYS,
  type PersonalSubstituteGlobalConfig,
} from '../src/core/personal-substitute-config.js';
import {
  composeEffectiveSubstituteMode,
  evaluatePersonalSubstituteGate,
  type EffectivePersonalSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import {
  admitPersonalSubstituteInboundMessage,
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';
import { matchesPersonalPeer } from '../src/core/personal-substitute-reply-plan.js';
import { personalAnswerInstruction, personalSharedAudienceOwnerTrigger } from '../src/core/personal-substitute-prompt.js';
import { reminderEligible } from '../src/core/personal-substitute-reminder.js';
import { PersonalSubstituteReactions } from '../src/core/personal-substitute-reactions.js';
import {
  reconcileNativeThreadReceipt,
  sendSubstituteOwnerFinal,
  type SubstituteOwnerFinalInput,
} from '../src/core/substitute-owner-reply.js';
import { PersonalSubstituteNativeP2pPoller } from '../src/core/personal-substitute-native-p2p-poller.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import { PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import type { ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';

const APP = 'cli_colleague_dm_owner';
const OWNER = { openId: 'ou_owner', unionId: 'on_owner', userId: 'owner-u', name: '自己' };
const COLLEAGUE = 'ou_colleague';
const NOW = 1_760_000_000_000;

const state = vi.hoisted(() => ({
  app: 'cli_colleague_dm_owner',
  dataDir: '',
  model: 'fixture',
  signature: '本条消息由AI回答' as string | undefined,
}));

vi.mock('../src/config.js', () => ({ config: { session: state } }));
vi.mock('../src/bot-registry.js', () => ({
  getStrictOwnerOpenId: () => undefined,
  getAllBots: () => [],
  getBot: () => ({
    config: {
      larkAppId: state.app,
      larkAppSecret: 'fixture-secret',
      brand: 'feishu',
      openApiBaseUrl: 'https://open.feishu.cn',
      cliId: 'codex-app',
      model: state.model,
    },
  }),
}));
vi.mock('../src/global-config.js', () => ({
  readGlobalOpenApiBaseUrls: () => ({}),
  readGlobalConfig: () => ({
    personalSubstitute: {
      enabled: true,
      targetBotAppId: state.app,
      transport: 'platform',
      enableGroup: true,
      enableDm: true,
      chatScope: 'all',
      triggerPrefixes: ['ask'],
      ownerSendSignature: state.signature,
      targets: [{ openId: 'ou_owner', unionId: 'on_owner' }],
    },
  }),
}));
vi.mock('../src/services/substitute-chat-toggle-store.js', () => ({ isSubstituteEnabledForChat: () => true }));
vi.mock('../src/services/personal-substitute-state-store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/personal-substitute-state-store.js')>();
  return {
    ...actual,
    isPersonalSubstituteChatPaused: () => false,
  };
});

const directories: string[] = [];
function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-colleague-dm-'));
  directories.push(dir);
  return dir;
}

function mode(patch: Partial<PersonalSubstituteGlobalConfig> = {}): EffectivePersonalSubstituteMode {
  return composeEffectiveSubstituteMode(APP, undefined, {
    enabled: true,
    targetBotAppId: APP,
    targets: [OWNER],
    transport: 'platform',
    enableDm: true,
    enableGroup: true,
    chatScope: 'all',
    triggerPrefixes: ['ask'],
    ownerSendSignature: DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
    ...patch,
  }) as EffectivePersonalSubstituteMode;
}

let seq = 0;
function colleagueDmOwnerMsg(patch: Partial<ImUserBridgeInboundMessage> = {}): ImUserBridgeInboundMessage {
  const id = `om_cdm_${++seq}`;
  const chatId = patch.chatId ?? 'oc_colleague_dm';
  return {
    eventId: `native-p2p:${id}`,
    providerMessageId: id,
    openMessageId: id,
    chatId,
    providerChatId: chatId,
    openChatId: chatId,
    chatType: 'p2p',
    chatMode: 'direct',
    isExternal: false,
    p2pPeer: { chatId, peerOpenId: COLLEAGUE, isOwnerSelfChat: false, isExternal: false },
    sender: { senderType: 'user', openId: OWNER.openId, unionId: OWNER.unionId, name: OWNER.name, isSelf: true },
    mentions: [],
    text: 'ask 查一下这个接口的发布状态',
    hasAttachments: false,
    createdAtMs: NOW,
    ...patch,
  };
}

describe('B: colleague 1:1 DM owner explicit-prefix trigger (zero new switches)', () => {
  beforeEach(() => {
    state.dataDir = directory();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('adds zero new config keys for colleague DM owner trigger', () => {
    const keys = PERSONAL_SUBSTITUTE_CONFIG_KEYS as readonly string[];
    expect(keys.some(k => /colleague|ownerDm|selfTrigger/i.test(k))).toBe(false);
  });

  it('keeps matchesPersonalPeer strict by default and only allows internal colleague peer with explicit opt-in', () => {
    const internalColleague = { chatId: 'oc_dm', peerOpenId: COLLEAGUE, isOwnerSelfChat: false, isExternal: false };
    const externalColleague = { chatId: 'oc_dm', peerOpenId: COLLEAGUE, isOwnerSelfChat: false, isExternal: true };
    const mislabelledSelf = { chatId: 'oc_dm', peerOpenId: OWNER.openId, isOwnerSelfChat: false, isExternal: false };
    const selfPeer = { chatId: 'oc_dm', peerOpenId: OWNER.openId, isOwnerSelfChat: true, isExternal: false };

    // Default (opt-in false/omitted): NEVER relaxed!
    expect(matchesPersonalPeer(internalColleague, 'oc_dm', OWNER.openId, OWNER.openId, false)).toBe(false);
    // Explicit opt-in: accepts ONLY internal distinct human colleague peer.
    expect(matchesPersonalPeer(internalColleague, 'oc_dm', OWNER.openId, OWNER.openId, false, {
      external: false, allowOwnerInColleagueChat: true,
    })).toBe(true);
    // External colleague, mislabelled self, Bot id, wrong chatId, or self=true MUST fail closed!
    expect(matchesPersonalPeer(externalColleague, 'oc_dm', OWNER.openId, OWNER.openId, false, {
      external: true, allowExternal: true, allowOwnerInColleagueChat: true,
    })).toBe(false);
    expect(matchesPersonalPeer(mislabelledSelf, 'oc_dm', OWNER.openId, OWNER.openId, false, {
      external: false, allowOwnerInColleagueChat: true,
    })).toBe(false);
    expect(matchesPersonalPeer({ ...internalColleague, peerOpenId: 'cli_bot' }, 'oc_dm', OWNER.openId, OWNER.openId, false, {
      external: false, allowOwnerInColleagueChat: true,
    })).toBe(false);
    expect(matchesPersonalPeer(selfPeer, 'oc_dm', OWNER.openId, OWNER.openId, true, {
      external: false, allowOwnerInColleagueChat: true,
    })).toBe(true);
    expect(matchesPersonalPeer(undefined, 'oc_dm', OWNER.openId, OWNER.openId, false, {
      external: false, allowOwnerInColleagueChat: true,
    })).toBe(false);
  });

  it('enforces explicit prefix iron rule (even with dmRequirePrefix=false), strips `ask @自己`, works with ignoreMentionsBetweenTargets, and blocks empty_prompt', () => {
    const noteOwnerSpoke = vi.fn();
    const relaxedMode = mode({
      dmRequirePrefix: false,
      ignoreMentionsBetweenTargets: true,
      trustedSenderOpenIds: [OWNER.openId],
      dutyMode: { enabled: true, allowDmWithoutPrefix: true },
      ownerPresencePauseMinutes: 10,
      explicitPrefixBypassesPresencePause: false,
    });

    // 1. Plain unprefixed owner message to colleague -> 100% rejected + records ownerSpokeAt!
    const plain = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: colleagueDmOwnerMsg({ text: '好的，我下午发你' }),
      mode: relaxedMode,
      nativeP2p: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, noteOwnerSpoke, now: () => NOW },
    });
    expect(plain).toMatchObject({ ok: false, reason: 'prefix_required' });
    expect(noteOwnerSpoke).toHaveBeenCalledWith(['oc_colleague_dm'], NOW);

    // 2. Empty prefix list -> 100% rejected + records ownerSpokeAt!
    noteOwnerSpoke.mockClear();
    const emptyPrefixes = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: colleagueDmOwnerMsg({ text: 'ask 问题' }),
      mode: mode({ triggerPrefixes: [], dmTriggerPrefixes: [] }),
      nativeP2p: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, noteOwnerSpoke, now: () => NOW },
    });
    expect(emptyPrefixes.ok).toBe(false);
    expect(noteOwnerSpoke).toHaveBeenCalledWith(['oc_colleague_dm'], NOW);

    // 3. Explicit `ask <q>` -> admitted as readOnly=true, does NOT self-write noteOwnerSpoke, and survives Pass 2 daemon revalidation!
    let liveOwnerSpokeAt: number | undefined;
    const trackOwnerSpoke = vi.fn((_chats: readonly string[], at: number) => { liveOwnerSpokeAt = at; });
    const explicit = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: colleagueDmOwnerMsg({ text: 'ask 查一下上线进度' }),
      mode: relaxedMode,
      nativeP2p: true,
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => liveOwnerSpokeAt,
        noteOwnerSpoke: trackOwnerSpoke,
        now: () => NOW,
      },
    });
    expect(explicit).toMatchObject({ ok: true, promptText: '查一下上线进度', readOnly: true });
    expect(trackOwnerSpoke).not.toHaveBeenCalled();
    expect(liveOwnerSpokeAt).toBeUndefined();
    const pass2 = evaluatePersonalSubstituteGate({
      mode: relaxedMode,
      chatType: 'p2p',
      chatId: 'oc_colleague_dm',
      chatIds: ['oc_colleague_dm'],
      sender: { senderType: 'user', openId: OWNER.openId, unionId: OWNER.unionId, isSelf: true },
      text: 'ask 查一下上线进度',
      targetMentioned: false,
      manualPaused: false,
      ownerSpokeAt: liveOwnerSpokeAt,
      now: NOW + 50,
      bridge: {
        external: false,
        chatMode: 'direct',
        nativeP2p: true,
        p2pPeer: { chatId: 'oc_colleague_dm', peerOpenId: COLLEAGUE, isOwnerSelfChat: false, isExternal: false },
      },
    });
    expect(pass2).toMatchObject({ ok: true, promptText: '查一下上线进度' });

    // 4. `ask @自己 <q>` with verified mention -> admitted even with ignoreMentionsBetweenTargets=true, residual `@自己` stripped!
    const withSelfMention = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: colleagueDmOwnerMsg({
        text: 'ask @自己 总结今天进度',
        mentions: [{ openId: OWNER.openId, name: '自己', key: '@_user_1', isSelf: true }],
      }),
      mode: relaxedMode,
      nativeP2p: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, ownerSpokeAt: () => undefined, noteOwnerSpoke, now: () => NOW },
    });
    expect(withSelfMention).toMatchObject({ ok: true, promptText: '总结今天进度', readOnly: true });

    // 5. `ask @自己` with no body -> rejected as empty_prompt!
    const emptyBody = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: colleagueDmOwnerMsg({
        text: 'ask @自己',
        mentions: [{ openId: OWNER.openId, name: '自己', key: '@_user_1', isSelf: true }],
      }),
      mode: relaxedMode,
      nativeP2p: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, ownerSpokeAt: () => undefined, noteOwnerSpoke: vi.fn(), now: () => NOW },
    });
    expect(emptyBody).toMatchObject({ ok: false, reason: 'empty_prompt' });
  });

  it('fails closed on external DM, missing/Bot peer, forwarded, attachments, and missing/dynamic signature, while keeping owner self-chat unrestricted', () => {
    const cases: Array<{ label: string; msg: ImUserBridgeInboundMessage; cfg?: Partial<PersonalSubstituteGlobalConfig> }> = [
      {
        label: 'external colleague DM (even with allowExternal: true)',
        msg: colleagueDmOwnerMsg({ isExternal: true, p2pPeer: { chatId: 'oc_colleague_dm', peerOpenId: COLLEAGUE, isOwnerSelfChat: false, isExternal: true } }),
        cfg: { allowExternal: true },
      },
      {
        label: 'Bot DM / missing p2pPeer',
        msg: colleagueDmOwnerMsg({ p2pPeer: undefined }),
      },
      {
        label: 'forwarded message',
        msg: colleagueDmOwnerMsg({ forwarded: true }),
      },
      {
        label: 'unsupported attachment / card',
        msg: colleagueDmOwnerMsg({ hasAttachments: true }),
      },
      {
        label: 'empty ownerSendSignature (anti-loop risk)',
        msg: colleagueDmOwnerMsg(),
        cfg: { ownerSendSignature: '' },
      },
      {
        label: 'template ownerSendSignature (non-fixed)',
        msg: colleagueDmOwnerMsg(),
        cfg: { ownerSendSignature: 'by {{model}}' },
      },
      {
        label: 'signed AI echo',
        msg: colleagueDmOwnerMsg({ text: `ask 答案\n\n${DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE}` }),
      },
    ];
    for (const c of cases) {
      const res = admitPersonalSubstituteInboundMessage({
        larkAppId: APP,
        message: c.msg,
        mode: mode(c.cfg),
        nativeP2p: true,
        deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, now: () => NOW },
      });
      expect(res.ok, c.label).toBe(false);
    }

    // Owner self-chat stays 100% untouched on full-privilege owner lane (readOnly: false)!
    const selfChat = admitPersonalSubstituteInboundMessage({
      larkAppId: APP,
      message: colleagueDmOwnerMsg({
        chatId: 'oc_self',
        providerChatId: 'oc_self',
        openChatId: 'oc_self',
        ownerSelfChat: { chatId: 'oc_self', peerOpenId: OWNER.openId },
        p2pPeer: { chatId: 'oc_self', peerOpenId: OWNER.openId, isOwnerSelfChat: true, isExternal: false },
      }),
      mode: mode(),
      nativeP2p: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false, isPaused: () => false, now: () => NOW },
    });
    expect(selfChat).toMatchObject({ ok: true, readOnly: false, promptText: '查一下这个接口的发布状态' });
  });

  it('integrates end-to-end with PersonalSubstituteNativeP2pPoller, prompt boundary, reminderEligible, reactions, and assertOwnerSendEnabled', async () => {
    const dataDir = directory();
    state.dataDir = dataDir;
    const store = new PersonalSubstituteNativeP2pStore(dataDir, 'p2p');
    const captured: RoutingContext[] = [];
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => mode(),
      ownsSession: () => false,
      handleNewTopic: async (_data, ctx) => {
        captured.push(ctx);
        ctx.ingressAdmission!.admitted = true;
      },
      handleThreadReply: vi.fn(async () => {}),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        isKnownOwnerEcho: () => false,
        isPaused: () => false,
        ownerSpokeAt: () => undefined,
        noteOwnerSpoke: vi.fn(),
        now: () => NOW,
      },
    });
    let ticks = 0;
    let stop!: () => void;
    const done = new Promise<void>(resolve => { stop = resolve; });
    const settled = new Set<string>();
    const poller = new PersonalSubstituteNativeP2pPoller({
      larkAppId: APP,
      readMode: () => mode(),
      bot: () => ({ larkAppId: APP, larkAppSecret: 'fixture', brand: 'feishu', openApiBaseUrl: 'https://open.feishu.cn' }),
      store,
      deliver,
      checkScopes: () => ({ state: 'ready', grantedScopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES], missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'utok', scopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES] }),
      hasPersistedAdmission: () => false,
      hasPersistedSettlement: (_c, m) => settled.has(m),
      recordPersistedSettlement: (_c, m) => { settled.add(m); },
      now: () => NOW,
      minIntervalMs: 10,
      maxIntervalMs: 20,
      reconcileIntervalMs: 500,
      sleep: async () => {
        ticks += 1;
        if (ticks >= 1) { stop(); return false; }
        return true;
      },
      get: (async (urlText: string) => {
        const url = new URL(urlText);
        if (url.pathname.endsWith('/chats')) {
          return {
            status: 200,
            json: {
              code: 0,
              data: {
                items: [
                  { chat_id: 'oc_colleague_dm', chat_mode: 'p2p', external: false, p2p_target_type: 'user', p2p_target_id: COLLEAGUE },
                  { chat_id: 'oc_bot_dm', chat_mode: 'p2p', external: false, p2p_target_type: 'bot', p2p_target_id: 'cli_other' },
                ],
                has_more: false,
              },
            },
          };
        }
        return {
          status: 200,
          json: {
            code: 0,
            data: {
              items: [{
                message_id: 'om_owner_in_cdm',
                chat_id: 'oc_colleague_dm',
                msg_type: 'text',
                create_time: String(NOW + 10),
                sender: { sender_type: 'user', id: OWNER.openId, id_type: 'open_id' },
                body: { content: JSON.stringify({ text: 'ask 同步发布状态' }) },
              }],
              has_more: false,
            },
          },
        };
      }) as any,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    poller.start();
    await done;
    await poller.stop();

    expect(captured).toHaveLength(1);
    const ctx = captured[0]!;
    expect(ctx.substituteTrigger?.sessionLane).toBe('read-only');
    expect(ctx.substituteTrigger?.promptText).toBe('同步发布状态');
    expect(ctx.substituteTrigger?.personalEvidence?.bridge?.prefixedRequest).toBe(true);
    expect(ctx.substituteTrigger?.personalEvidence?.bridge?.p2pPeer).toEqual({
      chatId: 'oc_colleague_dm', peerOpenId: COLLEAGUE, isOwnerSelfChat: false, isExternal: false,
    });

    // Build the frozen ownerPolicy as daemon.ts produces it and verify prompt, reminder, reactions, and send!
    const frozenPolicy: SubstituteOwnerTurnPolicy = {
      personal: true,
      transport: 'platform',
      personalOwner: { openId: OWNER.openId, unionId: OWNER.unionId },
      ownerSendSignature: DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE,
      personalBridge: {
        providerChatId: 'oc_colleague_dm',
        openChatId: 'oc_colleague_dm',
        source: {
          chatId: 'oc_colleague_dm',
          chatType: 'p2p',
          chatMode: 'direct',
          messageId: 'om_owner_in_cdm',
          internal: true,
          nativeP2p: true,
          nativeP2pEpoch: 0,
          prefixedRequest: true,
          senderOpenId: OWNER.openId,
          p2pPeer: { chatId: 'oc_colleague_dm', peerOpenId: COLLEAGUE, isOwnerSelfChat: false, isExternal: false },
          replyTarget: { mode: 'quote', rootMessageId: 'om_owner_in_cdm' },
          reactionPluginId: 'fixture-bridge',
        },
      },
    };

    // Prompt audience boundary
    expect(personalSharedAudienceOwnerTrigger(frozenPolicy)).toBe(true);
    const instruction = personalAnswerInstruction(frozenPolicy);
    expect(instruction).toContain('对同事可见');
    expect(instruction).toContain('不得泄露主人私密信息');

    // Reminder eligibility
    expect(reminderEligible(frozenPolicy)).toBe(true);
    expect(reminderEligible({
      ...frozenPolicy,
      personalBridge: {
        ...frozenPolicy.personalBridge!,
        source: { ...frozenPolicy.personalBridge!.source!, prefixedRequest: undefined },
      },
    })).toBe(false);

    // Reactions compatibility
    const reactSpy = vi.fn(async () => ({ ok: true as const, reactionId: 'rx_1' }));
    const reactions = new PersonalSubstituteReactions(reactSpy as any, () => ['fixture-bridge']);
    reactions.begin(APP, 'oc_colleague_dm', 'om_owner_in_cdm', frozenPolicy, 'sess-cdm');
    await vi.waitFor(() => expect(reactSpy).toHaveBeenCalledOnce());

    // sendSubstituteOwnerFinal (assertOwnerSendEnabled) passes for valid turn and rejects missing signature / missing prefix
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_sent_cdm' } } }));
    const requestGrant = vi.fn(async () => ({
      ok: true as const,
      value: {
        tool: 'lark-cli',
        unionId: OWNER.unionId,
        variables: { LARKSUITE_CLI_APP_ID: APP, LARKSUITE_CLI_USER_ACCESS_TOKEN: 'owner-send-token' },
        expiresAt: Date.now() + 60_000,
        grantedScopes: ['im:message.send_as_user'],
      },
    }));
    const sendInput: SubstituteOwnerFinalInput = {
      bot: { larkAppId: APP, larkAppSecret: 'fixture', brand: 'feishu', openApiBaseUrl: 'https://open.feishu.cn' },
      global: { personalSubstitute: mode().personalSubstitute },
      sessionId: 'sess-cdm',
      chatId: 'oc_colleague_dm',
      target: { mode: 'quote', rootMessageId: 'om_owner_in_cdm' },
      text: '已发布至线上',
      clientRequestId: 'req-cdm-1',
      ownerPolicy: frozenPolicy,
      platform: {
        post: post as any,
        requestGrant,
      },
    };
    const sent = await sendSubstituteOwnerFinal(sendInput);
    expect(sent.messageId).toBe('om_sent_cdm');

    // Also cover plain reply mode (native P2P replyMode='thread' -> plain pre-#6924) and writeNativeThreadReceipt/reconcileNativeThreadReceipt!
    const plainPost = vi.fn(async () => ({
      status: 200,
      json: { code: 0, data: { message_id: 'om_sent_cdm_plain' } },
    }));
    const plainReceipt = await sendSubstituteOwnerFinal({
      ...sendInput,
      global: { personalSubstitute: mode({ replyMode: 'thread', dmReplyMode: 'plain' }).personalSubstitute },
      target: { mode: 'plain', chatId: 'oc_colleague_dm' },
      clientRequestId: 'req-cdm-plain',
      ownerPolicy: {
        ...frozenPolicy,
        personalBridge: {
          ...frozenPolicy.personalBridge!,
          source: {
            ...frozenPolicy.personalBridge!.source!,
            messageId: 'om_owner_in_cdm_plain',
            replyTarget: { mode: 'plain', chatId: 'oc_colleague_dm' },
          },
        },
      },
      platform: { ...sendInput.platform!, post: plainPost as any },
    });
    expect(plainReceipt.messageId).toBe('om_sent_cdm_plain');

    // Verify nativeP2p thread receipt reconciliation persists the colleague DM thread into the p2p store.
    const threadPolicy: SubstituteOwnerTurnPolicy = {
      ...frozenPolicy,
      personalBridge: {
        ...frozenPolicy.personalBridge!,
        source: {
          ...frozenPolicy.personalBridge!.source!,
          messageId: 'om_owner_in_cdm_thread',
          replyTarget: { mode: 'thread', rootMessageId: 'om_owner_in_cdm_thread' },
        },
      },
    };
    reconcileNativeThreadReceipt({
      ...sendInput,
      target: { mode: 'thread', rootMessageId: 'om_owner_in_cdm_thread' },
      ownerPolicy: threadPolicy,
    }, { messageId: 'om_sent_cdm_thread', threadId: 'omt_cdm_1', nativeP2pEpoch: 0 });
    const reloadedP2pStore = new PersonalSubstituteNativeP2pStore(dataDir, 'p2p');
    expect(reloadedP2pStore.trackedThreads(APP, OWNER.openId)[0]?.thread).toMatchObject({
      chatId: 'oc_colleague_dm',
      rootMessageId: 'om_owner_in_cdm_thread',
      threadId: 'omt_cdm_1',
    });

    // Reject fresh send if live signature was removed!
    await expect(sendSubstituteOwnerFinal({
      ...sendInput,
      global: { personalSubstitute: mode({ ownerSendSignature: '' }).personalSubstitute },
      target: { mode: 'quote', rootMessageId: 'om_owner_in_cdm_nosig' },
      clientRequestId: 'req-cdm-nosig',
      ownerPolicy: {
        ...frozenPolicy,
        personalBridge: {
          ...frozenPolicy.personalBridge!,
          source: {
            ...frozenPolicy.personalBridge!.source!,
            messageId: 'om_owner_in_cdm_nosig',
            replyTarget: { mode: 'quote', rootMessageId: 'om_owner_in_cdm_nosig' },
          },
        },
      },
    })).rejects.toThrow('not_enabled');
    // Reject fresh send if prefixedRequest was absent!
    await expect(sendSubstituteOwnerFinal({
      ...sendInput,
      target: { mode: 'quote', rootMessageId: 'om_owner_in_cdm_noprefix' },
      clientRequestId: 'req-cdm-noprefix',
      ownerPolicy: {
        ...frozenPolicy,
        personalBridge: {
          ...frozenPolicy.personalBridge!,
          source: {
            ...frozenPolicy.personalBridge!.source!,
            messageId: 'om_owner_in_cdm_noprefix',
            replyTarget: { mode: 'quote', rootMessageId: 'om_owner_in_cdm_noprefix' },
            prefixedRequest: undefined,
          },
        },
      },
    })).rejects.toThrow('not_enabled');

    // Adversarial regression #1: external colleague DM reply with allowExternal=true and p2pPeer MUST still succeed.
    const extPost = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_sent_ext_dm' } } }));
    const extSent = await sendSubstituteOwnerFinal({
      ...sendInput,
      global: { personalSubstitute: mode({ allowExternal: true }).personalSubstitute },
      chatId: 'oc_ext_dm',
      target: { mode: 'quote', rootMessageId: 'om_ext_q1' },
      clientRequestId: 'req-ext-dm-1',
      ownerPolicy: {
        ...frozenPolicy,
        personalBridge: {
          providerChatId: 'oc_ext_dm',
          openChatId: 'oc_ext_dm',
          source: {
            chatId: 'oc_ext_dm',
            chatType: 'p2p',
            chatMode: 'direct',
            messageId: 'om_ext_q1',
            nativeP2p: true,
            nativeP2pEpoch: 0,
            prefixedRequest: true,
            senderOpenId: 'ou_ext_partner',
            p2pPeer: { chatId: 'oc_ext_dm', peerOpenId: 'ou_ext_partner', isOwnerSelfChat: false, isExternal: true },
            replyTarget: { mode: 'quote', rootMessageId: 'om_ext_q1' },
          },
        },
      },
      platform: { ...sendInput.platform!, post: extPost as any },
    });
    expect(extSent.messageId).toBe('om_sent_ext_dm');

    // Adversarial regression #2: private-bot nativeP2p pre-POST failure rolls back personal_deliveries so retry succeeds!
    const privPost = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_priv_ok' } } }));
    const privBase: SubstituteOwnerFinalInput = {
      ...sendInput,
      global: { personalSubstitute: mode({ transport: 'plugin', nativeP2pEnabled: true }).personalSubstitute },
      chatId: 'oc_colleague_dm',
      target: { mode: 'quote', rootMessageId: 'om_priv_q1' },
      clientRequestId: 'req-priv-1',
      ownerPolicy: {
        ...frozenPolicy,
        transport: 'private-bot',
        personalBridge: {
          ...frozenPolicy.personalBridge!,
          source: {
            ...frozenPolicy.personalBridge!.source!,
            messageId: 'om_priv_q1',
            senderOpenId: COLLEAGUE,
            replyTarget: { mode: 'quote', rootMessageId: 'om_priv_q1' },
          },
        },
      },
      privateBot: {
        checkScopes: () => ({ state: 'ready', grantedScopes: ['im:message.send_as_user'], missingScopes: [] }),
        resolveToken: async () => ({ accessToken: 'priv-utok', scopes: ['im:message.send_as_user'] }),
        post: privPost as any,
        noteOutbound: () => ({ ok: false as const }),
        commitOutbound: () => false,
        rollbackOutbound: () => {},
        provenanceDataDir: null,
      },
    };
    await expect(sendSubstituteOwnerFinal(privBase)).rejects.toMatchObject({ code: 'echo_evidence_unavailable', uncertain: false });
    expect(privPost).not.toHaveBeenCalled();
    // Retry with healthy echo outbox MUST succeed (journal was cleanly rolled back, not stuck in attempting/uncertain!).
    const privOk = await sendSubstituteOwnerFinal({
      ...privBase,
      privateBot: {
        ...privBase.privateBot!,
        noteOutbound: undefined,
        commitOutbound: undefined,
        rollbackOutbound: undefined,
      },
    });
    expect(privOk.messageId).toBe('om_priv_ok');
    expect(privPost).toHaveBeenCalledOnce();

    outputDeliveryJournal(dataDir, APP).close();
  });

  describe('read-only worker lane isolation for colleague DM owner self-trigger (#6961)', () => {
    beforeEach(() => {
      vi.clearAllMocks();
      state.dataDir = directory();
      state.signature = DEFAULT_PERSONAL_SUBSTITUTE_OWNER_SEND_SIGNATURE;
    });

    it('forces read-only worker lane even when readOnlyTools=false & dmRequirePrefix=false while keeping ownerSelfChat on owner lane', async () => {
      const handled: RoutingContext[] = [];
      const relaxedMode = mode({ readOnlyTools: false, dmRequirePrefix: false });
      const deliver = createPersonalSubstituteInboundDelivery({
        larkAppId: APP,
        resolveMode: () => relaxedMode,
        ownsSession: () => false,
        handleNewTopic: async (_data, ctx) => { handled.push(ctx); },
        handleThreadReply: async (_data, ctx) => { handled.push(ctx); },
        admissionDeps: {
          dedup: new PersonalSubstituteMessageDedupLedger(),
          isKnownOwnerEcho: () => false,
          isPaused: () => false,
          ownerSpokeAt: () => undefined,
          noteOwnerSpoke: vi.fn(),
          now: () => NOW,
        },
      });

      // Colleague DM owner explicit-prefix trigger -> strictly read-only lane, never owner/unrestricted.
      await deliver(colleagueDmOwnerMsg({
        chatId: 'oc_colleague_dm',
        text: 'ask 帮我总结进展',
        p2pPeer: { chatId: 'oc_colleague_dm', peerOpenId: COLLEAGUE, isOwnerSelfChat: false, isExternal: false },
      }), { nativeP2p: true, self: OWNER, ownerOutboundEcho: false });
      expect(handled).toHaveLength(1);
      expect(handled[0]?.substituteTrigger?.sessionLane).toBe('read-only');
      expect(handled[0]?.runtimeRoutingAnchor).toBe('oc_colleague_dm::personal-substitute:read-only');

      // Owner self-chat in the same config keeps full-privilege owner lane.
      await deliver(colleagueDmOwnerMsg({
        chatId: 'oc_owner_self',
        ownerSelfChat: { chatId: 'oc_owner_self', peerOpenId: OWNER.openId },
        text: 'ask 帮我修改仓库',
        p2pPeer: { chatId: 'oc_owner_self', peerOpenId: OWNER.openId, isOwnerSelfChat: true, isExternal: false },
      }), { nativeP2p: true, self: OWNER, ownerOutboundEcho: false });
      expect(handled).toHaveLength(2);
      expect(handled[1]?.substituteTrigger?.sessionLane).toBe('owner');
      expect(handled[1]?.personalSubstituteSessionLane).toBe('owner');
    });
  });
});
