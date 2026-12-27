import { afterEach, describe, expect, it, vi } from 'vitest';
import * as botRegistry from '../src/bot-registry.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';
import {
  clearAgentAttentionIfHumanInbound,
  decideCrossPrincipalControlNoticeAction,
  isApiOnlySessionTransport,
  normalizeSavedWorkflowCommandInput,
  recordNewTurnBookkeeping,
  resolveEffectiveVcMeetingAgentConfig,
  resolveSessionReplyTransport,
  shouldClearAgentAttentionOnInbound,
  withDefaultVcMeetingJoinProfile,
} from '../src/core/daemon-turn-seams.js';
import { replyCardTurnOwnership } from '../src/core/reply-card-turn-ownership.js';
import { turnStartedAt } from '../src/core/turn-outcome.js';
import type { DaemonSession } from '../src/core/types.js';
import { parseV3SavedWorkflowCommand } from '../src/im/lark/v3-saved-workflow-command.js';

function makeDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'sess-seam-1',
      chatId: 'oc_seam_chat',
      rootMessageId: 'om_seam_root',
      title: 'seam test',
      status: 'active',
      createdAt: new Date(1_000).toISOString(),
    },
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: 'cli_seam_app',
    chatId: 'oc_seam_chat',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: 1_000,
    cliVersion: 'test',
    lastMessageAt: 1_000,
    hasHistory: false,
    ...overrides,
  } as DaemonSession;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// 1. API-only / virtual-chat reply transport gate & VC meeting agent config
// ---------------------------------------------------------------------------

describe('API-only & virtual-chat reply transport seam', () => {
  it.each([
    ['apiOnly bot on a real Feishu chat', { chatId: 'oc_real_chat', apiOnly: true }, true],
    ['apiOnly bot on a schedule-private chat', { chatId: 'schedule-private:run1', apiOnly: true }, true],
    ['apiOnly bot on an HTTP async chat', { chatId: 'http_async_abc', apiOnly: true }, true],
    ['apiOnly bot with undefined chatId', { chatId: undefined, apiOnly: true }, true],
    ['normal bot on http_async_* virtual chat', { chatId: 'http_async_abc', apiOnly: false }, true],
    ['normal bot on http_wait_* virtual chat', { chatId: 'http_wait_xyz', apiOnly: undefined }, true],
    ['normal bot on headless_* virtual chat', { chatId: 'headless_hl_1234', apiOnly: false }, true],
    ['normal bot on schedule-private exact id', { chatId: 'schedule-private', apiOnly: false }, false],
    ['normal bot on schedule-private:* id', { chatId: 'schedule-private:job:run', apiOnly: false }, false],
    ['normal bot on a real Feishu group chat', { chatId: 'oc_real_chat', apiOnly: false }, false],
    ['normal bot on a real Feishu message anchor', { chatId: 'om_real_anchor', apiOnly: undefined }, false],
    ['normal bot with null chatId', { chatId: null, apiOnly: false }, false],
  ] as const)('isApiOnlySessionTransport: %s -> %s', (_label, input, expected) => {
    expect(isApiOnlySessionTransport(input)).toBe(expected);
  });

  it('resolveSessionReplyTransport fails closed with empty message id (never synthetic anchor) for apiOnly & virtual chats', () => {
    expect(resolveSessionReplyTransport({ chatId: 'oc_real', apiOnly: true })).toEqual({
      mode: 'suppress',
      transportAllowed: false,
      allowPrivateReply: false,
      suppressedMessageId: '',
      reason: 'api_only',
    });
    // apiOnly beats schedule-private: an apiOnly bot must never attempt private Feishu replies either.
    expect(resolveSessionReplyTransport({ chatId: 'schedule-private:run1', apiOnly: true })).toEqual({
      mode: 'suppress',
      transportAllowed: false,
      allowPrivateReply: false,
      suppressedMessageId: '',
      reason: 'api_only',
    });

    for (const chatId of ['http_async_99', 'http_wait_99', 'headless_hl_99']) {
      const decision = resolveSessionReplyTransport({ chatId, apiOnly: false });
      expect(decision, chatId).toEqual({
        mode: 'suppress',
        transportAllowed: false,
        allowPrivateReply: false,
        suppressedMessageId: '',
        reason: 'virtual_chat',
      });
      // Suppressed id must be falsy '' so callers never store the synthetic anchor as streamCardId.
      expect(decision.suppressedMessageId).toBe('');
      expect(decision.suppressedMessageId).not.toBe(chatId);
    }
  });

  it('resolveSessionReplyTransport allows private-only fallback for schedule-private on Feishu bots, and full Feishu for real chats', () => {
    for (const chatId of ['schedule-private', 'schedule-private:abc:1']) {
      expect(resolveSessionReplyTransport({ chatId, apiOnly: false })).toEqual({
        mode: 'private_only',
        transportAllowed: false,
        allowPrivateReply: true,
        suppressedMessageId: '',
        reason: 'schedule_private',
      });
    }

    expect(resolveSessionReplyTransport({ chatId: 'oc_group_1', apiOnly: false })).toEqual({
      mode: 'feishu',
      transportAllowed: true,
      allowPrivateReply: true,
      suppressedMessageId: undefined,
      reason: 'feishu',
    });
  });

  it('daemon __testOnly_sessionReply returns empty id and makes zero network calls for apiOnly & virtual anchors', async () => {
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.spyOn(botRegistry, 'getBot').mockImplementation((appId: string) => ({
      config: {
        larkAppId: appId,
        larkAppSecret: 'secret',
        apiOnly: appId === 'local_api_only',
        cliId: 'codex',
        brand: 'feishu',
      },
      botName: appId,
      botOpenId: `ou_${appId}`,
      resolvedAllowedUsers: [],
    }) as any);

    const { __testOnly_sessionReply: sessionReply } = await import('../src/daemon.js');

    expect(await sessionReply('http_async_anchor_1', 'hello', 'text', 'cli_normal')).toBe('');
    expect(await sessionReply('http_wait_anchor_2', 'hello', 'text', 'cli_normal')).toBe('');
    expect(await sessionReply('headless_hl_anchor_3', 'hello', 'text', 'cli_normal')).toBe('');
    expect(await sessionReply('oc_real_chat_anchor', 'hello', 'text', 'local_api_only')).toBe('');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('VC meeting agent effective config seam', () => {
  it('withDefaultVcMeetingJoinProfile defaults larkCliProfile to trimmed appId without mutating input', () => {
    const original = { enabled: true };
    const resolved = withDefaultVcMeetingJoinProfile('  cli_vc_bot  ', original);
    expect(resolved).toEqual({ enabled: true, larkCliProfile: 'cli_vc_bot' });
    expect(original).toEqual({ enabled: true });

    const explicit = { enabled: true, larkCliProfile: 'custom-profile' };
    expect(withDefaultVcMeetingJoinProfile('cli_vc_bot', explicit)).toBe(explicit);

    const blankProfile = { enabled: true, larkCliProfile: '   ' };
    expect(withDefaultVcMeetingJoinProfile('cli_vc_bot', blankProfile)).toEqual({
      enabled: true,
      larkCliProfile: 'cli_vc_bot',
    });

    expect(withDefaultVcMeetingJoinProfile('   ', original)).toBe(original);
  });

  it('resolveEffectiveVcMeetingAgentConfig fail-closes apiOnly, disabled, and missing bots via vcMeetingAgentConfigActive', () => {
    expect(resolveEffectiveVcMeetingAgentConfig('local_api_only', {
      getBotConfig: () => ({ apiOnly: true, vcMeetingAgent: { enabled: true, larkCliProfile: 'stale' } }),
    })).toBeUndefined();

    expect(resolveEffectiveVcMeetingAgentConfig('cli_opted_out', {
      getBotConfig: () => ({ apiOnly: false, vcMeetingAgent: { enabled: false } }),
    })).toBeUndefined();

    expect(resolveEffectiveVcMeetingAgentConfig('cli_missing', {
      getBotConfig: () => undefined,
    })).toBeUndefined();

    const active = resolveEffectiveVcMeetingAgentConfig('cli_feishu_vc', {
      getBotConfig: () => ({ apiOnly: false }),
      bindConsumerCatalog: (appId, cfg) => ({
        ...cfg,
        meetingConsumer: { defaultAgentAppId: appId },
      }),
    });
    expect(active).toEqual({
      meetingConsumer: { defaultAgentAppId: 'cli_feishu_vc' },
      larkCliProfile: 'cli_feishu_vc',
    });
  });

  it('resolveEffectiveVcMeetingAgentConfig delegates to isActive and skips catalog binding when inactive', () => {
    const isActive = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce({ enabled: true });
    const bindConsumerCatalog = vi.fn((appId: string, cfg: any) => ({
      ...cfg,
      meetingConsumer: { defaultAgentAppId: appId },
    }));
    const rawConfig = { apiOnly: false, vcMeetingAgent: { enabled: true } };

    expect(resolveEffectiveVcMeetingAgentConfig('cli_bot_a', {
      getBotConfig: () => rawConfig,
      isActive,
      bindConsumerCatalog,
    })).toBeUndefined();
    expect(isActive).toHaveBeenCalledTimes(1);
    expect(isActive).toHaveBeenCalledWith(rawConfig);
    expect(bindConsumerCatalog).not.toHaveBeenCalled();

    const result = resolveEffectiveVcMeetingAgentConfig('cli_bot_b', {
      getBotConfig: () => rawConfig,
      isActive,
      bindConsumerCatalog,
    });
    expect(bindConsumerCatalog).toHaveBeenCalledTimes(1);
    expect(bindConsumerCatalog).toHaveBeenCalledWith('cli_bot_b', { enabled: true });
    expect(result).toEqual({
      enabled: true,
      meetingConsumer: { defaultAgentAppId: 'cli_bot_b' },
      larkCliProfile: 'cli_bot_b',
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Legacy cross-principal control notice ingress gate
// ---------------------------------------------------------------------------

describe('cross-principal control notice ingress gate', () => {
  const RECORD_ID = 'xpi_0123456789abcdef01234567';

  it.each(['classification', 'wait', 'terminal'] as const)(
    'consumes bot-authored %s control notices (single-line and with body)',
    kind => {
      const bare = `[botmux-xpi-control:v1:${kind}:${RECORD_ID}]`;
      expect(decideCrossPrincipalControlNoticeAction({ senderType: 'bot', content: bare })).toEqual({
        action: 'consume',
        notice: { kind, recordId: RECORD_ID },
      });

      const withBody = `${bare}\n补充说明`;
      expect(decideCrossPrincipalControlNoticeAction({ senderType: 'bot', content: withBody })).toEqual({
        action: 'consume',
        notice: { kind, recordId: RECORD_ID },
      });
    },
  );

  it.each(['user', 'unknown', undefined] as const)(
    'never consumes control-notice text when senderType is %s',
    senderType => {
      const noticeText = `[botmux-xpi-control:v1:classification:${RECORD_ID}]\n用户粘贴的协议头`;
      expect(decideCrossPrincipalControlNoticeAction({ senderType, content: noticeText })).toEqual({
        action: 'continue',
        notice: undefined,
      });
    },
  );

  it.each([
    ['ordinary bot message', '收到，我来处理这个任务'],
    ['leading whitespace before marker', ` [botmux-xpi-control:v1:wait:${RECORD_ID}]`],
    ['unsupported version v2', `[botmux-xpi-control:v2:wait:${RECORD_ID}]`],
    ['unknown kind', `[botmux-xpi-control:v1:other:${RECORD_ID}]`],
    ['short record id', '[botmux-xpi-control:v1:wait:xpi_1234]'],
    ['non-hex record id', '[botmux-xpi-control:v1:wait:xpi_zzzzzzzzzzzzzzzzzzzzzzzz]'],
    ['trailing text on same line without newline', `[botmux-xpi-control:v1:wait:${RECORD_ID}] extra`],
  ])('continues for bot message with non-matching payload (%s)', (_label, content) => {
    expect(decideCrossPrincipalControlNoticeAction({ senderType: 'bot', content })).toEqual({
      action: 'continue',
      notice: undefined,
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Human-authored inbound agent-attention clearing
// ---------------------------------------------------------------------------

describe('human-authored inbound agent-attention clearing seam', () => {
  it('shouldClearAgentAttentionOnInbound evaluates the complete 3-input truth table', () => {
    for (const isForeignBot of [false, true]) {
      for (const isBotSenderType of [false, true]) {
        for (const crossChatThreadFollowUp of [undefined, { followedChatId: 'oc_other' }]) {
          const expected = !isForeignBot && !isBotSenderType && !crossChatThreadFollowUp;
          expect(
            shouldClearAgentAttentionOnInbound({
              isForeignBot,
              isBotSenderType,
              crossChatThreadFollowUp,
            }),
            `foreign=${isForeignBot} bot=${isBotSenderType} followUp=${Boolean(crossChatThreadFollowUp)}`,
          ).toBe(expected);
        }
      }
    }
  });

  it('skips session lookup and side effects when sender is not a direct human inbound', () => {
    const getSession = vi.fn(() => makeDs({ agentAttention: { kind: 'blocked', reason: 'r', at: 1 } }));
    const updateSession = vi.fn();
    const noteBlock = vi.fn(() => true);
    const clearAttention = vi.fn(() => true);

    for (const gate of [
      { isForeignBot: true, isBotSenderType: false },
      { isForeignBot: false, isBotSenderType: true },
      { isForeignBot: false, isBotSenderType: false, crossChatThreadFollowUp: { sourceSessionId: 's0' } },
    ]) {
      const result = clearAgentAttentionIfHumanInbound(
        { ...gate, messageId: 'om_msg_1', createTime: '2000' },
        { getSession, updateSession, noteHumanTurnBlockResolved: noteBlock, clearAgentAttention: clearAttention },
      );
      expect(result).toEqual({
        eligible: false,
        sessionFound: false,
        reportReplyUpdated: false,
        turnBlockResolved: false,
        attentionCleared: false,
      });
    }
    expect(getSession).not.toHaveBeenCalled();
    expect(updateSession).not.toHaveBeenCalled();
    expect(noteBlock).not.toHaveBeenCalled();
    expect(clearAttention).not.toHaveBeenCalled();
  });

  it('returns sessionFound=false cleanly when no active session exists yet', () => {
    const updateSession = vi.fn();
    const result = clearAgentAttentionIfHumanInbound(
      { isForeignBot: false, isBotSenderType: false, messageId: 'om_new', createTime: '5000' },
      { getSession: () => undefined, updateSession },
    );
    expect(result).toEqual({
      eligible: true,
      sessionFound: false,
      reportReplyUpdated: false,
      turnBlockResolved: false,
      attentionCleared: false,
    });
    expect(updateSession).not.toHaveBeenCalled();
  });

  it('resolves agent-raised turn block BEFORE clearing ds.agentAttention, persists report reply, and emits null attention patch', () => {
    const ds = makeDs({
      agentAttention: {
        kind: 'blocked',
        reason: '缺审批',
        at: 1000,
        source: 'agent',
        turnId: 'om_blocked_turn',
      },
    });
    ds.session.reportReplyInputId = 'om_prev_input';

    const order: string[] = [];
    const seenEvents: DashboardEvent[] = [];
    const off = dashboardEventBus.subscribe(e => seenEvents.push(e));
    try {
      const updateSession = vi.fn(() => { order.push('updateSession'); });
      const noteBlock = vi.fn((_ds: DaemonSession, msgId: string, at: number, preferredTurnId?: string) => {
        // Must run while ds.agentAttention is still present!
        expect(_ds.agentAttention?.turnId).toBe('om_blocked_turn');
        order.push(`noteBlock:${msgId}:${at}:${preferredTurnId}`);
        return true;
      });

      const result = clearAgentAttentionIfHumanInbound(
        {
          isForeignBot: false,
          isBotSenderType: false,
          messageId: 'om_human_reply',
          createTime: '1700000000123',
        },
        {
          getSession: () => ds,
          updateSession,
          now: () => 9999,
          noteHumanTurnBlockResolved: noteBlock,
        },
      );

      expect(result).toEqual({
        eligible: true,
        sessionFound: true,
        reportReplyUpdated: true,
        turnBlockResolved: true,
        attentionCleared: true,
      });
      expect(ds.session.reportReplyInputId).toBe('om_human_reply');
      expect(ds.agentAttention).toBeUndefined();
      expect(order).toEqual([
        'updateSession',
        'noteBlock:om_human_reply:1700000000123:om_blocked_turn',
      ]);
      expect(seenEvents).toContainEqual({
        type: 'session.update',
        body: {
          sessionId: 'sess-seam-1',
          patch: expect.objectContaining({ agentAttention: null }),
        },
      });
    } finally {
      off();
    }
  });

  it('falls back to now() for invalid/non-positive createTime and omits preferredTurnId for non-agent attention', () => {
    const noteBlock = vi.fn(() => false);
    for (const badCreateTime of [undefined, null, '', '0', '-42', 'not-a-number']) {
      const ds = makeDs({
        agentAttention: {
          kind: 'decision',
          reason: '系统提示',
          at: 1000,
          source: 'delivery_failed',
          turnId: 'om_system_turn',
        },
      });
      clearAgentAttentionIfHumanInbound(
        {
          isForeignBot: false,
          isBotSenderType: false,
          messageId: 'om_human_2',
          createTime: badCreateTime,
        },
        {
          getSession: () => ds,
          updateSession: vi.fn(),
          now: () => 777_000,
          noteHumanTurnBlockResolved: noteBlock,
          clearAgentAttention: vi.fn(() => true),
        },
      );
      expect(noteBlock).toHaveBeenLastCalledWith(ds, 'om_human_2', 777_000, undefined);
    }
  });

  it.each([
    ['completionProposalContinuation', { completionProposalContinuation: true }],
    ['cascadeBodyReentry', { cascadeBodyReentry: true }],
    ['effortTaskReentry', { effortTaskReentry: true }],
  ] as const)('skips noteHumanTurnBlockResolved on internal re-entry (%s) while still clearing agentAttention', (_label, flag) => {
    const ds = makeDs({ agentAttention: { kind: 'blocked', reason: 'wait', at: 500 } });
    const noteBlock = vi.fn(() => true);
    const clearAttention = vi.fn(() => true);

    const result = clearAgentAttentionIfHumanInbound(
      {
        isForeignBot: false,
        isBotSenderType: false,
        messageId: 'om_reentry',
        createTime: '5000',
        ...flag,
      },
      {
        getSession: () => ds,
        updateSession: vi.fn(),
        noteHumanTurnBlockResolved: noteBlock,
        clearAgentAttention: clearAttention,
      },
    );

    expect(result).toEqual({
      eligible: true,
      sessionFound: true,
      reportReplyUpdated: false,
      turnBlockResolved: false,
      attentionCleared: true,
    });
    expect(noteBlock).not.toHaveBeenCalled();
    expect(clearAttention).toHaveBeenCalledWith(ds);
  });

  it('does not persist session when reportReplyInputId is absent or already equals messageId', () => {
    const updateSession = vi.fn();
    const dsNoReport = makeDs();
    clearAgentAttentionIfHumanInbound(
      { isForeignBot: false, isBotSenderType: false, messageId: 'om_same' },
      {
        getSession: () => dsNoReport,
        updateSession,
        noteHumanTurnBlockResolved: vi.fn(() => false),
        clearAgentAttention: vi.fn(() => false),
      },
    );

    const dsSameReport = makeDs();
    dsSameReport.session.reportReplyInputId = 'om_same';
    const res = clearAgentAttentionIfHumanInbound(
      { isForeignBot: false, isBotSenderType: false, messageId: 'om_same' },
      {
        getSession: () => dsSameReport,
        updateSession,
        noteHumanTurnBlockResolved: vi.fn(() => false),
        clearAgentAttention: vi.fn(() => false),
      },
    );

    expect(res.reportReplyUpdated).toBe(false);
    expect(updateSession).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 4. `beginNewTurn` worker-independent turn-start bookkeeping
// ---------------------------------------------------------------------------

describe('recordNewTurnBookkeeping (beginNewTurn pure orchestration)', () => {
  it('executes bookkeeping steps in strict order with a shared timestamp and persists only when idle auto-compact changes', () => {
    const ds = makeDs();
    const calls: string[] = [];
    const persistSession = vi.fn(() => { calls.push('persistSession'); });

    const first = recordNewTurnBookkeeping(
      ds,
      'om_turn_1',
      { unattended: true, preserveIdleCompactRetry: true },
      {
        now: () => 1_700_000_000_000,
        persistSession,
        noteTurnStarted: (_ds, turnId, at) => { calls.push(`noteTurnStarted:${turnId}:${at}`); },
        noteReplyCardTurnStarted: (_ds, turnId) => { calls.push(`noteReplyCardTurnStarted:${turnId}`); },
        notePromptCacheKeepaliveTurnStarted: (_ds, opts, at) => {
          calls.push(`notePromptCacheKeepalive:${opts?.unattended}:${at}`);
        },
        noteIdleAutoCompactTurnStarted: (_ds, turnId, at, opts) => {
          calls.push(`noteIdleAutoCompact:${turnId}:${at}:${opts?.preserveRetry}`);
          return true;
        },
      },
    );

    expect(first).toEqual({ startedAt: 1_700_000_000_000, idleAutoCompactPersisted: true });
    expect(calls).toEqual([
      'noteTurnStarted:om_turn_1:1700000000000',
      'noteReplyCardTurnStarted:om_turn_1',
      'notePromptCacheKeepalive:true:1700000000000',
      'noteIdleAutoCompact:om_turn_1:1700000000000:true',
      'persistSession',
    ]);
    expect(persistSession).toHaveBeenCalledTimes(1);
    expect(persistSession).toHaveBeenCalledWith(ds.session);

    // When idle auto-compact reports no persisted change, persistSession must NOT be called.
    persistSession.mockClear();
    const second = recordNewTurnBookkeeping(
      ds,
      'om_turn_2',
      undefined,
      {
        now: () => 1_700_000_005_000,
        persistSession,
        noteTurnStarted: vi.fn(),
        noteReplyCardTurnStarted: vi.fn(),
        notePromptCacheKeepaliveTurnStarted: vi.fn(),
        noteIdleAutoCompactTurnStarted: vi.fn(() => false),
      },
    );
    expect(second).toEqual({ startedAt: 1_700_000_005_000, idleAutoCompactPersisted: false });
    expect(persistSession).not.toHaveBeenCalled();
  });

  it('integrates real turn-outcome, reply-card ownership, prompt-cache keepalive, and idle auto-compact helpers', () => {
    const T0 = 1_700_000_000_000;
    const ds = makeDs({
      lastScreenStatus: 'idle',
      promptCacheKeepalive: { idleSinceAt: T0 - 60_000, count: 2 },
    });
    ds.session.idleAutoCompact = {
      enabled: true,
      retry: { afterAt: T0 + 10_000, reason: 'busy', scheduledAt: T0 - 5_000 },
    } as any;

    const persistSession = vi.fn();
    const res = recordNewTurnBookkeeping(ds, 'om_real_turn', {}, {
      now: () => T0,
      persistSession,
    });

    expect(res).toEqual({ startedAt: T0, idleAutoCompactPersisted: true });
    expect(turnStartedAt(ds, 'om_real_turn')).toBe(T0);
    expect(replyCardTurnOwnership(ds).turnId).toBe('om_real_turn');
    expect(ds.promptCacheKeepalive).toBeUndefined();
    expect(ds.idleAutoCompactArm).toEqual({ at: T0, busy: false });
    expect(ds.session.idleAutoCompact?.retry).toBeUndefined();
    expect(persistSession).toHaveBeenCalledTimes(1);
    expect(persistSession).toHaveBeenCalledWith(ds.session);
  });

  it('preserves keepalive on unattended turns without in-flight keepalive and preserves idle-compact retry when requested', () => {
    const T0 = 1_700_000_100_000;
    const keepaliveState = { idleSinceAt: T0 - 60_000, count: 1 };
    const retryState = { afterAt: T0 + 30_000, reason: 'busy', scheduledAt: T0 - 5_000 };
    const ds = makeDs({
      lastScreenStatus: 'working',
      promptCacheKeepalive: { ...keepaliveState },
    });
    ds.session.idleAutoCompact = { enabled: true, retry: { ...retryState } } as any;

    const persistSession = vi.fn();
    const res = recordNewTurnBookkeeping(
      ds,
      'om_local_cmd',
      { unattended: true, preserveIdleCompactRetry: true },
      { now: () => T0, persistSession },
    );

    expect(res).toEqual({ startedAt: T0, idleAutoCompactPersisted: false });
    expect(turnStartedAt(ds, 'om_local_cmd')).toBe(T0);
    expect(ds.promptCacheKeepalive).toEqual(keepaliveState);
    expect(ds.session.idleAutoCompact?.retry).toEqual(retryState);
    expect(ds.idleAutoCompactLocalTurn).toEqual({ turnId: 'om_local_cmd', since: T0 });
    expect(ds.idleAutoCompactArm).toEqual({ at: T0, busy: true });
    expect(persistSession).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 5. V3 Saved Workflow command mention normalization
// ---------------------------------------------------------------------------

describe('normalizeSavedWorkflowCommandInput seam', () => {
  const SELF = { botOpenId: 'ou_self_bot', larkAppId: 'cli_self_app' };
  const selfMention = { name: 'Bot', openId: 'ou_self_bot' };
  const selfByAppOnly = { name: 'AppBot', appId: 'cli_self_app' };
  const selfRawEventShape = { name: 'RawBot', id: { open_id: 'ou_self_bot' } };
  const otherUser = { name: 'Alice', openId: 'ou_alice' };
  const longerPeerBot = { name: 'BotHelper', openId: 'ou_peer_helper' };

  it('strips trailing, leading, and mid-message self mentions while preserving other mentions and longer prefixes', () => {
    expect(normalizeSavedWorkflowCommandInput({
      content: '/workflow save run-1 读内存占用-全局 --global @Bot',
      mentions: [selfMention],
      ...SELF,
    })).toBe('/workflow save run-1 读内存占用-全局 --global');

    expect(normalizeSavedWorkflowCommandInput({
      content: '@Bot /workflow show 读内存占用-全局',
      mentions: [selfMention],
      ...SELF,
    })).toBe('/workflow show 读内存占用-全局');

    expect(normalizeSavedWorkflowCommandInput({
      content: '/workflow save run-1 给 @Alice 和 @BotHelper 的周报 @Bot',
      mentions: [selfMention, otherUser, longerPeerBot],
      ...SELF,
    })).toBe('/workflow save run-1 给 @Alice 和 @BotHelper 的周报');

    // Matches by larkAppId when openId is absent, and handles raw Lark event id shape.
    expect(normalizeSavedWorkflowCommandInput({
      content: '/workflow list @AppBot',
      mentions: [selfByAppOnly],
      ...SELF,
    })).toBe('/workflow list');
    expect(normalizeSavedWorkflowCommandInput({
      content: '/workflow cancel report-260711-120000-123-deadbeef @RawBot',
      mentions: [selfRawEventShape],
      ...SELF,
    })).toBe('/workflow cancel report-260711-120000-123-deadbeef');
  });

  it('returns content unchanged when mentions are absent or do not address this bot', () => {
    const raw = '/workflow run 周报 @Alice';
    expect(normalizeSavedWorkflowCommandInput({ content: raw, ...SELF })).toBe(raw);
    expect(normalizeSavedWorkflowCommandInput({ content: raw, mentions: [], ...SELF })).toBe(raw);
    expect(normalizeSavedWorkflowCommandInput({ content: raw, mentions: [otherUser], ...SELF })).toBe(raw);
  });

  it('composes cleanly with parseV3SavedWorkflowCommand across all Saved Workflow verbs', () => {
    const parse = (content: string, mentions = [selfMention, otherUser]) =>
      parseV3SavedWorkflowCommand(normalizeSavedWorkflowCommandInput({ content, mentions, ...SELF }));

    expect(parse('/workflow save run-1 读内存占用-全局 --global @Bot')).toEqual({
      kind: 'save',
      source: 'run-1',
      displayName: '读内存占用-全局',
      global: true,
      acknowledgeUnsafeLiterals: false,
      distill: false,
    });
    expect(parse('/workflow run 周报 week=37 @Bot')).toMatchObject({
      kind: 'run',
      ref: '周报',
      rawParams: { week: '37' },
    });
    expect(parse('/workflow show 给 @Alice 的周报 @Bot')).toEqual({
      kind: 'show',
      ref: '给 @Alice 的周报',
    });
    expect(parse('/workflow list @Bot')).toEqual({ kind: 'list' });
    expect(parse('/workflow cancel report-260711-120000-123-deadbeef @Bot')).toEqual({
      kind: 'cancel',
      runId: 'report-260711-120000-123-deadbeef',
    });
  });
});
