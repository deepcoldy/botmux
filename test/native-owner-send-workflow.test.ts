import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NativeOwnerSendService,
  type NativeOwnerSendBotConfig,
  type NativeOwnerSendServiceDeps,
} from '../src/core/native-owner-send.js';
import {
  NativeOwnerSendProbeCoordinator,
  type NativeOwnerProbeIdentity,
  type NativeOwnerSendProbeDeps,
} from '../src/core/native-owner-send-probe.js';
import { NATIVE_OWNER_SEND_SCOPE } from '../src/core/native-owner-send-policy.js';
import { sendOwnerTextViaPrivateBot } from '../src/core/owner-bot-user-send.js';
import {
  computeOwnerSendContentDigest,
  isRecordedOwnerSendProvenance,
  noteOwnerSendProvenanceMessageId,
  noteOwnerSendProvenancePrePost,
  commitOwnerSendProvenancePrePost,
} from '../src/services/owner-send-provenance-store.js';
import {
  handleNativeOwnerSendDashboardRoutes,
  type NativeOwnerSendDashboardApiDeps,
} from '../src/dashboard/native-owner-send-api.js';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import {
  buildNativeOwnerDraftSource,
  extractVisibleAiReplyDraft,
} from '../src/dashboard/web/session-history/native-owner-draft.js';
import type { Session } from '../src/types.js';
import type { HistoryMessageItem } from '../src/dashboard/web/session-history/types.js';

const tempDirs: string[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeProbeDeps(overrides: Partial<NativeOwnerSendProbeDeps> = {}): NativeOwnerSendProbeDeps {
  return {
    fetchApplicationInfo: vi.fn(async () => ({
      ok: true as const,
      payload: {
        code: 0,
        data: { app: { scopes: [{ scope: NATIVE_OWNER_SEND_SCOPE, token_types: ['user'] }] } },
      },
    })),
    fetchApplicationScopes: vi.fn(async () => ({ ok: false as const })),
    lookupAppVersionReview: vi.fn(async () => ({ status: 'none' as const })),
    inspectTokenMetadata: vi.fn(() => ({
      exists: true,
      accessValid: true,
      refreshValid: true,
      hasScopeMetadata: true,
      missingRequiredScopes: [],
      explicitlyRequestedOnDemand: true,
      userName: 'Owner Tester',
    })),
    resolveToken: vi.fn(async () => ({
      accessToken: 'u-live-token',
      scopes: [NATIVE_OWNER_SEND_SCOPE],
    })),
    fetchUserInfo: vi.fn(async () => ({
      status: 200,
      json: { code: 0, data: { open_id: 'ou_owner_a', name: 'Owner Tester', tenant_key: 'tk_1' } },
    })),
    readBinding: vi.fn(() => null),
    probePlatform: vi.fn(async () => ({
      larkConfigured: false,
      larkUserScopesStatus: 'unknown' as const,
      sendAsUserSupported: false,
      userAuthorizedSendAsUser: false,
    })),
    ...overrides,
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess_native_1',
    chatId: 'oc_regular_group',
    chatType: 'group',
    rootMessageId: 'om_origin_root_1',
    larkAppId: 'cli_sender_bot',
    status: 'active',
    ...overrides,
  } as Session;
}

describe('visible AI reply draft extraction', () => {
  it('extracts only visible answer prose and excludes CoT collapsible_panel, footer notes, buttons, redacted, deleted, system, and user rows', () => {
    const aiCard: HistoryMessageItem = {
      messageId: 'om_ai_final_1',
      senderType: 'app',
      senderName: 'Coder Bot',
      msgType: 'interactive',
      card: {
        elements: [
          { tag: 'collapsible_panel', header: { title: { content: 'Thinking...' } }, elements: [{ tag: 'markdown', content: 'SECRET_COT_CHAIN' }] },
          { tag: 'markdown', content: 'Final answer paragraph one.' },
          { tag: 'div', text: { tag: 'lark_md', content: 'Action item two.' } },
          { tag: 'note', elements: [{ tag: 'plain_text', content: 'claude-4 · 1234 tokens · $0.02' }] },
          { tag: 'action', actions: [{ tag: 'button', text: { content: 'Open terminal' } }] },
        ],
      },
    };
    const draft = buildNativeOwnerDraftSource(aiCard, 'Coder Bot');
    expect(draft).not.toBeNull();
    expect(draft!.text).toBe('Final answer paragraph one.\n\nAction item two.');
    expect(draft!.text).not.toContain('SECRET_COT_CHAIN');
    expect(draft!.text).not.toContain('1234 tokens');
    expect(draft!.text).not.toContain('Open terminal');

    // Rejects user messages, redacted rows, deleted rows, system rows, and synthetic non-om_ ids.
    expect(extractVisibleAiReplyDraft({ messageId: 'om_u1', senderType: 'user', msgType: 'text', content: 'human text' })).toBeNull();
    expect(extractVisibleAiReplyDraft({ messageId: 'om_b1', senderType: 'app', msgType: 'text', content: 'secret', protectedRedacted: true })).toBeNull();
    expect(extractVisibleAiReplyDraft({ messageId: 'om_b2', senderType: 'app', msgType: 'text', content: 'secret', protectionFence: true })).toBeNull();
    expect(extractVisibleAiReplyDraft({ messageId: 'om_b3', senderType: 'app', msgType: 'text', content: 'gone', deleted: true })).toBeNull();
    expect(extractVisibleAiReplyDraft({ messageId: 'om_b4', senderType: 'app', msgType: 'system', content: 'sys' })).toBeNull();
    expect(extractVisibleAiReplyDraft({ messageId: 'local_note_1', senderType: 'app', msgType: 'text', content: 'private note' })).toBeNull();

    // H3 regression: excludes Botmux runtime chrome element_ids and never falls back to flattened fallbackText/content.
    const runtimeChromeCard: HistoryMessageItem = {
      messageId: 'om_ai_runtime_1',
      senderType: 'app',
      senderName: 'Coder Bot',
      msgType: 'interactive',
      content: 'LEAKED_THINKING_FALLBACK',
      card: {
        fallbackText: 'LEAKED_THINKING_FALLBACK',
        elements: [
          { tag: 'markdown', element_id: 'botmux_turn_thinking', content: 'INTERNAL_THOUGHT_LINE' },
          { tag: 'markdown', element_id: 'botmux_turn_tools', content: 'bash: cat ~/.ssh/id_rsa' },
          { tag: 'markdown', element_id: 'botmux_turn_progress_1', content: 'Step 1 running...' },
          { tag: 'markdown', content: 'Clean final answer.' },
          { tag: 'column_set', element_id: 'botmux_reply_footer', columns: [{ elements: [{ tag: 'markdown', content: 'tokens footer' }] }] },
        ],
      },
    };
    expect(extractVisibleAiReplyDraft(runtimeChromeCard)).toBe('Clean final answer.');

    const cotOnlyCard: HistoryMessageItem = {
      messageId: 'om_ai_cot_only',
      senderType: 'app',
      msgType: 'interactive',
      content: 'SECRET_COT_FLATTENED',
      card: {
        fallbackText: 'SECRET_COT_FLATTENED',
        elements: [
          { tag: 'collapsible_panel', elements: [{ tag: 'markdown', content: 'SECRET_COT_FLATTENED' }] },
        ],
      },
    };
    expect(extractVisibleAiReplyDraft(cotOnlyCard)).toBeNull();
  });
});

describe('NativeOwnerSendService production workflow & adversarial safety', () => {
  function setupService(overrides: {
    bot?: Partial<NativeOwnerSendBotConfig>;
    owner?: NativeOwnerProbeIdentity;
    session?: Partial<Session>;
    chatMode?: 'group' | 'topic' | 'p2p' | 'unknown';
    isSessionGroup?: boolean;
    probeDeps?: Partial<NativeOwnerSendProbeDeps>;
    serviceDeps?: Partial<NativeOwnerSendServiceDeps>;
  } = {}) {
    let clock = 1_700_000_000_000;
    let botState: NativeOwnerSendBotConfig = {
      larkAppId: 'cli_sender_bot',
      larkAppSecret: 'sec_sender',
      name: 'Sender Bot',
      brand: 'feishu',
      allowedUsers: ['ou_owner_a'],
      ownerOpenId: 'ou_owner_a',
      nativeOwnerSendEnabled: true,
      ...overrides.bot,
    };
    let ownerState: NativeOwnerProbeIdentity = overrides.owner ?? {
      state: 'resolved',
      openId: 'ou_owner_a',
      unionId: 'on_owner_a',
      name: 'Owner Tester',
    };
    let authEpoch = 1;
    const session = makeSession(overrides.session);
    const probeDeps = makeProbeDeps({
      now: () => clock,
      readUserTokenEpoch: () => authEpoch,
      ...overrides.probeDeps,
    });
    const sendPrivateBot = vi.fn(async (input) => ({
      ok: true as const,
      messageId: 'om_sent_native_1',
      providerAttempted: true as const,
      echoedInput: input,
    }));
    const noteAliases = vi.fn();
    const ledgerDataDir = mkdtempSync(join(tmpdir(), 'botmux-nos-wf-'));
    tempDirs.push(ledgerDataDir);

    const service = new NativeOwnerSendService({
      ledgerDataDir,
      readBot: () => botState,
      readBotName: () => botState.name,
      readBotOpenId: () => 'ou_self_bot',
      readOwner: () => ownerState,
      findSession: id => (id === session.sessionId ? session : undefined),
      isSessionGroup: () => overrides.isSessionGroup === true,
      resolveChatMode: vi.fn(async () => overrides.chatMode ?? 'group'),
      resolveChatName: vi.fn(async () => 'Project Engineering Group'),
      fetchChatBotRosterPage: vi.fn(async (_chatId, pageToken) => {
        if (!pageToken) {
          return {
            ok: true as const,
            page: {
              items: [
                { botId: 'ou_self_bot', botName: 'Sender Bot' },
                { botId: 'ou_worker_bot_1', botName: 'Reviewer Bot' },
              ],
              hasMore: true,
              pageToken: 'page_2',
            },
          };
        }
        return {
          ok: true as const,
          page: {
            items: [
              { botId: 'ou_worker_bot_2', botName: 'Deploy Bot' },
            ],
            hasMore: false,
          },
        };
      }),
      probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
      probeDeps,
      readUserTokenEpoch: () => authEpoch,
      sendPrivateBot: sendPrivateBot as any,
      noteOwnerMessageAliases: noteAliases as any,
      listLocalDaemons: vi.fn(async () => [
        { botAppId: 'cli_reviewer_bot', ipcPort: 49999, botName: 'Reviewer Bot' },
      ]),
      readDaemonOwner: appId => (appId === 'cli_reviewer_bot' ? { openId: 'ou_owner_a', unionId: 'on_owner_a' } : undefined),
      queryDaemonAck: vi.fn(async () => ({
        found: true as const,
        record: {
          messageId: 'om_sent_native_1',
          status: 'consumed' as const,
          stage: 'thread_reply',
          updatedAt: clock,
        },
      })),
      ackSleep: async () => {},
      ackTimeoutMs: 500,
      now: () => clock,
      ...overrides.serviceDeps,
    });

    return {
      service,
      session,
      sendPrivateBot,
      noteAliases,
      setBot: (patch: Partial<NativeOwnerSendBotConfig>) => { botState = { ...botState, ...patch }; },
      setOwner: (next: NativeOwnerProbeIdentity) => { ownerState = next; },
      bumpEpoch: () => { authEpoch += 1; },
      advanceClock: (ms: number) => { clock += ms; },
    };
  }

  it('paginates verified group target Bots, excludes self, issues zero sends during context/preview, and replies to origin topic on confirm', async () => {
    const ctx = setupService();

    const sessionCtx = await ctx.service.getSessionContext('sess_native_1');
    expect(sessionCtx.capabilities.replyOriginTopic.supported).toBe(true);
    expect(sessionCtx.capabilities.dispatchGroupBot.supported).toBe(true);
    // Excludes self bot (`ou_self_bot`) and combines both paginated pages (sorted by displayName).
    expect(sessionCtx.targetBots.map(b => b.targetBotId)).toEqual(['ou_worker_bot_2', 'ou_worker_bot_1']);
    const reviewer = sessionCtx.targetBots.find(b => b.targetBotId === 'ou_worker_bot_1');
    const deploy = sessionCtx.targetBots.find(b => b.targetBotId === 'ou_worker_bot_2');
    expect(reviewer?.sameMachineAckSupported).toBe(true);
    expect(deploy?.sameMachineAckSupported).toBe(false);
    expect(ctx.sendPrivateBot).not.toHaveBeenCalled();

    const preview = await ctx.service.createPreview('sess_native_1', {
      mode: 'reply_origin_topic',
      text: 'Edited conclusion to post in origin thread.',
      sourceMessageId: 'om_ai_final_1',
    });
    expect(preview.channel).toBe('private-bot');
    expect(preview.target.deliveryScope).toBe('thread');
    expect(preview.target.originRootMessageId).toBe('om_origin_root_1');
    expect(preview.explicitMentionText).toBeUndefined();
    // Still zero outbound Feishu sends before explicit confirm!
    expect(ctx.sendPrivateBot).not.toHaveBeenCalled();

    const sent = await ctx.service.confirmSend('sess_native_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    });
    expect(sent.sent).toBe(true);
    expect(sent.replayed).toBe(false);
    expect(sent.messageId).toBe('om_sent_native_1');
    expect(sent.ack).toBeNull();
    expect(ctx.sendPrivateBot).toHaveBeenCalledTimes(1);
    const sendArg = ctx.sendPrivateBot.mock.calls[0]![0];
    expect(sendArg.target).toEqual({
      chatId: 'oc_regular_group',
      replyToMessageId: 'om_origin_root_1',
      replyInThread: true,
    });
    expect(sendArg.mentions).toBeUndefined();
    expect(ctx.noteAliases).toHaveBeenCalledTimes(1);
  });

  it('dispatches to a verified regular-group Bot as top-level with explicit @mention, neutralizes raw <at> in body, and returns same-machine ACK', async () => {
    const ctx = setupService();

    const preview = await ctx.service.createPreview('sess_native_1', {
      mode: 'dispatch_group_bot',
      text: 'Please review <at user_id="ou_fake">All</at> this diff.',
      targetBotId: 'ou_worker_bot_1',
      targetBotName: 'Reviewer Bot',
    });
    expect(preview.target.deliveryScope).toBe('chat_top_level');
    expect(preview.target.originRootMessageId).toBe('om_origin_root_1');
    expect(preview.explicitMentionText).toBe('@Reviewer Bot');
    expect(preview.bodyText).not.toContain('<at ');

    const sent = await ctx.service.confirmSend('sess_native_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    });
    expect(sent.sent).toBe(true);
    expect(sent.ack?.status).toBe('consumed');
    expect(sent.ack?.stage).toBe('thread_reply');
    const sendArg = ctx.sendPrivateBot.mock.calls[0]![0];
    expect(sendArg.target).toEqual({ chatId: 'oc_regular_group' });
    expect(sendArg.mentions).toEqual([{ openId: 'ou_worker_bot_1', name: 'Reviewer Bot' }]);
  });

  it('separates Feishu acceptance from ACK outcomes (buffered -> rejected, no_local_daemon)', async () => {
    // 1. Remote target Bot (no local daemon) -> no_local_daemon, never masquerades as consumed.
    const remoteCtx = setupService();
    const remotePreview = await remoteCtx.service.createPreview('sess_native_1', {
      mode: 'dispatch_group_bot',
      text: 'Please deploy',
      targetBotId: 'ou_worker_bot_2',
    });
    const remoteSent = await remoteCtx.service.confirmSend('sess_native_1', {
      confirmationToken: remotePreview.confirmationToken,
      clientRequestId: remotePreview.clientRequestId,
      payloadDigest: remotePreview.payloadDigest,
    });
    expect(remoteSent.messageId).toBe('om_sent_native_1');
    expect(remoteSent.ack?.status).toBe('no_local_daemon');

    // 2. Local daemon reports buffered then rejected on recheck -> reports rejected faithfully.
    let probeCount = 0;
    const bufferedCtx = setupService({
      serviceDeps: {
        queryDaemonAck: vi.fn(async () => {
          probeCount += 1;
          return {
            found: true as const,
            record: probeCount === 1
              ? { messageId: 'om_sent_native_1', status: 'buffered' as const, reason: 'bot_busy', updatedAt: 1 }
              : { messageId: 'om_sent_native_1', status: 'rejected' as const, reason: 'bot_round_limit', updatedAt: 2 },
          };
        }),
      },
    });
    const bufPreview = await bufferedCtx.service.createPreview('sess_native_1', {
      mode: 'dispatch_group_bot',
      text: 'Please inspect',
      targetBotId: 'ou_worker_bot_1',
    });
    const bufSent = await bufferedCtx.service.confirmSend('sess_native_1', {
      confirmationToken: bufPreview.confirmationToken,
      clientRequestId: bufPreview.clientRequestId,
      payloadDigest: bufPreview.payloadDigest,
    });
    expect(bufSent.ack?.status).toBe('rejected');
    expect(bufSent.ack?.reason).toBe('bot_round_limit');
  });

  it('rejects dispatch_group_bot in topic groups, P2P chats, session groups, self bot, or unlisted target bots', async () => {
    const topicCtx = setupService({ chatMode: 'topic' });
    const topicSession = await topicCtx.service.getSessionContext('sess_native_1');
    expect(topicSession.capabilities.replyOriginTopic.supported).toBe(true);
    expect(topicSession.capabilities.dispatchGroupBot.supported).toBe(false);
    await expect(topicCtx.service.createPreview('sess_native_1', {
      mode: 'dispatch_group_bot',
      text: 'dispatch in topic group',
      targetBotId: 'ou_worker_bot_1',
    })).rejects.toMatchObject({ code: 'dispatch_regular_group_only' });

    const p2pCtx = setupService({ session: { chatType: 'p2p' }, chatMode: 'p2p' });
    await expect(p2pCtx.service.createPreview('sess_native_1', {
      mode: 'reply_origin_topic',
      text: 'p2p send',
    })).rejects.toMatchObject({ code: 'private_chat_unsupported' });

    const sessionGroupCtx = setupService({ isSessionGroup: true });
    await expect(sessionGroupCtx.service.createPreview('sess_native_1', {
      mode: 'dispatch_group_bot',
      text: 'session group dispatch',
      targetBotId: 'ou_worker_bot_1',
    })).rejects.toMatchObject({ code: 'private_chat_unsupported' });

    const regularCtx = setupService();
    await expect(regularCtx.service.createPreview('sess_native_1', {
      mode: 'dispatch_group_bot',
      text: 'forged bot id',
      targetBotId: 'ou_not_in_group',
    })).rejects.toMatchObject({ code: 'target_bot_not_in_chat' });
    await expect(regularCtx.service.createPreview('sess_native_1', {
      mode: 'dispatch_group_bot',
      text: 'self bot id',
      targetBotId: 'ou_self_bot',
    })).rejects.toMatchObject({ code: 'target_bot_not_in_chat' });
  });

  it('blocks confirm when switch is flipped OFF, owner changes, or authorization is revoked between preview and confirm', async () => {
    // 1. Switch flipped OFF mid-flight
    const ctxSwitch = setupService();
    const p1 = await ctxSwitch.service.createPreview('sess_native_1', {
      mode: 'reply_origin_topic',
      text: 'Mid-flight switch test',
    });
    ctxSwitch.setBot({ nativeOwnerSendEnabled: false });
    await expect(ctxSwitch.service.confirmSend('sess_native_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({ code: 'native_owner_send_disabled', status: 403 });
    expect(ctxSwitch.sendPrivateBot).not.toHaveBeenCalled();

    // 2. Owner account switched mid-flight
    const ctxOwner = setupService();
    const p2 = await ctxOwner.service.createPreview('sess_native_1', {
      mode: 'reply_origin_topic',
      text: 'Mid-flight owner switch test',
    });
    ctxOwner.setOwner({ state: 'resolved', openId: 'ou_owner_different' });
    await expect(ctxOwner.service.confirmSend('sess_native_1', {
      confirmationToken: p2.confirmationToken,
      clientRequestId: p2.clientRequestId,
      payloadDigest: p2.payloadDigest,
    })).rejects.toMatchObject({ code: 'owner_changed', status: 409 });
    expect(ctxOwner.sendPrivateBot).not.toHaveBeenCalled();

    // 3. Token revoked mid-flight
    let revoked = false;
    const ctxRevoke = setupService({
      probeDeps: {
        fetchUserInfo: vi.fn(async () => (revoked
          ? { status: 401, json: { code: 99991668, msg: 'revoked' } }
          : { status: 200, json: { code: 0, data: { open_id: 'ou_owner_a', name: 'Owner Tester' } } })),
      },
    });
    const p3 = await ctxRevoke.service.createPreview('sess_native_1', {
      mode: 'reply_origin_topic',
      text: 'Mid-flight revocation test',
    });
    revoked = true;
    ctxRevoke.bumpEpoch();
    await expect(ctxRevoke.service.confirmSend('sess_native_1', {
      confirmationToken: p3.confirmationToken,
      clientRequestId: p3.clientRequestId,
      payloadDigest: p3.payloadDigest,
    })).rejects.toMatchObject({ code: 'authorization_revoked', status: 409 });
    expect(ctxRevoke.sendPrivateBot).not.toHaveBeenCalled();
  });

  it('prevents double-click duplicate sends, makes post-success replays idempotent, and reuses exact request key after uncertain timeouts', async () => {
    let releaseFirstSend!: (value: unknown) => void;
    let attempt = 0;
    const sendPrivateBot = vi.fn(async (input) => {
      attempt += 1;
      if (attempt === 1) {
        return new Promise(resolve => { releaseFirstSend = resolve; });
      }
      return { ok: true as const, messageId: 'om_retry_ok', providerAttempted: true as const, clientRequestId: input.clientRequestId };
    });

    const ctx = setupService({ serviceDeps: { sendPrivateBot: sendPrivateBot as any } });
    const preview = await ctx.service.createPreview('sess_native_1', {
      mode: 'reply_origin_topic',
      text: 'Double click & uncertain retry test',
    });

    // Fire two concurrent confirms (double-click).
    const firstPromise = ctx.service.confirmSend('sess_native_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    });
    await expect(ctx.service.confirmSend('sess_native_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    })).rejects.toMatchObject({ code: 'send_in_progress', status: 409 });

    // First attempt finishes with uncertain network timeout.
    releaseFirstSend({ ok: false, code: 'provider_timeout', providerAttempted: true, outcomeUnknown: true });
    await expect(firstPromise).rejects.toMatchObject({
      code: 'provider_timeout',
      details: { outcomeUnknown: true },
    });
    expect(sendPrivateBot).toHaveBeenCalledTimes(1);

    // Retry with the EXACT same confirmation ticket reuses the exact same clientRequestId.
    const retried = await ctx.service.confirmSend('sess_native_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    });
    expect(retried.sent).toBe(true);
    expect(retried.replayed).toBe(false);
    expect(retried.messageId).toBe('om_retry_ok');
    expect(sendPrivateBot).toHaveBeenCalledTimes(2);
    expect(sendPrivateBot.mock.calls[0]![0].clientRequestId).toBe(sendPrivateBot.mock.calls[1]![0].clientRequestId);

    // Replaying the already-succeeded ticket returns idempotent result with ZERO additional POSTs.
    const replayed = await ctx.service.confirmSend('sess_native_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    });
    expect(replayed.sent).toBe(true);
    expect(replayed.replayed).toBe(true);
    expect(replayed.messageId).toBe('om_retry_ok');
    expect(sendPrivateBot).toHaveBeenCalledTimes(2);
  });

  it('rejects expired or tampered confirmation tickets with zero sends', async () => {
    const ctx = setupService();
    const preview = await ctx.service.createPreview('sess_native_1', {
      mode: 'reply_origin_topic',
      text: 'Tamper check',
    });

    await expect(ctx.service.confirmSend('sess_native_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: '0'.repeat(64),
    })).rejects.toMatchObject({ code: 'confirmation_mismatch', status: 409 });

    ctx.advanceClock(3 * 60_000);
    await expect(ctx.service.confirmSend('sess_native_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    })).rejects.toMatchObject({ code: 'confirmation_expired', status: 409 });
    expect(ctx.sendPrivateBot).not.toHaveBeenCalled();
  });
});

describe('structural send_as_user provenance (anti botRoundGuard bypass without signature text)', () => {
  it('identifies native send_as_user messages by structural messageId and pre-POST digest even with empty signature, without matching genuine human messages', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-nos-prov-'));
    tempDirs.push(dataDir);

    const postSpy = vi.fn(async (_url, body) => ({
      status: 200,
      json: { code: 0, data: { message_id: 'om_native_no_sig_1' } },
      body,
    }));

    const sent = await sendOwnerTextViaPrivateBot({
      bot: {
        larkAppId: 'cli_prov_bot',
        larkAppSecret: 'sec_prov',
        brand: 'feishu',
        nativeOwnerSendEnabled: true,
      },
      openId: 'ou_owner_a',
      target: { kind: 'chat', chatId: 'oc_group_prov' },
      text: 'Autonomous relay without signature',
      signature: '',
      clientRequestId: 'prov-req-1',
    }, {
      checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
      resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
      post: postSpy as any,
      provenanceDataDir: dataDir,
    });
    expect(sent.ok).toBe(true);

    // 1. Matches by recorded Feishu message_id (even with zero signature text).
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_prov',
      { message_id: 'om_native_no_sig_1', message_type: 'text', content: JSON.stringify({ text: 'Autonomous relay without signature' }) },
      { sender_id: { open_id: 'ou_owner_a' } },
      Date.now(),
      'cli_peer_bot',
    )).toBe(true);

    // 2. After Feishu receipt retires the pending entry, a genuine human message with IDENTICAL short text
    // is NOT falsely suppressed by stale pending digests (H1 fix).
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_prov',
      {
        message_id: 'om_real_human_same_text',
        message_type: 'text',
        content: JSON.stringify({ text: 'Autonomous relay without signature' }),
        create_time: Date.now(),
      },
      { sender_id: { open_id: 'ou_owner_a' } },
      Date.now(),
      'cli_peer_bot',
    )).toBe(false);

    // 3. During active pre-receipt WS race, matches across apps with `<at>` ↔ `@_user_1` canonicalization
    // and cross-app open_id namespace separation, then retires immediately when messageId is recorded.
    const now = Date.now();
    const wsRaceNote = noteOwnerSendProvenancePrePost(dataDir, {
      requestKey: 'ws-race-req-1',
      originAppId: 'cli_bot_a',
      kind: 'native_owner_send',
      chatIds: ['oc_group_prov'],
      msgType: 'text',
      content: JSON.stringify({ text: '<at user_id="ou_bot_b">Helper</at> please continue' }),
      owner: { openId: 'ou_owner_in_app_a' },
      now,
    });
    if (!wsRaceNote.ok) throw new Error(wsRaceNote.reason);
    expect(commitOwnerSendProvenancePrePost(wsRaceNote.rollback)).toBe(true);
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_prov',
      {
        message_id: 'om_ws_race_before_receipt',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 please continue' }),
        create_time: now + 200,
      },
      { sender_id: { open_id: 'ou_owner_in_app_b' } },
      now + 300,
      'cli_bot_b',
    )).toBe(true);

    noteOwnerSendProvenanceMessageId(dataDir, {
      originAppId: 'cli_bot_a',
      kind: 'native_owner_send',
      chatIds: ['oc_group_prov'],
      messageIds: ['om_ws_race_before_receipt'],
      requestKey: 'ws-race-req-1',
      now: now + 400,
    });
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_prov',
      {
        message_id: 'om_later_human_msg',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 please continue' }),
        create_time: now + 5_000,
      },
      { sender_id: { open_id: 'ou_owner_in_app_b' } },
      now + 5_000,
      'cli_bot_b',
    )).toBe(false);

    // Interactive cards also produce a deterministic structural digest pre-POST.
    expect(computeOwnerSendContentDigest('interactive', JSON.stringify({
      elements: [{ tag: 'markdown', content: 'Card body' }],
    }))).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('Dashboard HTTP API security boundary (auth, CSRF, and forged target overrides)', () => {
  async function startApiServer(
    identity: NativeOwnerSendDashboardApiDeps['identity'],
    proxySpy = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
  ) {
    const csrfTokens = new ControlCsrfTokens();
    const csrf = csrfTokens.mint('host-admin-session');
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const handled = await handleNativeOwnerSendDashboardRoutes(req, res, url, {
        identity,
        csrfTokens,
        loadBot: appId => (appId === 'cli_api_bot'
          ? { larkAppId: 'cli_api_bot', larkAppSecret: 'sec', brand: 'feishu', allowedUsers: ['ou_owner_a'], ownerOpenId: 'ou_owner_a', nativeOwnerSendEnabled: true }
          : undefined),
        readGlobalConfig: () => ({}),
        hasOnlineDaemon: () => true,
        ownerOfSession: id => (id === 'sess_1' ? 'cli_api_bot' : undefined),
        proxyToDaemon: proxySpy as any,
        readJsonBody: async r => {
          const chunks: Buffer[] = [];
          for await (const chunk of r) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          const raw = Buffer.concat(chunks).toString('utf8');
          return raw ? JSON.parse(raw) : {};
        },
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    openServers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    return { base: `http://127.0.0.1:${port}`, csrf, proxySpy };
  }

  it('rejects non-host-admin callers (null, platform co-manager, H5/guest) on all routes with 403', async () => {
    const nonAdmins: Array<NativeOwnerSendDashboardApiDeps['identity']> = [
      null,
      { kind: 'platform-user', canManageHost: false, canEditOwnedAgents: true, userId: 'u_comanager', authSessionId: 'host-admin-session' } as any,
      { kind: 'legacy-dashboard', canManageHost: false, authSessionId: 'host-admin-session' } as any,
    ];

    for (const identity of nonAdmins) {
      const { base, csrf, proxySpy } = await startApiServer(identity);
      const r1 = await fetch(`${base}/api/bots/cli_api_bot/native-owner-send/status`);
      expect(r1.status).toBe(403);
      const r2 = await fetch(`${base}/api/bots/cli_api_bot/native-owner-send`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-botmux-csrf': csrf, origin: base },
        body: JSON.stringify({ enabled: true }),
      });
      expect(r2.status).toBe(403);
      const r3 = await fetch(`${base}/api/sessions/sess_1/native-owner-send/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-botmux-csrf': csrf, origin: base },
        body: JSON.stringify({ mode: 'reply_origin_topic', text: 'hi' }),
      });
      expect(r3.status).toBe(403);
      expect(proxySpy).not.toHaveBeenCalled();
    }
  });

  it('enforces CSRF on writes and rejects client-forged target override fields before touching daemon', async () => {
    const { base, csrf, proxySpy } = await startApiServer({
      kind: 'legacy-dashboard',
      canManageHost: true,
      authSessionId: 'host-admin-session',
    } as any);

    // Missing CSRF -> 403
    const noCsrf = await fetch(`${base}/api/bots/cli_api_bot/native-owner-send`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ enabled: true }),
    });
    expect(noCsrf.status).toBe(403);
    expect(proxySpy).not.toHaveBeenCalled();

    // Forged target overrides (`chatId`, `rootMessageId`, `openId`, `channel`) -> 400 fail-closed before daemon proxy!
    for (const forged of [
      { mode: 'reply_origin_topic', text: 'hi', chatId: 'oc_hijacked' },
      { mode: 'reply_origin_topic', text: 'hi', rootMessageId: 'om_hijacked' },
      { mode: 'reply_origin_topic', text: 'hi', openId: 'ou_victim' },
      { mode: 'reply_origin_topic', text: 'hi', channel: 'platform' },
    ]) {
      const res = await fetch(`${base}/api/sessions/sess_1/native-owner-send/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-botmux-csrf': csrf, origin: base },
        body: JSON.stringify(forged),
      });
      expect(res.status).toBe(400);
      const body = await res.json() as { error?: string };
      expect(body.error).toBe('forbidden_target_override');
    }
    expect(proxySpy).not.toHaveBeenCalled();

    // H4 regression: /confirm proxy transport error attaches outcomeUnknown: true so UI preserves the idempotent ticket.
    const { base: timeoutBase, csrf: timeoutCsrf } = await startApiServer(
      { kind: 'legacy-dashboard', canManageHost: true, authSessionId: 'host-admin-session' } as any,
      vi.fn(async () => { throw new Error('ECONNRESET'); }),
    );
    const uncertainRes = await fetch(`${timeoutBase}/api/sessions/sess_1/native-owner-send/confirm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-botmux-csrf': timeoutCsrf, origin: timeoutBase },
      body: JSON.stringify({
        confirmationToken: 'a'.repeat(64),
        clientRequestId: 'nos_req_1',
        payloadDigest: 'b'.repeat(64),
      }),
    });
    expect(uncertainRes.status).toBe(502);
    const uncertainBody = await uncertainRes.json() as { outcomeUnknown?: boolean; retryHint?: string };
    expect(uncertainBody.outcomeUnknown).toBe(true);
    expect(uncertainBody.retryHint).toBe('reuse_confirmation');
  });
});
