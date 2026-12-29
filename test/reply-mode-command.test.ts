import { beforeEach, describe, expect, it, vi } from 'vitest';

const APP = 'app-x';

// ── Mocks ────────────────────────────────────────────────────────────────────
const state = {
  botConfig: { larkAppId: APP } as Record<string, any>,
};

const mockGetBot = vi.fn(() => ({ config: state.botConfig, botOpenId: 'ou_bot' }));
vi.mock('../src/bot-registry.js', () => ({
  getBot: (...a: any[]) => mockGetBot(...a),
}));

const mockIsBotMentioned = vi.fn(() => true);
const mockCanOperate = vi.fn(() => true);
vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  isBotMentioned: (...a: any[]) => mockIsBotMentioned(...a),
  canOperate: (...a: any[]) => mockCanOperate(...a),
  extractMessageTextForRouting: (m: any) => {
    try { return JSON.parse(m.content ?? '{}').text ?? ''; } catch { return ''; }
  },
}));

vi.mock('../src/im/lark/message-parser.js', () => ({
  stripLeadingMentions: (s: string) => s,
}));

const mockGetChatMode = vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p');
const mockGetChatModeStrict = vi.fn(async () => 'group' as 'group' | 'topic' | 'p2p' | 'unknown');
const mockReplyMessage = vi.fn(async () => 'msg-id');
vi.mock('../src/im/lark/client.js', () => ({
  getChatMode: (...a: any[]) => mockGetChatMode(...a),
  getChatModeStrict: (...a: any[]) => mockGetChatModeStrict(...a),
  replyMessage: (...a: any[]) => mockReplyMessage(...a),
}));

vi.mock('../src/i18n/index.js', () => ({
  t: (key: string) => key,
  localeForBot: () => 'zh',
}));

const mockIsSessionGroup = vi.fn(() => false);
vi.mock('../src/services/session-groups-store.js', () => ({
  isSessionGroup: (...a: any[]) => mockIsSessionGroup(...a),
}));

const mockApplyConfigField = vi.fn(async () => ({ ok: true as const }));
vi.mock('../src/services/bot-config-store.js', () => ({
  findConfigField: () => ({ key: 'p2pMode' }),
  applyConfigField: (...a: any[]) => mockApplyConfigField(...a),
}));

const mockRmwBotEntry = vi.fn(async (appId: string, mutate: (entry: any) => { write: boolean; result: unknown }) => {
  // 身份边界：rmwBotEntry 必须作用于当前命令所属 Bot。mock 不能忽略 appId 只改
  // 共享配置，否则「命令把模式写到错误 Bot」的生产变异在本套件里永远绿（R2 阻断 2）。
  if (appId !== APP) {
    throw new Error(`mockRmwBotEntry: unexpected appId ${String(appId)} (expected ${APP})`);
  }
  const out = mutate(state.botConfig);
  return { ok: true as const, result: out.result };
});
vi.mock('../src/services/config-store.js', () => ({
  rmwBotEntry: (...a: any[]) => mockRmwBotEntry(...a),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { tryHandleMentionModeCommand } from '../src/im/lark/mention-mode-command.js';
import { tryHandleReplyModeCommand } from '../src/im/lark/reply-mode-command.js';
import { resolveGroupMentionMode } from '../src/services/chat-reply-mode-store.js';

const USER = 'ou_user';

// mockReturnValue 在 describe 间会保留，统一复位为「非会话群」，避免用例间泄漏。
beforeEach(() => {
  mockIsSessionGroup.mockReturnValue(false);
});

function msg(text: string, chatType: 'group' | 'p2p' = 'group') {
  return {
    chat_id: chatType === 'p2p' ? 'oc_dm' : 'oc_group',
    message_id: 'om_1',
    chat_type: chatType,
    content: JSON.stringify({ text }),
    mentions: [],
  };
}

function lastReply(): string | undefined {
  const calls = mockReplyMessage.mock.calls;
  return calls.length ? calls[calls.length - 1][2] : undefined;
}

describe('tryHandleMentionModeCommand — regular groups', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.botConfig = { larkAppId: APP };
    mockGetBot.mockImplementation(() => ({ config: state.botConfig, botOpenId: 'ou_bot' }));
    mockIsBotMentioned.mockReturnValue(true);
    mockCanOperate.mockReturnValue(true);
    mockGetChatMode.mockResolvedValue('group');
  });

  it('not a /mention-mode message → returns false (lets dispatch continue)', async () => {
    const handled = await tryHandleMentionModeCommand(APP, msg('hello'), USER, true);
    expect(handled).toBe(false);
  });

  it.each(['always', 'topic', 'never', 'ambient'] as const)(
    '`/mention-mode %s` (owner) → persists mention mode + updated',
    async (mode) => {
      const handled = await tryHandleMentionModeCommand(APP, msg(`/mention-mode ${mode}`), USER, true);
      expect(handled).toBe(true);
      expect(mockRmwBotEntry).toHaveBeenCalledTimes(1);
      expect(mockRmwBotEntry).toHaveBeenCalledWith(APP, expect.any(Function));
      expect(resolveGroupMentionMode(state.botConfig as any, 'oc_group')).toBe(mode);
      expect(lastReply()).toBe('cmd.mention_mode.updated');
    },
  );

  it('`/mention-mode bogus` → usage, no write', async () => {
    const handled = await tryHandleMentionModeCommand(APP, msg('/mention-mode bogus'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.mention_mode.usage');
  });

  it('`/mention-mode` status (canTalk) → status, no write', async () => {
    const handled = await tryHandleMentionModeCommand(APP, msg('/mention-mode'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.mention_mode.status');
  });

  it('set by non-owner → owner_only, no write', async () => {
    mockCanOperate.mockReturnValue(false);
    const handled = await tryHandleMentionModeCommand(APP, msg('/mention-mode never'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.mention_mode.owner_only');
  });

  it('without @mention → silently owned by the @mentioned bot only (no write, no reply)', async () => {
    mockIsBotMentioned.mockReturnValue(false);
    const handled = await tryHandleMentionModeCommand(APP, msg('/mention-mode never'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(mockReplyMessage).not.toHaveBeenCalled();
  });

  it('p2p DM → unsupported, no write', async () => {
    const handled = await tryHandleMentionModeCommand(APP, msg('/mention-mode never', 'p2p'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.mention_mode.unsupported');
  });

  it('topic group (getChatMode=topic) → persists mention mode + updated', async () => {
    mockGetChatMode.mockResolvedValue('topic');
    const handled = await tryHandleMentionModeCommand(APP, msg('/mention-mode ambient'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).toHaveBeenCalledTimes(1);
    expect(resolveGroupMentionMode(state.botConfig as any, 'oc_group')).toBe('ambient');
    expect(lastReply()).toBe('cmd.mention_mode.updated');
  });

  it('topic group status (canTalk) → status, no write', async () => {
    mockGetChatMode.mockResolvedValue('topic');
    const handled = await tryHandleMentionModeCommand(APP, msg('/mention-mode'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.mention_mode.status');
  });

  it('topic group managed by /group (session group) → session-group rejection, no write', async () => {
    mockGetChatMode.mockResolvedValue('topic');
    mockIsSessionGroup.mockReturnValue(true);
    const handled = await tryHandleMentionModeCommand(APP, msg('/mention-mode never'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('sg.cmd_unsupported');
  });
});

describe('tryHandleReplyModeCommand — DM (p2p) session mode', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.botConfig = { larkAppId: APP, p2pMode: undefined };
    mockGetBot.mockImplementation(() => ({ config: state.botConfig, botOpenId: 'ou_bot' }));
    mockIsBotMentioned.mockReturnValue(true);
    mockCanOperate.mockReturnValue(true);
    mockGetChatMode.mockResolvedValue('group');
  });

  it('not a /reply-mode message → returns false (lets dispatch continue)', async () => {
    const handled = await tryHandleReplyModeCommand(APP, msg('hello', 'p2p'), USER, true);
    expect(handled).toBe(false);
  });

  it('DM `/reply-mode chat` (owner) → clears p2pMode to default (null) + dm_updated', async () => {
    const handled = await tryHandleReplyModeCommand(APP, msg('/reply-mode chat', 'p2p'), USER, true);
    expect(handled).toBe(true);
    expect(mockApplyConfigField).toHaveBeenCalledWith(APP, expect.objectContaining({ key: 'p2pMode' }), null);
    expect(lastReply()).toBe('cmd.reply_mode.dm_updated');
  });

  it('DM `/reply-mode topic` (owner) → applyConfigField p2pMode=thread + dm_updated', async () => {
    await tryHandleReplyModeCommand(APP, msg('/reply-mode topic', 'p2p'), USER, true);
    expect(mockApplyConfigField).toHaveBeenCalledWith(APP, expect.objectContaining({ key: 'p2pMode' }), 'thread');
    expect(lastReply()).toBe('cmd.reply_mode.dm_updated');
  });

  it('DM `/reply-mode shared` → rejected (shared unsupported in DM), no write', async () => {
    await tryHandleReplyModeCommand(APP, msg('/reply-mode shared', 'p2p'), USER, true);
    expect(mockApplyConfigField).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.dm_shared_unsupported');
  });

  it('DM `/reply-mode chat-topic` → rejected (group-only, like shared), no silent no-op', async () => {
    await tryHandleReplyModeCommand(APP, msg('/reply-mode chat-topic', 'p2p'), USER, true);
    expect(mockApplyConfigField).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.dm_shared_unsupported');
  });

  it('DM `/reply-mode` status (canTalk) → dm_status, no write, no @ required', async () => {
    mockIsBotMentioned.mockReturnValue(false);
    state.botConfig = { larkAppId: APP, p2pMode: 'chat' };
    const handled = await tryHandleReplyModeCommand(APP, msg('/reply-mode', 'p2p'), USER, true);
    expect(handled).toBe(true);
    expect(mockApplyConfigField).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.dm_status');
  });

  it('DM set by non-owner → owner_only, no write', async () => {
    mockCanOperate.mockReturnValue(false);
    await tryHandleReplyModeCommand(APP, msg('/reply-mode chat', 'p2p'), USER, true);
    expect(mockApplyConfigField).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.owner_only');
  });
});

describe('tryHandleReplyModeCommand — group (tri-state incl. shared)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.botConfig = { larkAppId: APP };
    mockGetBot.mockImplementation(() => ({ config: state.botConfig, botOpenId: 'ou_bot' }));
    mockIsBotMentioned.mockReturnValue(true);
    mockCanOperate.mockReturnValue(true);
    mockGetChatMode.mockResolvedValue('group');
    mockGetChatModeStrict.mockResolvedValue('group');
  });

  it('group `/reply-mode topic` (owner) → persists shared + updated', async () => {
    const handled = await tryHandleReplyModeCommand(APP, msg('/reply-mode topic', 'group'), USER, true);
    expect(handled).toBe(true);
    expect(state.botConfig.chatReplyModes?.oc_group).toBe('shared');
    expect(mockApplyConfigField).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.updated');
    expect(mockRmwBotEntry).toHaveBeenCalledWith(APP, expect.any(Function));
  });

  it('group `/reply-mode shared` remains a compatibility alias for topic/shared semantics', async () => {
    const handled = await tryHandleReplyModeCommand(APP, msg('/reply-mode shared', 'group'), USER, true);
    expect(handled).toBe(true);
    expect(state.botConfig.chatReplyModes?.oc_group).toBe('shared');
    expect(mockApplyConfigField).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.updated');
    expect(mockRmwBotEntry).toHaveBeenCalledWith(APP, expect.any(Function));
  });

  it('group `/reply-mode new-topic` is the explicit independent-session mode', async () => {
    const handled = await tryHandleReplyModeCommand(APP, msg('/reply-mode new-topic', 'group'), USER, true);
    expect(handled).toBe(true);
    expect(state.botConfig.chatReplyModes?.oc_group).toBe('new-topic');
    expect(lastReply()).toBe('cmd.reply_mode.updated');
    expect(mockRmwBotEntry).toHaveBeenCalledWith(APP, expect.any(Function));
  });

  it('group `/reply-mode chat-topic` sets the hybrid flat-top/per-native-topic mode', async () => {
    const handled = await tryHandleReplyModeCommand(APP, msg('/reply-mode chat-topic', 'group'), USER, true);
    expect(handled).toBe(true);
    expect(state.botConfig.chatReplyModes?.oc_group).toBe('chat-topic');
    expect(lastReply()).toBe('cmd.reply_mode.updated');
    expect(mockRmwBotEntry).toHaveBeenCalledWith(APP, expect.any(Function));
  });

  it('group without @mention → silently owned by the @mentioned bot only', async () => {
    mockIsBotMentioned.mockReturnValue(false);
    const handled = await tryHandleReplyModeCommand(APP, msg('/reply-mode shared', 'group'), USER, true);
    expect(handled).toBe(true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
  });

  it('status shows the source: inherited bot default vs group override', async () => {
    await tryHandleReplyModeCommand(APP, msg('/reply-mode', 'group'), USER, true);
    expect(lastReply()).toBe('cmd.reply_mode.status_inherited');
    state.botConfig.chatReplyModes = { oc_group: 'new-topic' };
    await tryHandleReplyModeCommand(APP, msg('/reply-mode status', 'group'), USER, true);
    expect(lastReply()).toBe('cmd.reply_mode.status_override');
    expect(mockGetChatModeStrict).not.toHaveBeenCalled();
  });

  it('status without canTalk stays silent', async () => {
    await tryHandleReplyModeCommand(APP, msg('/reply-mode status', 'group'), USER, false);
    expect(mockReplyMessage).not.toHaveBeenCalled();
  });

  it('`/reply-mode inherit` (owner) clears the override without any topology gate', async () => {
    state.botConfig.chatReplyModes = { oc_group: 'shared' };
    await tryHandleReplyModeCommand(APP, msg('/reply-mode inherit', 'group'), USER, true);
    expect(state.botConfig.chatReplyModes).toBeUndefined();
    expect(mockGetChatModeStrict).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.inherited');
    expect(mockRmwBotEntry).toHaveBeenCalledWith(APP, expect.any(Function));
  });

  it('`/reply-mode inherit` still clears a dormant override after the chat became a topic group', async () => {
    state.botConfig.chatReplyModes = { oc_group: 'chat' };
    mockGetChatMode.mockResolvedValue('topic');
    mockGetChatModeStrict.mockResolvedValue('topic');
    await tryHandleReplyModeCommand(APP, msg('/reply-mode inherit', 'group'), USER, true);
    expect(state.botConfig.chatReplyModes).toBeUndefined();
    expect(lastReply()).toBe('cmd.reply_mode.inherited');
    expect(mockRmwBotEntry).toHaveBeenCalledWith(APP, expect.any(Function));
  });

  it('`/reply-mode inherit` aliases (default/reset) and idempotent clear', async () => {
    await tryHandleReplyModeCommand(APP, msg('/reply-mode default', 'group'), USER, true);
    expect(lastReply()).toBe('cmd.reply_mode.already_inherited');
    await tryHandleReplyModeCommand(APP, msg('/reply-mode reset', 'group'), USER, true);
    expect(mockRmwBotEntry).toHaveBeenCalledTimes(2);
    expect(mockRmwBotEntry.mock.calls.every(call => call[0] === APP)).toBe(true);
  });

  it('`/reply-mode inherit` by non-owner → owner_only, no clear', async () => {
    state.botConfig.chatReplyModes = { oc_group: 'chat' };
    mockCanOperate.mockReturnValue(false);
    await tryHandleReplyModeCommand(APP, msg('/reply-mode inherit', 'group'), USER, true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.owner_only');
  });

  it('setting a new mode fails closed when the topology cannot be confirmed', async () => {
    mockGetChatModeStrict.mockResolvedValue('unknown');
    await tryHandleReplyModeCommand(APP, msg('/reply-mode chat', 'group'), USER, true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.chat_mode_unconfirmed');
  });

  it('setting a new mode in a topic group is rejected', async () => {
    mockGetChatModeStrict.mockResolvedValue('topic');
    await tryHandleReplyModeCommand(APP, msg('/reply-mode new-topic', 'group'), USER, true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.unsupported');
  });

  it('DM `/reply-mode inherit` → dm_usage (DMs have no per-chat override)', async () => {
    await tryHandleReplyModeCommand(APP, msg('/reply-mode inherit', 'p2p'), USER, true);
    expect(mockRmwBotEntry).not.toHaveBeenCalled();
    expect(mockApplyConfigField).not.toHaveBeenCalled();
    expect(lastReply()).toBe('cmd.reply_mode.dm_usage');
  });
});
