import { describe, expect, it, vi } from 'vitest';
import { handleBotMenuClick, selectPrivateChatMenuTarget, type BotMenuClickEvent, type BotMenuPrivateChat, type BotMenuRuntime } from '../src/im/lark/bot-menu.js';
import { privateChatMenuEventKey } from '../src/core/private-chat-menu.js';
import { t } from '../src/i18n/index.js';

const activeChat: BotMenuPrivateChat = {
  chatId: 'oc_private_chat',
  anchor: 'oc_private_chat',
  activeSessionId: 'session-1',
  scope: 'chat',
};

const noSessionChat: BotMenuPrivateChat = {
  chatId: 'oc_private_chat',
  anchor: 'oc_private_chat',
  scope: 'chat',
};

function eventFor(command: string, patch: Partial<BotMenuClickEvent> = {}): BotMenuClickEvent {
  return {
    eventKey: privateChatMenuEventKey(command),
    operatorOpenId: 'ou_operator',
    operatorUnionId: 'on_operator',
    eventId: 'evt-1',
    ...patch,
  };
}

function makeRuntime(overrides: Partial<BotMenuRuntime> = {}) {
  const runtime: BotMenuRuntime = {
    locale: 'zh',
    resolveUnionId: vi.fn(async () => 'on_resolved'),
    isTalkAllowed: vi.fn(() => true),
    resolvePrivateChat: vi.fn(async () => activeChat),
    effectiveCliId: vi.fn(() => 'claude-code'),
    cliDisplayName: vi.fn((cliId: string | undefined) => cliId ?? 'unknown-cli'),
    canRunCommand: vi.fn(() => true),
    reply: vi.fn(async () => {}),
    execute: vi.fn(async () => {}),
    warn: vi.fn(),
    ...overrides,
  };
  return runtime;
}

describe('handleBotMenuClick', () => {
  it('silently ignores clicks from operators outside the p2p talk policy', async () => {
    const runtime = makeRuntime({ isTalkAllowed: vi.fn(() => false) });
    await handleBotMenuClick(eventFor('/status'), runtime);
    expect(runtime.isTalkAllowed).toHaveBeenCalledWith('ou_operator', 'on_operator', activeChat.chatId);
    expect(runtime.reply).not.toHaveBeenCalled();
    expect(runtime.execute).not.toHaveBeenCalled();
    expect(runtime.warn).toHaveBeenCalled();
  });

  it('resolves union_id when the menu event omits it before evaluating access', async () => {
    const runtime = makeRuntime();
    await handleBotMenuClick(eventFor('/status', { operatorUnionId: undefined }), runtime);
    expect(runtime.resolveUnionId).toHaveBeenCalledWith('ou_operator');
    expect(runtime.isTalkAllowed).toHaveBeenCalledWith('ou_operator', 'on_resolved', activeChat.chatId);
  });

  it('executes sessionless commands without an active session or known chat', async () => {
    const runtime = makeRuntime({ resolvePrivateChat: vi.fn(async () => undefined) });
    await handleBotMenuClick(eventFor('/help'), runtime);
    expect(runtime.canRunCommand).toHaveBeenCalledWith('/help', 'ou_operator', 'on_operator', undefined);
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: '/help',
      openId: 'ou_operator',
      context: 'new-topic',
      chat: undefined,
    }));
    expect(runtime.reply).not.toHaveBeenCalled();
  });

  it('guides session-bound commands when no active session exists', async () => {
    const runtime = makeRuntime({ resolvePrivateChat: vi.fn(async () => noSessionChat) });
    await handleBotMenuClick(eventFor('/status'), runtime);
    expect(runtime.reply).toHaveBeenCalledWith(expect.objectContaining({
      chat: noSessionChat,
      content: t('daemon.cmd_requires_session', { cmd: '/status' }, 'zh'),
    }));
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('executes session-bound commands in the active session context', async () => {
    const runtime = makeRuntime();
    await handleBotMenuClick(eventFor('/status'), runtime);
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: '/status',
      chat: activeChat,
      context: 'thread',
    }));
  });

  it('replies with the standard denial when command permission fails', async () => {
    const runtime = makeRuntime({ canRunCommand: vi.fn(() => false) });
    await handleBotMenuClick(eventFor('/status'), runtime);
    expect(runtime.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: t('daemon.cmd_allowed_users_only', { cmd: '/status' }, 'zh'),
    }));
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('leaves handler-owned operator gates for special commands', async () => {
    const runtime = makeRuntime({ canRunCommand: vi.fn(() => false) });
    await handleBotMenuClick(eventFor('/card'), runtime);
    expect(runtime.canRunCommand).not.toHaveBeenCalled();
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({ command: '/card' }));
  });

  it('rejects CLI-scoped commands on an unsupported CLI instead of forwarding them', async () => {
    const runtime = makeRuntime({
      effectiveCliId: vi.fn(() => 'claude-code'),
      cliDisplayName: vi.fn(() => 'Claude Code'),
    });
    await handleBotMenuClick(eventFor('/effort'), runtime);
    expect(runtime.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: t('private_chat_menu.cli_unsupported', { cli: 'Claude Code', cmd: '/effort' }, 'zh'),
    }));
    expect(runtime.execute).not.toHaveBeenCalled();

    const codexRuntime = makeRuntime({
      effectiveCliId: vi.fn(() => 'codex'),
      cliDisplayName: vi.fn(() => 'Codex'),
    });
    await handleBotMenuClick(eventFor('/effort'), codexRuntime);
    expect(codexRuntime.execute).toHaveBeenCalledWith(expect.objectContaining({ command: '/effort' }));
  });

  it('guides commands that need literal arguments instead of dispatching them', async () => {
    const queueRuntime = makeRuntime({ effectiveCliId: vi.fn(() => 'codex-app') });
    await handleBotMenuClick(eventFor('/queue'), queueRuntime);
    expect(queueRuntime.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: t('cmd.queue.usage', undefined, 'zh'),
    }));
    expect(queueRuntime.execute).not.toHaveBeenCalled();

    const btwRuntime = makeRuntime({ effectiveCliId: vi.fn(() => 'codex-app') });
    await handleBotMenuClick(eventFor('/btw'), btwRuntime);
    expect(btwRuntime.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: t('daemon.codex_app_btw_usage', undefined, 'zh'),
    }));
    expect(btwRuntime.execute).not.toHaveBeenCalled();
  });

  it('guides /btw on Claude Code and other supported CLIs instead of reporting unsupported', async () => {
    for (const cliId of ['claude-code', 'codex', 'antigravity', 'codex-app']) {
      const runtime = makeRuntime({ effectiveCliId: vi.fn(() => cliId) });
      await handleBotMenuClick(eventFor('/btw'), runtime);
      expect(runtime.reply).toHaveBeenCalledWith(expect.objectContaining({
        content: t('daemon.codex_app_btw_usage', undefined, 'zh'),
      }));
      expect(runtime.execute).not.toHaveBeenCalled();
    }

    const grokRuntime = makeRuntime({
      effectiveCliId: vi.fn(() => 'grok'),
      cliDisplayName: vi.fn(() => 'Grok'),
    });
    await handleBotMenuClick(eventFor('/btw'), grokRuntime);
    expect(grokRuntime.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: t('private_chat_menu.cli_unsupported', { cli: 'Grok', cmd: '/btw' }, 'zh'),
    }));
    expect(grokRuntime.execute).not.toHaveBeenCalled();
  });

  it('executes /close directly in the active private-chat session', async () => {
    const runtime = makeRuntime();
    await handleBotMenuClick(eventFor('/close'), runtime);
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: '/close',
      chat: activeChat,
      context: 'thread',
    }));
    expect(runtime.reply).not.toHaveBeenCalled();
  });

  it('requires typed confirmation for /restart', async () => {
    const runtime = makeRuntime();
    await handleBotMenuClick(eventFor('/restart'), runtime);
    expect(runtime.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: t('private_chat_menu.confirm_in_chat', { cmd: '/restart' }, 'zh'),
    }));
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('keeps the typed /close guide under durable-primary coordination', async () => {
    const runtime = makeRuntime({ coordinationPrimary: true });
    await handleBotMenuClick(eventFor('/close'), runtime);
    expect(runtime.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: t('private_chat_menu.confirm_in_chat', { cmd: '/close' }, 'zh'),
    }));
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it('does not run /resume against an active session but allows it without one', async () => {
    const activeRuntime = makeRuntime();
    await handleBotMenuClick(eventFor('/resume'), activeRuntime);
    expect(activeRuntime.reply).toHaveBeenCalledWith(expect.objectContaining({
      content: t('private_chat_menu.resume_active', { cmd: '/resume' }, 'zh'),
    }));
    expect(activeRuntime.execute).not.toHaveBeenCalled();

    const emptyRuntime = makeRuntime({ resolvePrivateChat: vi.fn(async () => undefined) });
    await handleBotMenuClick(eventFor('/resume'), emptyRuntime);
    expect(emptyRuntime.execute).toHaveBeenCalledWith(expect.objectContaining({
      command: '/resume',
      context: 'new-topic',
    }));
  });

  it('logs unknown event keys and falls back to /help', async () => {
    const runtime = makeRuntime({ resolvePrivateChat: vi.fn(async () => undefined) });
    await handleBotMenuClick(eventFor('/status', { eventKey: 'botmux.menu.v1.removed' }), runtime);
    expect(runtime.warn).toHaveBeenCalledWith(expect.stringContaining('unknown event_key'));
    expect(runtime.execute).toHaveBeenCalledWith(expect.objectContaining({ command: '/help' }));
  });
});

describe('selectPrivateChatMenuTarget', () => {
  it('prefers an active flat chat-scope p2p session owned by the operator', () => {
    const target = selectPrivateChatMenuTarget({
      larkAppId: 'app-1',
      openId: 'ou_operator',
      activeSessions: [
        {
          larkAppId: 'app-1', chatId: 'oc_thread_chat', chatType: 'p2p', scope: 'thread',
          lastMessageAt: 900, anchor: 'om_root', activeSessionId: 'sess-thread',
          ownerOpenId: 'ou_operator', status: 'active',
        },
        {
          larkAppId: 'app-1', chatId: 'oc_flat_chat', chatType: 'p2p', scope: 'chat',
          lastMessageAt: 100, anchor: 'oc_flat_chat', activeSessionId: 'sess-chat',
          ownerOpenId: 'ou_operator', status: 'active',
        },
      ],
    });
    expect(target).toEqual({
      chatId: 'oc_flat_chat',
      anchor: 'oc_flat_chat',
      activeSessionId: 'sess-chat',
      scope: 'chat',
    });
  });

  it('prefers the most recent active session within the same scope and rejects unrelated rows', () => {
    const target = selectPrivateChatMenuTarget({
      larkAppId: 'app-1',
      openId: 'ou_operator',
      activeSessions: [
        {
          larkAppId: 'app-1', chatId: 'oc_old', chatType: 'p2p', scope: 'thread',
          lastMessageAt: 100, anchor: 'om_old', activeSessionId: 'sess-old',
          ownerOpenId: 'ou_operator', status: 'active',
        },
        {
          larkAppId: 'app-1', chatId: 'oc_new', chatType: 'p2p', scope: 'thread',
          lastMessageAt: 500, anchor: 'om_new', activeSessionId: 'sess-new',
          ownerOpenId: 'ou_operator', status: 'active',
        },
        {
          larkAppId: 'app-1', chatId: 'oc_other_owner', chatType: 'p2p', scope: 'chat',
          lastMessageAt: 999, anchor: 'oc_other_owner', activeSessionId: 'sess-other',
          ownerOpenId: 'ou_other', status: 'active',
        },
        {
          larkAppId: 'app-1', chatId: 'oc_group', chatType: 'group', scope: 'chat',
          lastMessageAt: 999, anchor: 'oc_group', activeSessionId: 'sess-group',
          ownerOpenId: 'ou_operator', status: 'active',
        },
        {
          larkAppId: 'app-2', chatId: 'oc_other_app', chatType: 'p2p', scope: 'chat',
          lastMessageAt: 999, anchor: 'oc_other_app', activeSessionId: 'sess-app2',
          ownerOpenId: 'ou_operator', status: 'active',
        },
        {
          larkAppId: 'app-1', chatId: 'oc_closed', chatType: 'p2p', scope: 'chat',
          lastMessageAt: 999, anchor: 'oc_closed', activeSessionId: 'sess-closed',
          ownerOpenId: 'ou_operator', status: 'closed',
        },
      ],
    });
    expect(target).toEqual({
      chatId: 'oc_new',
      anchor: 'om_new',
      activeSessionId: 'sess-new',
      scope: 'thread',
    });
  });

  it('falls back to the newest persisted p2p chat owned by the operator when no active session exists', () => {
    const target = selectPrivateChatMenuTarget({
      larkAppId: 'app-1',
      openId: 'ou_operator',
      activeSessions: [],
      storedSessions: [
        {
          larkAppId: 'app-1', chatId: 'oc_older', chatType: 'p2p', scope: 'chat',
          ownerOpenId: 'ou_operator', lastMessageAt: '2026-01-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          larkAppId: 'app-1', chatId: 'oc_newer', chatType: 'p2p', scope: 'chat',
          creatorOpenId: 'ou_operator', lastMessageAt: '2026-02-01T00:00:00.000Z', createdAt: '2026-01-01T00:00:00.000Z',
        },
        {
          larkAppId: 'app-1', chatId: 'oc_not_owned', chatType: 'p2p', scope: 'chat',
          ownerOpenId: 'ou_other', lastMessageAt: '2026-03-01T00:00:00.000Z',
        },
      ],
    });
    expect(target).toEqual({ chatId: 'oc_newer', anchor: 'oc_newer', scope: 'chat' });
  });

  it('uses the persisted thread root as the anchor for thread-scope sessions', () => {
    const target = selectPrivateChatMenuTarget({
      larkAppId: 'app-1',
      openId: 'ou_operator',
      activeSessions: [],
      storedSessions: [{
        larkAppId: 'app-1',
        chatId: 'oc_thread',
        chatType: 'p2p',
        scope: 'thread',
        rootMessageId: 'om_thread_root',
        ownerOpenId: 'ou_operator',
        lastMessageAt: '2026-02-01T00:00:00.000Z',
      }],
    });
    expect(target).toEqual({
      chatId: 'oc_thread',
      anchor: 'om_thread_root',
      scope: 'thread',
    });
  });

  it('returns undefined when only legacy lastCaller rows match with an explicit owner', () => {
    const target = selectPrivateChatMenuTarget({
      larkAppId: 'app-1',
      openId: 'ou_operator',
      activeSessions: [],
      storedSessions: [{
        larkAppId: 'app-1', chatId: 'oc_legacy', chatType: 'p2p',
        ownerOpenId: 'ou_other', lastCallerOpenId: 'ou_operator', lastMessageAt: '2026-02-01T00:00:00.000Z',
      }],
    });
    expect(target).toBeUndefined();
  });
});
