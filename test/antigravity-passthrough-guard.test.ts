import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import { __testOnly_deliverPassthroughToExistingSession as deliverPassthrough } from '../src/daemon.js';
import {
  classifyBlockedPassthroughCommand,
  classifyPassthroughRequiresArgs,
  formatBlockedPassthroughReply,
  resolvePassthroughCommands,
} from '../src/core/command-handler.js';
import { classifySlash } from '../src/core/command-router.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';
import * as sessionStore from '../src/services/session-store.js';

const APP_ID = 'app-agy-guard';

function setupBot(overrides: {
  cliId?: string;
  lang?: 'zh' | 'en';
  customPassthroughCommands?: string[];
  disabledPassthroughCommands?: string[];
} = {}) {
  __testOnly_resetBotRegistry();
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret-fixture',
    cliId: (overrides.cliId ?? 'antigravity') as any,
    lang: overrides.lang ?? 'zh',
    customPassthroughCommands: overrides.customPassthroughCommands,
    disabledPassthroughCommands: overrides.disabledPassthroughCommands,
  });
  const bot = getBot(APP_ID);
  const replySpy = vi.fn(async () => ({ code: 0, data: { message_id: 'om_reply' } }));
  (bot.client as any).im = {
    v1: {
      message: {
        reply: replySpy,
        create: replySpy,
      },
    },
    message: {
      reply: replySpy,
      create: replySpy,
    },
  };
  return { bot, replySpy };
}

function liveSession(cliId: string): DaemonSession {
  const worker = Object.assign(new EventEmitter(), {
    killed: false,
    connected: true,
    exitCode: null,
    signalCode: null,
    send: vi.fn(() => true),
    kill: vi.fn(),
  }) as any;
  const ds = {
    session: {
      sessionId: `sess-${cliId}`,
      chatId: 'oc_agy',
      rootMessageId: 'om_root',
      title: 'agy-test',
      status: 'active',
      createdAt: new Date().toISOString(),
      scope: 'thread',
      chatType: 'group',
      larkAppId: APP_ID,
      ownerOpenId: 'ou_owner',
      workingDir: '/tmp',
      cliId,
    },
    worker,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: 'oc_agy',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    cliVersion: '1.5.22',
    lastMessageAt: Date.now(),
    hasHistory: true,
    workingDir: '/tmp',
    lastScreenStatus: 'idle',
  } as DaemonSession;
  setActiveSessionsRegistry(new Map([[sessionKey('om_root', ds.larkAppId), ds]]));
  return ds;
}

describe('Antigravity passthrough modal guard & bot-level disable', () => {
  beforeEach(() => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => undefined as any);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setActiveSessionsRegistry(new Map());
    __testOnly_resetBotRegistry();
  });

  it.each(['/usage', '/context', '/mcp', '/diff'])(
    'blocks unconditional Antigravity modal command %s before reaching worker PTY',
    async (cmd) => {
      const { replySpy } = setupBot({ cliId: 'antigravity', lang: 'zh' });
      const ds = liveSession('antigravity');
      const passthrough = resolvePassthroughCommands(APP_ID, 'antigravity');
      expect(passthrough.has(cmd)).toBe(false);

      // Router leaves it as unknown_slash -> daemon intercepts via classifyBlockedPassthroughCommand.
      const decision = classifySlash({
        cliId: 'antigravity',
        text: cmd,
        context: 'thread',
        phase: 'ready',
        passthrough,
        coldStartPassthrough: new Set(),
        senderIsBot: false,
        acceptSlashFromBots: true,
      });
      expect(decision).toEqual({ kind: 'forward', reason: 'unknown_slash', cmd });
      const block = classifyBlockedPassthroughCommand(cmd, APP_ID, 'antigravity');
      expect(block).toEqual({
        kind: 'excluded_by_adapter',
        cmd,
        cliId: 'antigravity',
      });
      expect(formatBlockedPassthroughReply(block!, 'zh')).toContain('/term');
      expect(formatBlockedPassthroughReply(block!, 'en')).toContain('/term');

      // Defense-in-depth: direct delivery refuses and posts a friendly notice without writing PTY.
      const delivered = deliverPassthrough(ds, cmd, cmd, 'om_root', APP_ID, {
        messageId: 'om_m1',
        replyRootId: 'om_root',
        senderOpenId: 'ou_owner',
        senderIsBot: false,
        substitute: false,
      });
      expect(delivered).toBe(false);
      expect(ds.worker!.send).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(replySpy).toHaveBeenCalledTimes(1));
      const sentContent = String((replySpy.mock.calls[0] as any[])[0]?.data?.content ?? '');
      expect(sentContent).toContain(cmd);
    },
  );

  it.each([
    ['/model', '/model gemini-3.1-pro'],
    ['/effort', '/effort high'],
    ['/plugin', '/plugin list'],
  ])(
    'blocks bare Antigravity selector command %s while allowing parameterized %s',
    async (bare, withArg) => {
      const { replySpy } = setupBot({ cliId: 'antigravity', lang: 'zh' });
      const ds = liveSession('antigravity');
      expect(classifyPassthroughRequiresArgs(bare, bare, APP_ID, 'antigravity')).toEqual({
        kind: 'requires_args',
        cmd: bare,
        cliId: 'antigravity',
      });
      expect(classifyPassthroughRequiresArgs(bare, withArg, APP_ID, 'antigravity')).toBeUndefined();

      const blocked = deliverPassthrough(ds, bare, bare, 'om_root', APP_ID, {
        messageId: 'om_bare',
        replyRootId: 'om_root',
        senderOpenId: 'ou_owner',
        senderIsBot: false,
        substitute: false,
      });
      expect(blocked).toBe(false);
      expect(ds.worker!.send).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(replySpy).toHaveBeenCalledTimes(1));

      const allowed = deliverPassthrough(ds, bare, withArg, 'om_root', APP_ID, {
        messageId: 'om_arg',
        replyRootId: 'om_root',
        senderOpenId: 'ou_owner',
        senderIsBot: false,
        substitute: false,
      });
      expect(allowed).toBe(true);
      expect(ds.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
        type: 'raw_input',
        content: withArg,
      }));
    },
  );

  it('honors frozen session CLI and bot-level disabledPassthroughCommands without regressing Claude Code', async () => {
    // Bot currently points to antigravity, but an existing frozen claude-code session
    // still allows /usage and bare /model.
    setupBot({ cliId: 'antigravity', lang: 'zh' });
    const frozenClaude = liveSession('claude-code');
    expect(resolvePassthroughCommands(APP_ID, 'claude-code').has('/usage')).toBe(true);
    expect(deliverPassthrough(frozenClaude, '/usage', '/usage', 'om_root', APP_ID, {
      messageId: 'om_claude_ok',
      replyRootId: 'om_root',
      senderOpenId: 'ou_owner',
      senderIsBot: false,
      substitute: false,
    })).toBe(true);
    expect(frozenClaude.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'raw_input',
      content: '/usage',
    }));

    // Once disabled at bot level, /usage is blocked even on the claude-code session.
    const { replySpy } = setupBot({
      cliId: 'antigravity',
      lang: 'zh',
      customPassthroughCommands: ['/usage'],
      disabledPassthroughCommands: ['/usage'],
    });
    const frozenClaude2 = liveSession('claude-code');
    expect(resolvePassthroughCommands(APP_ID, 'claude-code').has('/usage')).toBe(false);
    expect(deliverPassthrough(frozenClaude2, '/usage', '/usage', 'om_root', APP_ID, {
      messageId: 'om_claude_blocked',
      replyRootId: 'om_root',
      senderOpenId: 'ou_owner',
      senderIsBot: false,
      substitute: false,
    })).toBe(false);
    expect(frozenClaude2.worker!.send).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(replySpy).toHaveBeenCalledTimes(1));
    const sentContent = String((replySpy.mock.calls[0] as any[])[0]?.data?.content ?? '');
    expect(sentContent).toContain('disabledPassthroughCommands');
  });

  it('never intercepts CLIs with no raw passthrough surface such as riff or codex-app', () => {
    setupBot({
      cliId: 'antigravity',
      disabledPassthroughCommands: ['/usage', '/compact'],
    });
    for (const cliId of ['codex-app', 'riff', 'mira', 'mir', 'dsh', 'ebsd', 'minimax', 'atomcode']) {
      expect(resolvePassthroughCommands(APP_ID, cliId).size).toBe(0);
      expect(classifyBlockedPassthroughCommand('/usage', APP_ID, cliId)).toBeUndefined();
      expect(classifyPassthroughRequiresArgs('/model', '/model', APP_ID, cliId)).toBeUndefined();
    }
  });
});
