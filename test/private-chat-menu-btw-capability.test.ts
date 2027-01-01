import { describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import {
  privateChatMenuBtwSessionSupported,
  privateChatMenuEventKey,
  type PrivateChatMenuBtwSessionContext,
} from '../src/core/private-chat-menu.js';
import {
  handleBotMenuClick,
  type BotMenuClickEvent,
  type BotMenuExecutionInput,
  type BotMenuRuntime,
} from '../src/im/lark/bot-menu.js';
import { classifySlash } from '../src/core/command-router.js';
import { PASSTHROUGH_COMMANDS } from '../src/core/passthrough-commands.js';
import { rawCommandWriteOptionsFor } from '../src/core/raw-command-write-options.js';
import { writeRawCommandLine } from '../src/core/raw-command-writer.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { t } from '../src/i18n/index.js';

const terminalContext: PrivateChatMenuBtwSessionContext = {
  antigravityTransport: 'terminal',
  privateReply: false,
};

function makeSession(
  cliId: string,
  patch: {
    session?: Record<string, unknown>;
    initConfig?: Record<string, unknown>;
    adoptedFrom?: string;
  } = {},
): DaemonSession {
  return {
    session: {
      sessionId: 'session-1',
      cliId,
      backendType: 'hc',
      rootMessageId: 'om_root',
      ...patch.session,
    },
    initConfig: {
      backendType: 'hc',
      ...patch.initConfig,
    },
    ...(patch.adoptedFrom ? { adoptedFrom: patch.adoptedFrom } : {}),
  } as unknown as DaemonSession;
}

function menuRuntime(
  ds: DaemonSession,
  context: PrivateChatMenuBtwSessionContext,
  replies: string[],
  executed: BotMenuExecutionInput[],
): BotMenuRuntime {
  const cliId = ds.session.cliLaunchSnapshot?.cliId ?? ds.session.cliId;
  return {
    locale: 'en',
    isTalkAllowed: () => true,
    resolvePrivateChat: async () => ({
      chatId: 'oc_private', anchor: 'oc_private', activeSessionId: 'session-1', scope: 'chat',
    }),
    effectiveCliId: () => cliId,
    btwSessionSupported: () => privateChatMenuBtwSessionSupported(ds, context),
    cliDisplayName: () => cliId ?? 'unknown',
    canRunCommand: () => true,
    reply: async ({ content }) => { replies.push(content); },
    execute: async input => { executed.push(input); },
  };
}

const btwEvent: BotMenuClickEvent = {
  eventKey: privateChatMenuEventKey('/btw'), operatorOpenId: 'ou_operator', eventId: 'evt-btw',
};
const unsupported = (cliId: string) => t('private_chat_menu.cli_unsupported', { cli: cliId, cmd: '/btw' }, 'en');
const usage = t('daemon.codex_app_btw_usage', undefined, 'en');

describe('private chat /btw active-session capability', () => {
  it.each(['claude-code', 'codex', 'antigravity', 'codex-app'])(
    'guides local interactive %s sessions', cliId => {
      expect(privateChatMenuBtwSessionSupported(makeSession(cliId), terminalContext)).toBe(true);
    },
  );

  it('keeps local adopted raw-passthrough sessions but rejects adopted daemon-owned flows', () => {
    for (const cliId of ['claude-code', 'codex']) {
      expect(privateChatMenuBtwSessionSupported(
        makeSession(cliId, { initConfig: { adoptMode: true } }), terminalContext,
      )).toBe(true);
    }
    for (const cliId of ['antigravity', 'codex-app']) {
      expect(privateChatMenuBtwSessionSupported(
        makeSession(cliId, { adoptedFrom: 'external-pane' }), terminalContext,
      )).toBe(false);
    }
  });

  it('keeps adopted Codex when the bot RPC preference is retained', () => {
    expect(privateChatMenuBtwSessionSupported(
      makeSession('codex', { initConfig: { adoptMode: true, codexRpcInput: true } }),
      terminalContext,
    )).toBe(true);
  });

  it('rejects every remote backend before considering CLI-specific support', () => {
    for (const backendType of ['riff', 'mojo', 'remote-runner']) {
      for (const cliId of ['claude-code', 'codex', 'antigravity', 'codex-app']) {
        expect(privateChatMenuBtwSessionSupported(
          makeSession(cliId, { initConfig: { backendType } }), terminalContext,
        )).toBe(false);
      }
    }
  });

  it('matches the persistent Codex App and Antigravity execution refusals', () => {
    expect(privateChatMenuBtwSessionSupported(
      makeSession('codex-app', { session: { principalLane: 'lane-1' } }), terminalContext,
    )).toBe(false);
    expect(privateChatMenuBtwSessionSupported(
      makeSession('codex-app', { session: { messageListenerRun: { replyMode: 'none' } } }), terminalContext,
    )).toBe(false);
    expect(privateChatMenuBtwSessionSupported(
      makeSession('codex-app'), { ...terminalContext, privateReply: true },
    )).toBe(false);
    expect(privateChatMenuBtwSessionSupported(
      makeSession('antigravity', { initConfig: { sandbox: 'scratch' } }), terminalContext,
    )).toBe(false);
    expect(privateChatMenuBtwSessionSupported(
      makeSession('antigravity', { session: { principalLane: 'lane-1' } }), terminalContext,
    )).toBe(false);
    expect(privateChatMenuBtwSessionSupported(
      makeSession('antigravity'), { ...terminalContext, privateReply: true },
    )).toBe(false);
  });

  it('fails closed on Codex RPC before guiding the user to a viewer-pane raw write', async () => {
    const ds = makeSession('codex', { initConfig: { codexRpcInput: true } });
    const replies: string[] = [];
    const executed: BotMenuExecutionInput[] = [];
    await handleBotMenuClick(btwEvent, menuRuntime(ds, terminalContext, replies, executed));
    expect(replies).toEqual([unsupported('codex')]);
    expect(executed).toEqual([]);

    // The typed command's existing downstream route is raw passthrough, not RPC.
    expect(classifySlash({
      text: '/btw question', cliId: 'codex', context: 'thread', phase: 'running',
      passthrough: PASSTHROUGH_COMMANDS, coldStartPassthrough: new Set(), senderIsBot: false,
      acceptSlashFromBots: true, cascadeCapable: false, hasAttachments: false,
    })).toMatchObject({ kind: 'passthrough', cmd: '/btw', delivery: 'to_session' });
    const writes: string[] = [];
    let rpcCalls = 0;
    const backend = { write(data: string) { writes.push(data); return true; } };
    const scope: Record<string, unknown> = {
      backend,
      cliAdapter: { id: 'codex', runnerFramedInput: false },
      lastInitConfig: { cliId: 'codex', codexRpcInput: true },
      codexRpcEngine: { sendTurn: async () => { rpcCalls += 1; } },
      effectiveBackendType: 'hc',
      cliSpawnGeneration: 1,
      cliLifetimeNonce: 1,
      webTerminalInputWireDirty: () => false,
      rawCommandWriteOptionsFor: (adapter: unknown, id: unknown, content: unknown) => ({
        ...rawCommandWriteOptionsFor(adapter as any, id as any, content as any),
        delay: async () => {},
      }),
      writeRawCommandLine,
    };
    await loadWorkerFunction<(be: unknown, content: string) => Promise<void>>(
      'sendRawCommandLine', scope,
    )(backend, '/btw question');
    expect(writes).toEqual(['/btw question', '\r']);
    expect(rpcCalls).toBe(0);
  });

  it('fails closed on Antigravity ACP consistently with the real worker refusal', async () => {
    const ds = makeSession('antigravity', { initConfig: { env: { AGY_BOTMUX_TRANSPORT: 'acp' } } });
    const context: PrivateChatMenuBtwSessionContext = { antigravityTransport: 'acp', privateReply: false };
    const replies: string[] = [];
    const executed: BotMenuExecutionInput[] = [];
    await handleBotMenuClick(btwEvent, menuRuntime(ds, context, replies, executed));
    expect(replies).toEqual([unsupported('antigravity')]);
    expect(executed).toEqual([]);

    const sent: unknown[] = [];
    const backend = {};
    const scope: Record<string, unknown> = {
      backend,
      cliLifetimeNonce: 1,
      lastInitConfig: { cliId: 'antigravity', env: { AGY_BOTMUX_TRANSPORT: 'acp' } },
      cliAdapter: { runnerFramedInput: true },
      effectiveBackendType: 'hc',
      isRemoteBackendType: () => false,
      cliRestartInProgress: false,
      nativeSessionForkPending: () => false,
      inputDeliveryObservedCliSessionId: 'native-1',
      send: (msg: unknown) => { sent.push(msg); },
    };
    await loadWorkerFunction<(msg: unknown) => Promise<void>>('handleAntigravitySideQuestion', scope)({
      type: 'antigravity_btw', messageId: 'om_side', question: 'question', nativeSessionId: 'native-1',
    });
    expect(sent).toEqual([{
      type: 'antigravity_btw_result', messageId: 'om_side', question: 'question', reason: 'unavailable',
    }]);
  });

  it('keeps the usage guide for a supported local active session', async () => {
    const replies: string[] = [];
    const executed: BotMenuExecutionInput[] = [];
    const warn = vi.fn();
    const runtime = {
      ...menuRuntime(makeSession('claude-code'), terminalContext, replies, executed),
      warn,
    };
    await handleBotMenuClick(btwEvent, runtime);
    expect(replies).toEqual([usage]);
    expect(executed).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
