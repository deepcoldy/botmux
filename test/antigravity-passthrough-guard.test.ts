import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cliSupportsCompactAction } from '../src/core/passthrough-commands.js';
import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import { __testOnly_deliverPassthroughToExistingSession as deliverPassthrough } from '../src/daemon.js';
import {
  classifyBlockedPassthroughCommand,
  classifyBlockedLeadingInvocation,
  classifyPassthroughRequiresArgs,
  formatBlockedPassthroughReply,
  resolveAdapterArgRequiredPassthroughCommands,
  resolveAdapterExcludedPassthroughCommands,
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
  env?: Record<string, string>;
} = {}) {
  __testOnly_resetBotRegistry();
  registerBot({
    larkAppId: APP_ID,
    larkAppSecret: 'secret-fixture',
    cliId: (overrides.cliId ?? 'antigravity') as any,
    lang: overrides.lang ?? 'zh',
    customPassthroughCommands: overrides.customPassthroughCommands,
    disabledPassthroughCommands: overrides.disabledPassthroughCommands,
    env: overrides.env,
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

  it('blocks bare Antigravity selector command /model while allowing parameterized and card-shaped invocations', async () => {
    const { replySpy } = setupBot({ cliId: 'antigravity', lang: 'zh' });
    const ds = liveSession('antigravity');
    expect(classifyPassthroughRequiresArgs('/model', '/model', APP_ID, 'antigravity')).toEqual({
      kind: 'requires_args',
      cmd: '/model',
      cliId: 'antigravity',
    });
    expect(classifyPassthroughRequiresArgs('/model', '/model gemini-3.1-pro', APP_ID, 'antigravity')).toBeUndefined();

    const blocked = deliverPassthrough(ds, '/model', '/model', 'om_root', APP_ID, {
      messageId: 'om_bare',
      replyRootId: 'om_root',
      senderOpenId: 'ou_owner',
      senderIsBot: false,
      substitute: false,
    });
    expect(blocked).toBe(false);
    expect(ds.worker!.send).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(replySpy).toHaveBeenCalledTimes(1));

    // Reply-card model picker calls deliverPassthroughCommand(ds, '/model <slug>', …)
    // with the FULL string as both cmd and content (card-handler reply_model_pick).
    const allowed = deliverPassthrough(ds, '/model gemini-3.1-pro', '/model gemini-3.1-pro', 'om_root', APP_ID, {
      messageId: 'om_arg',
      replyRootId: 'om_root',
      senderOpenId: 'ou_owner',
      senderIsBot: false,
      substitute: false,
    });
    expect(allowed).toBe(true);
    expect(ds.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'raw_input',
      content: '/model gemini-3.1-pro',
    }));
  });

  it('guards all three bare selector commands on agy 1.5.22 authenticated PTY; parameterized forms pass', () => {
    setupBot({ cliId: 'antigravity' });
    // Real-PTY matrix on agy 1.5.22 with the authenticated fleet HOME:
    // bare /model → Switch Model, bare /effort → Set Effort, bare /plugin →
    // Plugins (all esc-close modals); `/effort high` and `/plugin list` run
    // inline. (A dummy-credential isolated HOME degrades these to unknown/hint.)
    expect(resolveAdapterArgRequiredPassthroughCommands(APP_ID, 'antigravity')).toEqual(['/model', '/effort', '/plugin']);
    for (const bare of ['/model', '/effort', '/plugin']) {
      expect(classifyPassthroughRequiresArgs(bare, bare, APP_ID, 'antigravity')).toEqual({
        kind: 'requires_args',
        cmd: bare,
        cliId: 'antigravity',
      });
      expect(classifyPassthroughRequiresArgs(bare, `${bare}   `, APP_ID, 'antigravity')).toEqual({
        kind: 'requires_args',
        cmd: bare,
        cliId: 'antigravity',
      });
    }
    expect(classifyPassthroughRequiresArgs('/model', '/model gemini-3.1-pro', APP_ID, 'antigravity')).toBeUndefined();
    expect(classifyPassthroughRequiresArgs('/effort', '/effort high', APP_ID, 'antigravity')).toBeUndefined();
    expect(classifyPassthroughRequiresArgs('/plugin', '/plugin list', APP_ID, 'antigravity')).toBeUndefined();
    // The commands themselves stay in the effective passthrough set.
    for (const cmd of ['/model', '/effort', '/plugin']) {
      expect(resolvePassthroughCommands(APP_ID, 'antigravity').has(cmd)).toBe(true);
    }
  });

  it('denies the whole /model family when /model is disabled, including card-style full invocation', async () => {
    const { replySpy } = setupBot({
      cliId: 'antigravity',
      disabledPassthroughCommands: ['/model'],
    });
    const ds = liveSession('antigravity');
    // Token-level classification must see `/model`, not normalize the argument
    // into a fake `/model-gpt-test` command name.
    expect(classifyBlockedPassthroughCommand('/model gpt-test', APP_ID, 'antigravity')).toEqual({
      kind: 'disabled_by_bot',
      cmd: '/model',
      cliId: 'antigravity',
    });
    for (const full of ['/model gpt-test', '/model gemini-3.1-pro --reasoning=high']) {
      const sendsBefore = (ds.worker!.send as ReturnType<typeof vi.fn>).mock.calls.length;
      const accepted = deliverPassthrough(ds, full, full, 'om_root', APP_ID, {
        messageId: `om_card_${full.length}_${sendsBefore}`,
        replyRootId: 'om_root',
        senderOpenId: 'ou_owner',
        senderIsBot: false,
        substitute: false,
      });
      expect(accepted).toBe(false);
      expect(ds.worker!.send).toHaveBeenCalledTimes(sendsBefore);
    }
    await vi.waitFor(() => expect(replySpy).toHaveBeenCalledTimes(2));
    const sentContent = String((replySpy.mock.calls[0] as any[])[0]?.data?.content ?? '');
    expect(sentContent).toContain('/model');
    expect(sentContent).toContain('disabledPassthroughCommands');
  });

  it('does not apply terminal TUI modal guards to Antigravity ACP (runner-framed) sessions', async () => {
    const { replySpy } = setupBot({
      cliId: 'antigravity',
      lang: 'zh',
      env: { AGY_BOTMUX_TRANSPORT: 'acp' },
    });
    const ds = liveSession('antigravity');
    // The ACP adapter (antigravity-acp.ts, runnerFramedInput) declares no modal lists.
    expect(resolveAdapterExcludedPassthroughCommands(APP_ID, 'antigravity', 'acp')).toEqual([]);
    expect(resolveAdapterArgRequiredPassthroughCommands(APP_ID, 'antigravity', 'acp')).toEqual([]);
    const acpSet = resolvePassthroughCommands(APP_ID, 'antigravity', true, 'acp');
    expect(acpSet.has('/usage')).toBe(true);
    expect(acpSet.has('/model')).toBe(true);
    expect(classifyBlockedPassthroughCommand('/usage', APP_ID, 'antigravity', 'acp')).toBeUndefined();
    expect(classifyPassthroughRequiresArgs('/model', '/model', APP_ID, 'antigravity', 'acp')).toBeUndefined();
    // Router keeps these on the passthrough lane for the ACP framed turn.
    const decision = classifySlash({
      cliId: 'antigravity',
      text: '/usage',
      context: 'thread',
      phase: 'ready',
      passthrough: acpSet,
      coldStartPassthrough: new Set(),
      senderIsBot: false,
      acceptSlashFromBots: true,
    });
    expect(decision).toEqual({ kind: 'passthrough', cmd: '/usage', content: '/usage', delivery: 'to_session' });
    // The delivery seam resolves transport from the registered bot env (the fake
    // session has no initConfig), so the ACP command reaches the worker.
    const accepted = deliverPassthrough(ds, '/usage', '/usage', 'om_root', APP_ID, {
      messageId: 'om_acp',
      replyRootId: 'om_root',
      senderOpenId: 'ou_owner',
      senderIsBot: false,
      substitute: false,
    });
    expect(accepted).toBe(true);
    expect(ds.worker!.send).toHaveBeenCalledWith(expect.objectContaining({
      type: 'raw_input',
      content: '/usage',
    }));
    expect(replySpy).not.toHaveBeenCalled();
    // The terminal transport still applies the guards (same bot config shape).
    expect(classifyBlockedPassthroughCommand('/usage', APP_ID, 'antigravity', 'terminal')).toEqual({
      kind: 'excluded_by_adapter',
      cmd: '/usage',
      cliId: 'antigravity',
    });
  });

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

  it('blocks multi-line discussion-shaped messages whose first line is a blocked command (R2 blocker 1)', () => {
    setupBot({ cliId: 'antigravity', lang: 'zh' });
    // Exact repro strings from the R2 real-PTY probe (production adapter
    // writeInput + authenticated agy 1.5.22): both open Models & Quota.
    for (const text of ['/usage\nplease explain my quota', '/usage\n/compact', '/usage\r\nmore body']) {
      expect(classifyBlockedLeadingInvocation(text, APP_ID, 'antigravity')).toEqual({
        kind: 'excluded_by_adapter',
        cmd: '/usage',
        cliId: 'antigravity',
      });
    }
    // Bare selector first line followed by body lines still opens the modal.
    expect(classifyBlockedLeadingInvocation('/model\nhello there', APP_ID, 'antigravity')).toEqual({
      kind: 'requires_args',
      cmd: '/model',
      cliId: 'antigravity',
    });
    expect(classifyBlockedLeadingInvocation('/effort\nx', APP_ID, 'antigravity')).toMatchObject({ kind: 'requires_args', cmd: '/effort' });
    expect(classifyBlockedLeadingInvocation('/plugin\nx', APP_ID, 'antigravity')).toMatchObject({ kind: 'requires_args', cmd: '/plugin' });
    // Arguments on the first line keep the parameterized form allowed.
    expect(classifyBlockedLeadingInvocation('/model gemini-3.1-pro\nnow explain', APP_ID, 'antigravity')).toBeUndefined();
    expect(classifyBlockedLeadingInvocation('/plugin list\nmore', APP_ID, 'antigravity')).toBeUndefined();
    // Prose that merely mentions a command is not a leading invocation.
    expect(classifyBlockedLeadingInvocation('please run /usage later', APP_ID, 'antigravity')).toBeUndefined();
    expect(classifyBlockedLeadingInvocation('', APP_ID, 'antigravity')).toBeUndefined();

    // Bot-level disable wins on the first line too, across trailing lines.
    setupBot({ cliId: 'antigravity', disabledPassthroughCommands: ['/model'] });
    expect(classifyBlockedLeadingInvocation('/model\nwhy did this happen', APP_ID, 'antigravity')).toEqual({
      kind: 'disabled_by_bot',
      cmd: '/model',
      cliId: 'antigravity',
    });

    // ACP transport has no TUI modal lists even for multi-line leading commands.
    setupBot({ cliId: 'antigravity', env: { AGY_BOTMUX_TRANSPORT: 'acp' } });
    expect(classifyBlockedLeadingInvocation('/usage\nbody', APP_ID, 'antigravity', 'acp')).toBeUndefined();
    expect(classifyBlockedLeadingInvocation('/model\nbody', APP_ID, 'antigravity', 'acp')).toBeUndefined();
  });

  it.each(['minimax', 'atomcode'] as const)(
    'honors bot disabled /compact before the no-raw early return for %s compact-card delivery',
    async (cliId) => {
      // Premise (R5 blocker): these no-raw CLIs still expose the narrow
      // /compact card action through the shared delivery seam.
      expect(cliSupportsCompactAction(cliId)).toBe(true);
      const { replySpy } = setupBot({ cliId, disabledPassthroughCommands: ['/compact'] });

      // Classifier ordering: explicit bot blacklist wins before the no-raw
      // early return (which only suppresses adapter modal rules).
      expect(classifyBlockedPassthroughCommand('/compact', APP_ID, cliId)).toEqual({
        kind: 'disabled_by_bot',
        cmd: '/compact',
        cliId,
      });
      // Adapter-specific modal exclusions stay suppressed for no-raw CLIs.
      expect(classifyBlockedPassthroughCommand('/usage', APP_ID, cliId)).toBeUndefined();

      // Real delivery seam — the exact function the compact card dep wraps
      // (daemon.ts deliverPassthroughCommand → deliverPassthroughToExistingSession).
      const ds = liveSession(cliId);
      const accepted = deliverPassthrough(ds, '/compact', '/compact', 'om_root', APP_ID, {
        messageId: `om_${cliId}_compact_disabled`,
        replyRootId: 'om_root',
        senderOpenId: 'ou_owner',
        senderIsBot: false,
        substitute: false,
      });
      expect(accepted).toBe(false);
      expect(ds.worker!.send).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(replySpy).toHaveBeenCalledTimes(1));
      const sentContent = String((replySpy.mock.calls[0] as any[])[0]?.data?.content ?? '');
      expect(sentContent).toContain('disabledPassthroughCommands');
    },
  );

  it('suppresses adapter modal rules for CLIs with no raw passthrough surface such as riff', () => {
    setupBot({ cliId: 'antigravity' });
    for (const cliId of ['riff', 'mira', 'mir', 'dsh', 'ebsd', 'minimax']) {
      expect(resolvePassthroughCommands(APP_ID, cliId).size).toBe(0);
      // With no bot blacklist configured, adapter-specific exclusion / bare-arg
      // rules stay suppressed on framed/structured runners.
      expect(classifyBlockedPassthroughCommand('/usage', APP_ID, cliId)).toBeUndefined();
      expect(classifyPassthroughRequiresArgs('/model', '/model', APP_ID, cliId)).toBeUndefined();
    }
    // Framed ACP CLIs with narrow `/compact` passthrough still suppress
    // adapter-specific TUI modal rules. Codex App gained the same narrow
    // framed compact action in PR #5370.
    for (const cliId of ['codex-app', 'atomcode', 'qodercli']) {
      expect([...resolvePassthroughCommands(APP_ID, cliId)]).toEqual(['/compact']);
      expect(classifyBlockedPassthroughCommand('/usage', APP_ID, cliId)).toBeUndefined();
      expect(classifyPassthroughRequiresArgs('/model', '/model', APP_ID, cliId)).toBeUndefined();
    }
  });

  it('enforces an explicit bot blacklist on no-raw CLIs before the no-raw early return', () => {
    setupBot({ cliId: 'antigravity', disabledPassthroughCommands: ['/usage'] });
    // R5 ordering fix: the explicit deny wins for every CLI reaching the seam,
    // including runner-only CLIs and the compact-capable MiniMax/AtomCode.
    for (const cliId of ['codex-app', 'riff', 'mira', 'mir', 'dsh', 'ebsd', 'minimax', 'atomcode']) {
      expect(classifyBlockedPassthroughCommand('/usage', APP_ID, cliId)).toMatchObject({
        kind: 'disabled_by_bot',
        cmd: '/usage',
        cliId,
      });
    }
  });
});
