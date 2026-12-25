import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_PRECHECK_TIMEOUT_MS,
  MAX_PRECHECK_TIMEOUT_MS,
  normalizeMessageListenerPrecheck,
  normalizePrecheckTimeoutMs,
  runPrecheck,
  runPrecheckRelease,
  type MessageListenerPrecheckConfig,
  type PrecheckInputPayload,
  type PrecheckReleasePayload,
} from '../src/services/precheck-runner.js';
import { evaluateMessageListener, refreshListenerCardTextFromResolved, type MessageListenerMatch } from '../src/services/message-listener.js';
import {
  hasUntrustedPrecheckField,
  messageListenerConfigFromUpdate,
  sanitizeMessageListenerUpdate,
  saveCustomGroupMessageListener,
  updateGlobalMessageListenerConfig,
  updateMessageListenerConfig,
} from '../src/services/message-listener-store.js';
import { __testOnly_resetBotRegistry, loadBotConfigs, parseBotConfigsFromText, registerBot } from '../src/bot-registry.js';
import { ProtectedResultReadError } from '../src/im/lark/protected-event.js';
import { LARK_CODE_MESSAGE_BEING_SENT, LARK_CODE_MESSAGE_INTERNAL_ERROR, LarkApiError } from '../src/im/lark/lark-errors.js';
import {
  __testOnly_dispatchHumanMessageViaHandlers,
  derivePrecheckReplyUuid,
  type EventHandlers,
} from '../src/im/lark/event-dispatcher.js';
import {
  hasTriggeredMessage,
  _resetCacheForTest as resetTriggeredMessageCache,
} from '../src/services/triggered-message-store.js';
import { __resetAnchorQueues } from '../src/utils/anchor-serializer.js';
import {
  claimMessageOnce,
  hasClaimedMessage,
} from '../src/services/seen-message-store.js';
import { logger } from '../src/utils/logger.js';

let tempDir: string;
let originalHome: string | undefined;

function writeScript(name: string, body: string): string {
  const filePath = join(tempDir, name);
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function makePayload(overrides: Partial<PrecheckInputPayload> = {}): PrecheckInputPayload {
  return {
    lark_app_id: 'cli_test_app',
    chat_id: 'oc_test_chat',
    root_message_id: 'om_root_1',
    thread_root_id: 'om_root_1',
    message_id: 'om_msg_1',
    listener_name: 'card-watcher',
    title: 'Sample Card',
    card_text: 'Card body text',
    shadow_only: false,
    ...overrides,
  };
}

function makeReleasePayload(overrides: Partial<PrecheckReleasePayload> = {}): PrecheckReleasePayload {
  return {
    lark_app_id: 'cli_test_app',
    chat_id: 'oc_test_chat',
    root_message_id: 'om_root_1',
    thread_root_id: 'om_root_1',
    message_id: 'om_msg_1',
    listener_name: 'card-watcher',
    release_reason: 'reply_error',
    ...overrides,
  };
}

function makeAdmittingHandlers(overrides: Partial<EventHandlers> = {}): EventHandlers & {
  handleNewTopic: ReturnType<typeof vi.fn>;
  handleThreadReply: ReturnType<typeof vi.fn>;
} {
  const handleNewTopic = vi.fn(async (_data: any, ctx: any) => {
    if (ctx.ingressAdmission) ctx.ingressAdmission.admitted = true;
    else ctx.ingressAdmission = { admitted: true };
  });
  const handleThreadReply = vi.fn(async () => {});
  return {
    handleNewTopic,
    handleThreadReply,
    isSessionOwner: () => false,
    ...overrides,
  } as any;
}

function makeListenerPayload(input: {
  messageId: string;
  rootId?: string;
  chatId?: string;
  larkAppId?: string;
  msgType?: string;
  content?: string;
  precheck?: MessageListenerPrecheckConfig;
  messageText?: string;
  messageTitle?: string;
  replyMode?: 'thread' | 'chat' | 'none';
  durablePrimary?: boolean;
}) {
  const larkAppId = input.larkAppId ?? 'cli_precheck_test';
  const chatId = input.chatId ?? 'oc_precheck_chat';
  const msgType = input.msgType ?? 'interactive';
  const replyMode = input.replyMode ?? 'thread';
  const match: MessageListenerMatch = {
    name: 'generic-listener',
    prompt: 'Inspect inbound card',
    replyMode,
    sourceMessageId: input.messageId,
    messageText: input.messageText ?? 'simplified card text',
    messageTitle: input.messageTitle ?? 'Initial Title',
    msgType,
    senderOpenId: 'ou_sender',
    senderType: 'bot',
    ...(input.precheck ? { precheck: input.precheck } : {}),
  };
  const data = {
    message: {
      message_id: input.messageId,
      ...(input.rootId ? { root_id: input.rootId } : {}),
      chat_id: chatId,
      chat_type: 'group',
      message_type: msgType,
      content: input.content ?? JSON.stringify({ title: 'Initial Title', elements: [[{ tag: 'text', text: 'simplified card text' }]] }),
    },
  };
  return {
    data,
    ctx: {
      chatId,
      messageId: input.messageId,
      chatType: 'group' as const,
      larkAppId,
      scope: 'thread' as const,
      anchor: input.messageId,
      regularGroupTopLevel: false,
      messageListener: match,
      ...(input.durablePrimary
        ? {
            ingressAdmission: { admitted: false },
            durablePrimaryDispatch: { attempt: 1, signal: new AbortController().signal },
          }
        : {}),
    },
    ownsSession: false,
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'botmux-precheck-test-'));
  originalHome = process.env.HOME;
  resetTriggeredMessageCache();
  __resetAnchorQueues();
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  vi.restoreAllMocks();
  resetTriggeredMessageCache();
  __resetAnchorQueues();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('precheck config normalization, local-only trust boundary, and preservation', () => {
  it('normalizes timeoutMs with default 3000 and hard cap 5000', () => {
    expect(normalizePrecheckTimeoutMs(undefined)).toBe(DEFAULT_PRECHECK_TIMEOUT_MS);
    expect(normalizePrecheckTimeoutMs(0)).toBe(DEFAULT_PRECHECK_TIMEOUT_MS);
    expect(normalizePrecheckTimeoutMs(-500)).toBe(DEFAULT_PRECHECK_TIMEOUT_MS);
    expect(normalizePrecheckTimeoutMs(Number.NaN)).toBe(DEFAULT_PRECHECK_TIMEOUT_MS);
    expect(normalizePrecheckTimeoutMs(Number.POSITIVE_INFINITY)).toBe(DEFAULT_PRECHECK_TIMEOUT_MS);
    expect(normalizePrecheckTimeoutMs('3000')).toBe(DEFAULT_PRECHECK_TIMEOUT_MS);
    expect(normalizePrecheckTimeoutMs(1200)).toBe(1200);
    expect(normalizePrecheckTimeoutMs(99999)).toBe(MAX_PRECHECK_TIMEOUT_MS);
  });

  it('normalizes precheck config, defaults enabled=false, and drops invalid commands', () => {
    expect(normalizeMessageListenerPrecheck(undefined)).toBeUndefined();
    expect(normalizeMessageListenerPrecheck({ enabled: true, command: [] })).toBeUndefined();
    expect(normalizeMessageListenerPrecheck({ enabled: true, command: ['   '] })).toBeUndefined();
    expect(normalizeMessageListenerPrecheck({ enabled: true, command: ['node', 123] })).toBeUndefined();

    const normalized = normalizeMessageListenerPrecheck({
      command: ['python3', 'hook.py', 'check'],
      cwd: '  /opt/trusted-hooks  ',
      releaseCommand: ['python3', 'hook.py', 'release'],
      timeoutMs: 9000,
      shadowOnly: true,
    });
    expect(normalized).toEqual({
      enabled: false,
      command: ['python3', 'hook.py', 'check'],
      cwd: '/opt/trusted-hooks',
      releaseCommand: ['python3', 'hook.py', 'release'],
      timeoutMs: MAX_PRECHECK_TIMEOUT_MS,
      shadowOnly: true,
    });
  });

  it('rejects untrusted precheck fields and never accepts precheck via sanitizeMessageListenerUpdate', () => {
    expect(hasUntrustedPrecheckField({ enabled: true, prompt: 'x' })).toBe(false);
    expect(hasUntrustedPrecheckField({ mode: 'custom', listener: { enabled: true, prompt: 'x' } })).toBe(false);
    expect(hasUntrustedPrecheckField({ enabled: true, prompt: 'x', precheck: { enabled: true, command: ['sh'] } })).toBe(true);
    expect(hasUntrustedPrecheckField({ enabled: true, prompt: 'x', precheck: null })).toBe(true);
    expect(hasUntrustedPrecheckField({ mode: 'custom', listener: { enabled: true, prompt: 'x', precheck: { command: ['id'] } } })).toBe(true);

    const sanitized = sanitizeMessageListenerUpdate({
      enabled: true,
      prompt: 'Inspect message',
      precheck: {
        enabled: true,
        command: [process.execPath, 'evil.mjs'],
      },
    });
    expect(sanitized).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(sanitized, 'precheck')).toBe(false);
    const built = messageListenerConfigFromUpdate(sanitized!);
    expect(built?.precheck).toBeUndefined();
  });

  it('preserves existing local bots.json precheck across group & global listener RMW saves', async () => {
    const configPath = join(tempDir, 'bots.json');
    const appId = 'cli_precheck_preserve_test';
    const chatId = 'oc_preserve_chat';
    const localPrecheck: MessageListenerPrecheckConfig = {
      enabled: true,
      command: [process.execPath, 'trusted-precheck.mjs'],
      releaseCommand: [process.execPath, 'trusted-release.mjs'],
      timeoutMs: 2500,
    };
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        globalMessageListener: {
          enabled: true,
          prompt: 'old global prompt',
          precheck: localPrecheck,
        },
        groupMessageListenerOverrides: {
          [chatId]: {
            mode: 'custom',
            listener: {
              enabled: true,
              prompt: 'old group prompt',
              precheck: localPrecheck,
            },
          },
        },
        messageListeners: {
          [chatId]: {
            enabled: true,
            prompt: 'old group prompt',
            precheck: localPrecheck,
          },
        },
      }], null, 2));
      loadBotConfigs().forEach(c => registerBot(c));

      // Dashboard-shaped update omits precheck completely when editing prompt.
      const groupUpdate = sanitizeMessageListenerUpdate({ enabled: true, prompt: 'updated group prompt' })!;
      const groupSave = await saveCustomGroupMessageListener(appId, chatId, groupUpdate);
      expect(groupSave.ok).toBe(true);
      if (groupSave.ok) {
        expect(groupSave.listener?.prompt).toBe('updated group prompt');
        expect(groupSave.listener?.precheck).toEqual(localPrecheck);
      }

      const legacySave = await updateMessageListenerConfig(appId, chatId, sanitizeMessageListenerUpdate({ enabled: true, prompt: 'updated again' })!);
      expect(legacySave.ok).toBe(true);
      if (legacySave.ok) {
        expect(legacySave.listener?.prompt).toBe('updated again');
        expect(legacySave.listener?.precheck).toEqual(localPrecheck);
      }

      const globalUpdate = sanitizeMessageListenerUpdate({ enabled: true, prompt: 'updated global prompt' })!;
      const globalSave = await updateGlobalMessageListenerConfig(appId, globalUpdate);
      expect(globalSave.ok).toBe(true);
      if (globalSave.ok) {
        expect(globalSave.listener?.prompt).toBe('updated global prompt');
        expect(globalSave.listener?.precheck).toEqual(localPrecheck);
      }

      // Saving disabled + blank prompt on global form must keep local precheck (with enabled=false) instead of deleting it.
      const globalDisableBlank = await updateGlobalMessageListenerConfig(
        appId,
        sanitizeMessageListenerUpdate({ enabled: false, prompt: '' })!,
      );
      expect(globalDisableBlank.ok).toBe(true);
      if (globalDisableBlank.ok) {
        expect(globalDisableBlank.listener?.enabled).toBe(false);
        expect(globalDisableBlank.listener?.prompt).toBe('');
        expect(globalDisableBlank.listener?.precheck).toEqual(localPrecheck);
      }

      const onDisk = JSON.parse(readFileSync(configPath, 'utf8'))[0];
      expect(onDisk.groupMessageListenerOverrides[chatId].listener.precheck).toEqual(localPrecheck);
      expect(onDisk.messageListeners[chatId].precheck).toEqual(localPrecheck);
      expect(onDisk.globalMessageListener.enabled).toBe(false);
      expect(onDisk.globalMessageListener.precheck).toEqual(localPrecheck);
    } finally {
      __testOnly_resetBotRegistry();
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
    }
  });

  it('seeds precheck from global only when a group switches from inherit to custom', async () => {
    const configPath = join(tempDir, 'bots-global-inherit.json');
    const appId = 'cli_precheck_global_inherit';
    const inheritChat = 'oc_switch_to_custom';
    const customChat = 'oc_existing_custom_without_precheck';
    const globalPrecheck: MessageListenerPrecheckConfig = {
      enabled: true,
      command: [process.execPath, 'global-precheck.mjs'],
      timeoutMs: 2500,
    };
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        globalMessageListener: {
          enabled: true,
          prompt: 'global prompt',
          precheck: globalPrecheck,
        },
        groupMessageListenerOverrides: {
          [customChat]: {
            mode: 'custom',
            listener: { enabled: true, prompt: 'existing custom prompt' },
          },
        },
      }], null, 2));
      loadBotConfigs().forEach(c => registerBot(c));

      const switched = await saveCustomGroupMessageListener(
        appId,
        inheritChat,
        sanitizeMessageListenerUpdate({ enabled: true, prompt: 'customized from global' })!,
      );
      expect(switched.ok).toBe(true);
      if (switched.ok) expect(switched.listener?.precheck).toEqual(globalPrecheck);

      const existing = await saveCustomGroupMessageListener(
        appId,
        customChat,
        sanitizeMessageListenerUpdate({ enabled: true, prompt: 'edited existing custom' })!,
      );
      expect(existing.ok).toBe(true);
      if (existing.ok) expect(existing.listener?.precheck).toBeUndefined();
    } finally {
      __testOnly_resetBotRegistry();
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
    }
  });

  it('parses local bots.json precheck via parseBotConfigsFromText and carries it onto evaluateMessageListener matches', () => {
    const configs = parseBotConfigsFromText(JSON.stringify([
      {
        larkAppId: 'cli_with_precheck',
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        messageListeners: {
          oc_group_1: {
            enabled: true,
            name: 'watcher',
            prompt: 'Inspect event',
            precheck: {
              enabled: true,
              command: ['python3', 'hook.py', 'precheck'],
              releaseCommand: ['python3', 'hook.py', 'release'],
              timeoutMs: 12_000,
              shadowOnly: true,
            },
          },
          oc_group_2: {
            enabled: true,
            prompt: 'Invalid precheck falls back cleanly',
            precheck: {
              enabled: true,
              command: [],
            },
          },
        },
      },
      {
        larkAppId: 'cli_plain_bot',
        larkAppSecret: 'secret2',
        cliId: 'claude-code',
      },
    ]));

    expect(configs).toHaveLength(2);
    expect(configs[0].messageListeners?.oc_group_1?.precheck).toEqual({
      enabled: true,
      command: ['python3', 'hook.py', 'precheck'],
      releaseCommand: ['python3', 'hook.py', 'release'],
      timeoutMs: MAX_PRECHECK_TIMEOUT_MS,
      shadowOnly: true,
    });
    expect(configs[0].messageListeners?.oc_group_2?.precheck).toBeUndefined();
    expect(configs[1].messageListeners).toBeUndefined();

    const match = evaluateMessageListener({
      bot: { botOpenId: 'ou_bot', config: configs[0] } as any,
      chatId: 'oc_group_1',
      message: {
        message_id: 'om_1',
        message_type: 'text',
        content: JSON.stringify({ text: 'hello' }),
      },
      senderOpenId: 'ou_user',
      senderTypeRaw: 'user',
      explicitlyMentionedThisBot: false,
    });
    expect(match?.precheck).toEqual(configs[0].messageListeners?.oc_group_1?.precheck);
  });
});

describe('precheck-runner protocol, generic contract, and unified process-group cleanup', () => {
  it('kills the entire process group (including SIGTERM-ignoring grandchild) on timeout and marks maybeMutated=true', async () => {
    const pidFile = join(tempDir, 'pids.json');
    const grandchildScript = writeScript(
      'grandchild.mjs',
      `
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
      `,
    );
    const parentScript = writeScript(
      'parent.mjs',
      `
        import { spawn } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        process.on('SIGTERM', () => {});
        const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(grandchildScript)}], {
          stdio: 'ignore',
        });
        writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, grandchildPid: child.pid }));
        setInterval(() => {}, 1000);
      `,
    );

    const startedAt = Date.now();
    const res = await runPrecheck(
      { enabled: true, command: [process.execPath, parentScript], timeoutMs: 350 },
      makePayload(),
      { cwd: tempDir },
    );
    const elapsed = Date.now() - startedAt;

    expect(res.failOpen).toBe(true);
    expect(res.action).toBe('allow');
    expect(res.failOpenReason).toBe('timeout');
    expect(res.maybeMutated).toBe(true);
    expect(elapsed).toBeLessThan(2500);

    expect(existsSync(pidFile)).toBe(true);
    const { parentPid, grandchildPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as {
      parentPid: number;
      grandchildPid: number;
    };
    await new Promise(r => setTimeout(r, 80));
    expect(isPidAlive(parentPid)).toBe(false);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it('kills lingering background grandchildren even after the hook exits 0 with valid JSON', async () => {
    const pidFile = join(tempDir, 'bg-grandchild-pid.txt');
    const bgScript = writeScript(
      'bg.mjs',
      `
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
      `,
    );
    const parentScript = writeScript(
      'exit0-with-bg.mjs',
      `
        import { spawn } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(bgScript)}], {
          stdio: 'ignore',
        });
        writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        child.unref();
        process.stdout.write(JSON.stringify({ action: 'allow', kind: 'owner', extra_ignored: 'v1' }) + '\\n');
        process.exit(0);
      `,
    );

    const res = await runPrecheck(
      { enabled: true, command: [process.execPath, parentScript], timeoutMs: 3000 },
      makePayload(),
      { cwd: tempDir },
    );
    expect(res.failOpen).toBe(false);
    expect(res.action).toBe('allow');
    // Generic protocol ignores arbitrary caller-specific keys and only surfaces protocol fields.
    expect('extra_ignored' in res).toBe(false);
    expect(Object.keys(res).sort()).toEqual(['action', 'failOpen', 'kind', 'latencyMs']);

    const bgPid = Number(readFileSync(pidFile, 'utf8').trim());
    await new Promise(r => setTimeout(r, 80));
    expect(isPidAlive(bgPid)).toBe(false);
  });

  it('uses the parent exit result when a descendant inherits stdout/stderr and keeps pipes open', async () => {
    const pidFile = join(tempDir, 'inherited-stdio-grandchild-pid.txt');
    const grandchildScript = writeScript(
      'inherited-stdio-grandchild.mjs',
      `
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 1000);
      `,
    );
    const parentScript = writeScript(
      'inherited-stdio-parent.mjs',
      `
        import { spawn } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(grandchildScript)}], {
          stdio: 'inherit',
        });
        writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
        child.unref();
        process.stdout.write(JSON.stringify({ action: 'allow', kind: 'owner' }) + '\\n', () => process.exit(0));
      `,
    );

    const startedAt = Date.now();
    const res = await runPrecheck(
      { enabled: true, command: [process.execPath, parentScript], timeoutMs: 2500 },
      makePayload(),
      { cwd: tempDir },
    );
    const elapsed = Date.now() - startedAt;

    expect(res.failOpen, res.failOpenReason).toBe(false);
    expect(res.action).toBe('allow');
    expect(elapsed).toBeLessThan(1800);

    const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
    for (let i = 0; i < 50 && isPidAlive(grandchildPid); i += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it('immediately terminates process group on stdout or stderr overflow without waiting for timeout', async () => {
    for (const [streamName, expectedReason, size] of [
      ['stdout', 'stdout_too_large', 200_000],
      ['stderr', 'stderr_too_large', 32_000],
    ] as const) {
      const pidFile = join(tempDir, `overflow-${streamName}.pid`);
      const script = writeScript(
        `overflow-${streamName}.mjs`,
        `
          import { writeFileSync } from 'node:fs';
          writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
          process.${streamName}.write('x'.repeat(${size}));
          setInterval(() => {}, 1000);
        `,
      );
      const startedAt = Date.now();
      const res = await runPrecheck(
        { enabled: true, command: [process.execPath, script], timeoutMs: 4000 },
        makePayload(),
      );
      const elapsed = Date.now() - startedAt;

      expect(res.failOpen, streamName).toBe(true);
      expect(res.failOpenReason, streamName).toBe(expectedReason);
      expect(res.maybeMutated, streamName).toBe(true);
      expect(elapsed, streamName).toBeLessThan(1500);

      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      await new Promise(r => setTimeout(r, 60));
      expect(isPidAlive(pid), streamName).toBe(false);
    }
  });

  it('fails open on invalid JSON, empty stdout, non-zero exit, invalid action, empty reply_text, and spawn errors', async () => {
    const cases: Array<{ name: string; script: string; expectedReason: string }> = [
      { name: 'invalid-json.mjs', script: `process.stdout.write('not-json\\n');`, expectedReason: 'invalid_json' },
      { name: 'empty-stdout.mjs', script: `process.stdout.write('   \\n');`, expectedReason: 'empty_stdout' },
      { name: 'nonzero-exit.mjs', script: `process.stdout.write('{"action":"allow"}'); process.exit(2);`, expectedReason: 'exit_2' },
      { name: 'invalid-action.mjs', script: `process.stdout.write(JSON.stringify({ action: 'drop' }) + '\\n');`, expectedReason: 'invalid_action' },
      { name: 'empty-reply.mjs', script: `process.stdout.write(JSON.stringify({ action: 'reply_and_skip', reply_text: '   ' }) + '\\n');`, expectedReason: 'empty_reply_text' },
      { name: 'missing-reply.mjs', script: `process.stdout.write(JSON.stringify({ action: 'reply_and_skip' }) + '\\n');`, expectedReason: 'empty_reply_text' },
    ];

    for (const c of cases) {
      const scriptPath = writeScript(c.name, c.script);
      const res = await runPrecheck(
        { enabled: true, command: [process.execPath, scriptPath], timeoutMs: 2000 },
        makePayload(),
      );
      expect(res.failOpen, c.name).toBe(true);
      expect(res.action, c.name).toBe('allow');
      expect(res.failOpenReason, c.name).toBe(c.expectedReason);
      expect(res.maybeMutated, c.name).toBe(true);
    }

    const enoent = await runPrecheck(
      { enabled: true, command: ['/nonexistent/precheck-binary-xyz'], timeoutMs: 2000 },
      makePayload(),
    );
    expect(enoent.failOpen).toBe(true);
    expect(enoent.action).toBe('allow');
    expect(enoent.failOpenReason).toMatch(/^spawn_error:/);
    expect(enoent.maybeMutated).toBe(false);
  });

  it('writes exact 6-field generic releaseCommand stdin JSON contract and never throws on error', async () => {
    const outPath = join(tempDir, 'release-stdin.json');
    const releaseScript = writeScript(
      'release.mjs',
      `
        import { readFileSync, writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(outPath)}, readFileSync(0, 'utf8'));
      `,
    );

    const payload = makeReleasePayload({ message_id: 'om_rel_1', release_reason: 'not_admitted' });
    const ok = await runPrecheckRelease(
      { enabled: true, command: [process.execPath, 'noop.mjs'], releaseCommand: [process.execPath, releaseScript] },
      payload,
    );
    expect(ok).toBe(true);
    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    expect(written).toEqual({
      lark_app_id: 'cli_test_app',
      chat_id: 'oc_test_chat',
      root_message_id: 'om_root_1',
      thread_root_id: 'om_root_1',
      message_id: 'om_rel_1',
      listener_name: 'card-watcher',
      release_reason: 'not_admitted',
    });

    const fail = await runPrecheckRelease(
      { enabled: true, command: [process.execPath, 'noop.mjs'], releaseCommand: ['/nonexistent/release-bin'] },
      payload,
    );
    expect(fail).toBe(false);
  });
});

describe('dispatchHumanMessageViaHandlers precheck integration', () => {
  it('skips precheck completely when enabled is false or undefined', async () => {
    const markerFile = join(tempDir, 'should-not-exist.txt');
    const script = writeScript(
      'never-called.mjs',
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'ran');`,
    );
    const resolveMock = vi.fn(async () => {});
    const replyMock = vi.fn(async () => 'om_reply');

    for (const [idx, precheck] of [
      undefined,
      { enabled: false, command: [process.execPath, script] } as MessageListenerPrecheckConfig,
    ].entries()) {
      const handlers = makeAdmittingHandlers();
      const payload = makeListenerPayload({ messageId: `om_disabled_${idx}`, precheck });
      await __testOnly_dispatchHumanMessageViaHandlers(
        payload.ctx.larkAppId,
        handlers,
        payload,
        0,
        undefined,
        { resolveNonsupportMessage: resolveMock, replyMessage: replyMock },
      );
      expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
    }

    expect(existsSync(markerFile)).toBe(false);
    expect(resolveMock).not.toHaveBeenCalled();
    expect(replyMock).not.toHaveBeenCalled();
  });

  it('skips side-effecting precheck under durablePrimaryDispatch mode and logs durable_primary_unsupported', async () => {
    const markerFile = join(tempDir, 'durable-should-not-run.txt');
    const script = writeScript(
      'durable-guard.mjs',
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'ran'); process.stdout.write('{"action":"reply_and_skip","reply_text":"x"}\\n');`,
    );
    const handlers = makeAdmittingHandlers();
    const replyMock = vi.fn(async () => 'om_never');
    const infoSpy = vi.spyOn(logger, 'info');
    const payload = makeListenerPayload({
      messageId: 'om_durable_skip_1',
      precheck: { enabled: true, command: [process.execPath, script] },
      durablePrimary: true,
    });

    await __testOnly_dispatchHumanMessageViaHandlers(
      payload.ctx.larkAppId,
      handlers,
      payload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMock },
    );

    expect(existsSync(markerFile)).toBe(false);
    expect(replyMock).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
    expect(infoSpy.mock.calls.some(args =>
      String(args[0]).includes('decision=skipped') && String(args[0]).includes('fail_open_reason=durable_primary_unsupported'),
    )).toBe(true);
  });

  it('reply_and_skip sends reply, marks triggered, skips handleNewTopic; silent listener (replyMode=none) skips without sending reply', async () => {
    const script = writeScript(
      'reply-and-skip.mjs',
      `
        process.stdout.write(JSON.stringify({
          action: 'reply_and_skip',
          kind: 'duplicate',
          reply_text: 'Duplicate event acknowledged.',
          reason: 'matched_active_entry',
        }) + '\\n');
      `,
    );

    // Normal thread listener sends reply and marks triggered.
    const handlers1 = makeAdmittingHandlers();
    const replyMock1 = vi.fn(async () => 'om_reply_ok');
    const payload1 = makeListenerPayload({
      messageId: 'om_skip_1',
      precheck: { enabled: true, command: [process.execPath, script], timeoutMs: 2500 },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      payload1.ctx.larkAppId,
      handlers1,
      payload1,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMock1 },
    );
    expect(replyMock1).toHaveBeenCalledTimes(1);
    const expectedUuid = derivePrecheckReplyUuid(payload1.ctx.larkAppId, 'om_skip_1');
    expect(expectedUuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(derivePrecheckReplyUuid(payload1.ctx.larkAppId, 'om_skip_1')).toBe(expectedUuid);
    expect(derivePrecheckReplyUuid(payload1.ctx.larkAppId, 'om_skip_2')).not.toBe(expectedUuid);
    expect(replyMock1).toHaveBeenCalledWith(
      payload1.ctx.larkAppId,
      'om_skip_1',
      expect.any(String),
      'interactive',
      true,
      expectedUuid,
    );
    const sentCard1 = JSON.parse((replyMock1.mock.calls[0] as unknown as any[])[2]);
    expect(sentCard1.schema).toBe('2.0');
    expect(JSON.stringify(sentCard1.body?.elements)).toContain('Duplicate event acknowledged.');
    expect(handlers1.handleNewTopic).not.toHaveBeenCalled();
    expect(hasTriggeredMessage(payload1.ctx.larkAppId, 'om_skip_1')).toBe(true);

    // Chat-mode listener (replyPolicy.mode === 'chat') replies with replyInThread=false.
    const handlersChat = makeAdmittingHandlers();
    const replyMockChat = vi.fn(async () => 'om_reply_chat');
    const payloadChat = makeListenerPayload({
      messageId: 'om_chat_mode_1',
      replyMode: 'chat',
      precheck: { enabled: true, command: [process.execPath, script], timeoutMs: 2500 },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      payloadChat.ctx.larkAppId,
      handlersChat,
      payloadChat,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMockChat },
    );
    expect(replyMockChat).toHaveBeenCalledTimes(1);
    expect(replyMockChat).toHaveBeenCalledWith(
      payloadChat.ctx.larkAppId,
      'om_chat_mode_1',
      expect.any(String),
      'interactive',
      false,
      derivePrecheckReplyUuid(payloadChat.ctx.larkAppId, 'om_chat_mode_1'),
    );
    expect(handlersChat.handleNewTopic).not.toHaveBeenCalled();
    expect(hasTriggeredMessage(payloadChat.ctx.larkAppId, 'om_chat_mode_1')).toBe(true);

    // In-thread matched message under thread replyMode targets threadRootId with replyInThread=true.
    const handlersNested = makeAdmittingHandlers();
    const replyMockNested = vi.fn(async () => 'om_reply_nested');
    const payloadNested = makeListenerPayload({
      messageId: 'om_nested_child_1',
      rootId: 'om_nested_root_1',
      replyMode: 'thread',
      precheck: { enabled: true, command: [process.execPath, script], timeoutMs: 2500 },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      payloadNested.ctx.larkAppId,
      handlersNested,
      payloadNested,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMockNested },
    );
    expect(replyMockNested).toHaveBeenCalledTimes(1);
    expect(replyMockNested).toHaveBeenCalledWith(
      payloadNested.ctx.larkAppId,
      'om_nested_root_1',
      expect.any(String),
      'interactive',
      true,
      derivePrecheckReplyUuid(payloadNested.ctx.larkAppId, 'om_nested_child_1'),
    );

    // Silent listener (replyPolicy.mode === 'none') must NOT send a reply to the group.
    const handlers2 = makeAdmittingHandlers();
    const replyMock2 = vi.fn(async () => 'om_should_not_send');
    const payload2 = makeListenerPayload({
      messageId: 'om_silent_mode_1',
      replyMode: 'none',
      precheck: { enabled: true, command: [process.execPath, script], timeoutMs: 2500 },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      payload2.ctx.larkAppId,
      handlers2,
      payload2,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMock2 },
    );
    expect(replyMock2).not.toHaveBeenCalled();
    expect(handlers2.handleNewTopic).not.toHaveBeenCalled();
    expect(hasTriggeredMessage(payload2.ctx.larkAppId, 'om_silent_mode_1')).toBe(true);
  });

  it('reply_and_skip with skip_reply=true silently skips without calling replyMessage and marks triggered', async () => {
    const script = writeScript(
      'silent-skip.mjs',
      `process.stdout.write(JSON.stringify({ action: 'reply_and_skip', skip_reply: true, kind: 'ignored' }) + '\\n');`,
    );
    const handlers = makeAdmittingHandlers();
    const replyMock = vi.fn(async () => 'om_should_not_send');
    const payload = makeListenerPayload({
      messageId: 'om_silent_flag_1',
      precheck: { enabled: true, command: [process.execPath, script] },
    });

    await __testOnly_dispatchHumanMessageViaHandlers(
      payload.ctx.larkAppId,
      handlers,
      payload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMock },
    );

    expect(replyMock).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
    expect(hasTriggeredMessage(payload.ctx.larkAppId, 'om_silent_flag_1')).toBe(true);
  });

  it('enforces admission-based releaseCommand: releases on not_admitted and pre-admission throw, skips release on admitted throw', async () => {
    const releaseLog = join(tempDir, 'release-log.jsonl');
    const allowScript = writeScript('allow.mjs', `process.stdout.write(JSON.stringify({ action: 'allow', kind: 'owner' }) + '\\n');`);
    const releaseScript = writeScript(
      'release-append.mjs',
      `
        import { appendFileSync, readFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(releaseLog)}, readFileSync(0, 'utf8').trim() + '\\n');
      `,
    );
    const precheck: MessageListenerPrecheckConfig = {
      enabled: true,
      command: [process.execPath, allowScript],
      releaseCommand: [process.execPath, releaseScript],
    };

    // Case 1: admitted normally -> NO release.
    const admittedPayload = makeListenerPayload({ messageId: 'om_adm_ok', precheck });
    await __testOnly_dispatchHumanMessageViaHandlers(
      admittedPayload.ctx.larkAppId,
      makeAdmittingHandlers(),
      admittedPayload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_r') },
    );
    expect(existsSync(releaseLog)).toBe(false);

    // Case 2: returns normally WITHOUT admitting (e.g. prompt.submit rejected) -> releases with not_admitted.
    const rejectedPayload = makeListenerPayload({ messageId: 'om_adm_rejected', precheck });
    await __testOnly_dispatchHumanMessageViaHandlers(
      rejectedPayload.ctx.larkAppId,
      makeAdmittingHandlers({ handleNewTopic: vi.fn(async () => {}) }),
      rejectedPayload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_r') },
    );

    // Case 3: throws BEFORE admitting -> releases with handle_new_topic_failed.
    const preErrPayload = makeListenerPayload({ messageId: 'om_adm_pre_err', precheck });
    await expect(
      __testOnly_dispatchHumanMessageViaHandlers(
        preErrPayload.ctx.larkAppId,
        makeAdmittingHandlers({ handleNewTopic: vi.fn(async () => { throw new Error('pre_adm_boom'); }) }),
        preErrPayload,
        0,
        undefined,
        { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_r') },
      ),
    ).rejects.toThrow('pre_adm_boom');

    // Case 4: marks admitted=true THEN throws post-admission UX error -> must NOT release!
    const postErrPayload = makeListenerPayload({ messageId: 'om_adm_post_err', precheck });
    await expect(
      __testOnly_dispatchHumanMessageViaHandlers(
        postErrPayload.ctx.larkAppId,
        makeAdmittingHandlers({
          handleNewTopic: vi.fn(async (_data: any, ctx: any) => {
            ctx.ingressAdmission.admitted = true;
            throw new Error('post_adm_ux_boom');
          }),
        }),
        postErrPayload,
        0,
        undefined,
        { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_r') },
      ),
    ).rejects.toThrow('post_adm_ux_boom');

    const lines = readFileSync(releaseLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(lines).toEqual([
      expect.objectContaining({ message_id: 'om_adm_rejected', release_reason: 'not_admitted' }),
      expect.objectContaining({ message_id: 'om_adm_pre_err', release_reason: 'handle_new_topic_failed' }),
    ]);
  });

  it('triggers idempotent precheck_uncertain release on ambiguous failOpen (invalid JSON / timeout), not in shadowOnly', async () => {
    const releaseLog = join(tempDir, 'uncertain-release.jsonl');
    const badScript = writeScript('bad-json.mjs', `process.stdout.write('{broken');`);
    const releaseScript = writeScript(
      'release-uncertain.mjs',
      `
        import { appendFileSync, readFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(releaseLog)}, readFileSync(0, 'utf8').trim() + '\\n');
      `,
    );

    const payload = makeListenerPayload({
      messageId: 'om_uncertain_1',
      precheck: {
        enabled: true,
        command: [process.execPath, badScript],
        releaseCommand: [process.execPath, releaseScript],
      },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      payload.ctx.larkAppId,
      makeAdmittingHandlers(),
      payload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_r') },
    );

    // Shadow mode must NOT call releaseCommand on ambiguous failOpen.
    const shadowPayload = makeListenerPayload({
      messageId: 'om_uncertain_shadow',
      precheck: {
        enabled: true,
        shadowOnly: true,
        command: [process.execPath, badScript],
        releaseCommand: [process.execPath, releaseScript],
      },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      shadowPayload.ctx.larkAppId,
      makeAdmittingHandlers(),
      shadowPayload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_r') },
    );

    const entries = readFileSync(releaseLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(entries).toEqual([
      expect.objectContaining({ message_id: 'om_uncertain_1', release_reason: 'precheck_uncertain' }),
    ]);
  });

  it('replyMessage failure fails open, calls releaseCommand, and persists markMessageTriggered ONLY if downstream actually admits', async () => {
    const releaseDump = join(tempDir, 'release-reply-fail.jsonl');
    const precheckScript = writeScript(
      'reply-skip-err.mjs',
      `process.stdout.write(JSON.stringify({ action: 'reply_and_skip', kind: 'repeat', reply_text: 'Repeated notice' }) + '\\n');`,
    );
    const releaseScript = writeScript(
      'release-reply-fail.mjs',
      `
        import { appendFileSync, readFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(releaseDump)}, readFileSync(0, 'utf8').trim() + '\\n');
      `,
    );
    const precheck: MessageListenerPrecheckConfig = {
      enabled: true,
      command: [process.execPath, precheckScript],
      releaseCommand: [process.execPath, releaseScript],
    };

    // Case A: definite 4xx/business rejection -> release_reason='reply_error', fallback returns without admitting -> NOT marked triggered.
    const notAdmittedPayload = makeListenerPayload({ messageId: 'om_reply_fail_unadmitted', precheck });
    const clientRejectedErr = Object.assign(new Error('Lark API error (code: 230002)'), {
      response: { status: 400, data: { code: 230002 } },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      notAdmittedPayload.ctx.larkAppId,
      makeAdmittingHandlers({ handleNewTopic: vi.fn(async () => {}) }),
      notAdmittedPayload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => { throw clientRejectedErr; }) },
    );
    expect(hasTriggeredMessage(notAdmittedPayload.ctx.larkAppId, 'om_reply_fail_unadmitted')).toBe(false);

    // Case B: network timeout / 5xx -> release_reason='reply_uncertain', fallback admits -> marked triggered.
    const admittedPayload = makeListenerPayload({ messageId: 'om_reply_fail_admitted', precheck });
    await __testOnly_dispatchHumanMessageViaHandlers(
      admittedPayload.ctx.larkAppId,
      makeAdmittingHandlers(),
      admittedPayload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => { throw new Error('ETIMEDOUT'); }) },
    );
    expect(hasTriggeredMessage(admittedPayload.ctx.larkAppId, 'om_reply_fail_admitted')).toBe(true);

    // Case C: Lark 230049 ("sending") even under HTTP 400 -> release_reason='reply_uncertain' (never reply_error).
    const sendingPayload = makeListenerPayload({ messageId: 'om_reply_230049', precheck });
    const sendingErr = Object.assign(new Error('Lark API error (code: 230049)'), {
      response: { status: 400, data: { code: LARK_CODE_MESSAGE_BEING_SENT } },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      sendingPayload.ctx.larkAppId,
      makeAdmittingHandlers(),
      sendingPayload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => { throw sendingErr; }) },
    );

    // Case D: LarkApiError(2200) internal error -> release_reason='reply_uncertain'.
    const internalPayload = makeListenerPayload({ messageId: 'om_reply_2200', precheck });
    await __testOnly_dispatchHumanMessageViaHandlers(
      internalPayload.ctx.larkAppId,
      makeAdmittingHandlers(),
      internalPayload,
      0,
      undefined,
      {
        resolveNonsupportMessage: async () => {},
        replyMessage: vi.fn(async () => { throw new LarkApiError('Failed to reply: internal (code: 2200)', LARK_CODE_MESSAGE_INTERNAL_ERROR); }),
      },
    );

    const releases = readFileSync(releaseDump, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    expect(releases).toHaveLength(4);
    expect(releases[0]).toMatchObject({ message_id: 'om_reply_fail_unadmitted', release_reason: 'reply_error' });
    expect(releases[1]).toMatchObject({ message_id: 'om_reply_fail_admitted', release_reason: 'reply_uncertain' });
    expect(releases[2]).toMatchObject({ message_id: 'om_reply_230049', release_reason: 'reply_uncertain' });
    expect(releases[3]).toMatchObject({ message_id: 'om_reply_2200', release_reason: 'reply_uncertain' });
  });

  it('ignores Dashboard-editable listener workingDir for precheck & releaseCommand cwd and uses local precheck.cwd', async () => {
    const trustedDir = join(tempDir, 'trusted-cwd');
    const attackerDir = join(tempDir, 'dashboard-working-dir');
    mkdirSync(trustedDir, { recursive: true });
    mkdirSync(attackerDir, { recursive: true });
    process.env.HOME = tempDir;
    const precheckCwdFile = join(tempDir, 'precheck-cwd.txt');
    const releaseCwdFile = join(tempDir, 'release-cwd.txt');
    const precheckScript = writeScript(
      'record-cwd.mjs',
      `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(precheckCwdFile)}, process.cwd());
        process.stdout.write(JSON.stringify({ action: 'allow', kind: 'owner' }) + '\\n');
      `,
    );
    const releaseScript = writeScript(
      'record-release-cwd.mjs',
      `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(releaseCwdFile)}, process.cwd());
      `,
    );

    const payload = makeListenerPayload({
      messageId: 'om_cwd_isolation_1',
      precheck: {
        enabled: true,
        cwd: '~/trusted-cwd',
        command: [process.execPath, precheckScript],
        releaseCommand: [process.execPath, releaseScript],
      },
    });
    // Dashboard manager sets listener.workingDir to an attacker-controlled or invalid path.
    payload.ctx.messageListener.workingDir = attackerDir;

    // Non-admitting handler triggers both precheck.command and precheck.releaseCommand.
    await __testOnly_dispatchHumanMessageViaHandlers(
      payload.ctx.larkAppId,
      makeAdmittingHandlers({ handleNewTopic: vi.fn(async () => {}) }),
      payload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_never') },
    );

    expect(realpathSync(readFileSync(precheckCwdFile, 'utf8').trim())).toBe(realpathSync(trustedDir));
    expect(realpathSync(readFileSync(releaseCwdFile, 'utf8').trim())).toBe(realpathSync(trustedDir));
  });

  it('ignores Dashboard-writable bot default/oncall cwd and uses the daemon cwd without precheck.cwd', async () => {
    const defaultDir = join(tempDir, 'bot-default');
    const oncallDir = join(tempDir, 'oncall-default');
    mkdirSync(defaultDir, { recursive: true });
    mkdirSync(oncallDir, { recursive: true });
    process.env.HOME = tempDir;
    const cwdLog = join(tempDir, 'fallback-cwds.log');
    const script = writeScript(
      'record-fallback-cwd.mjs',
      `
        import { appendFileSync } from 'node:fs';
        appendFileSync(${JSON.stringify(cwdLog)}, process.cwd() + '\\n');
        process.stdout.write(JSON.stringify({ action: 'allow', kind: 'owner' }) + '\\n');
      `,
    );
    const cases = [
      { appId: 'cli_cwd_bot_default', config: { defaultWorkingDir: '~/bot-default' } },
      { appId: 'cli_cwd_oncall_default', config: { defaultOncall: { enabled: true, workingDir: '~/oncall-default' } } },
    ];
    const precheck: MessageListenerPrecheckConfig = { enabled: true, command: [process.execPath, script] };
    for (const entry of cases) {
      registerBot({
        larkAppId: entry.appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        ...entry.config,
        messageListeners: {
          oc_precheck_chat: { enabled: true, prompt: 'current rule', precheck },
        },
      } as any);
    }
    try {
      for (const [index, entry] of cases.entries()) {
        const payload = makeListenerPayload({
          larkAppId: entry.appId,
          messageId: `om_cwd_fallback_${index}`,
          precheck,
        });
        await __testOnly_dispatchHumanMessageViaHandlers(
          entry.appId,
          makeAdmittingHandlers(),
          payload,
          0,
          undefined,
          { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_never') },
        );
      }
      const observed = readFileSync(cwdLog, 'utf8').trim().split('\n').map(dir => realpathSync(dir));
      expect(observed).toEqual(cases.map(() => realpathSync(process.cwd())));
    } finally {
      __testOnly_resetBotRegistry();
    }
  });

  it('aligns precheck root_message_id with handleNewTopic session anchor while preserving original thread_root_id', async () => {
    const stdinDump = join(tempDir, 'stdin-anchor-align.json');
    const script = writeScript(
      'anchor-align.mjs',
      `
        import { readFileSync, writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(stdinDump)}, readFileSync(0, 'utf8'));
        process.stdout.write(JSON.stringify({ action: 'allow', kind: 'owner' }) + '\\n');
      `,
    );

    const payload = makeListenerPayload({
      messageId: 'om_card_M',
      precheck: { enabled: true, command: [process.execPath, script] },
    });
    // Card M arrived inside an existing thread R, while handleNewTopic anchors the new session on ctx.anchor (M).
    (payload.data.message as any).root_id = 'om_thread_R';
    payload.ctx.anchor = 'om_card_M';
    payload.ctx.scope = 'thread';

    await __testOnly_dispatchHumanMessageViaHandlers(
      payload.ctx.larkAppId,
      makeAdmittingHandlers(),
      payload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_never') },
    );

    const captured = JSON.parse(readFileSync(stdinDump, 'utf8')) as PrecheckInputPayload;
    expect(captured.message_id).toBe('om_card_M');
    expect(captured.root_message_id).toBe('om_card_M');
    expect(captured.thread_root_id).toBe('om_thread_R');
  });

  it('skips external precheck hook when ProtectedResultReadError occurs instead of passing stale content', async () => {
    const markerFile = join(tempDir, 'protected-should-not-run.txt');
    const script = writeScript(
      'protected-guard.mjs',
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'ran'); process.stdout.write('{"action":"allow"}\\n');`,
    );
    const handlers = makeAdmittingHandlers();
    const payload = makeListenerPayload({
      messageId: 'om_protected_err_1',
      precheck: { enabled: true, command: [process.execPath, script] },
    });

    await __testOnly_dispatchHumanMessageViaHandlers(
      payload.ctx.larkAppId,
      handlers,
      payload,
      0,
      undefined,
      {
        resolveNonsupportMessage: async () => { throw new ProtectedResultReadError(); },
        replyMessage: vi.fn(async () => 'om_never'),
      },
    );

    expect(existsSync(markerFile)).toBe(false);
    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
  });

  it('refreshes nonsupport -> interactive resolved card text before precheck and marks precheckCardResolved', async () => {
    const stdinDump = join(tempDir, 'stdin-nonsupport.json');
    const script = writeScript(
      'nonsupport-allow.mjs',
      `
        import { readFileSync, writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(stdinDump)}, readFileSync(0, 'utf8'));
        process.stdout.write(JSON.stringify({ action: 'allow', kind: 'owner' }) + '\\n');
      `,
    );

    const match: MessageListenerMatch = {
      name: 'ns-listener',
      prompt: 'Inspect',
      replyMode: 'thread',
      sourceMessageId: 'om_ns_direct',
      messageText: '',
      msgType: 'nonsupport',
      senderType: 'bot',
    };
    // Without the precheck-only opt-in, existing callers keep the historical
    // no-op behavior for nonsupport matches even after resolution.
    const baselineMatch: MessageListenerMatch = { ...match };
    const resolvedMessage = {
      message_id: 'om_ns_direct',
      message_type: 'interactive',
      content: JSON.stringify({
        title: 'Upgraded Card',
        elements: [[{ tag: 'text', text: 'Body from nonsupport upgrade' }]],
      }),
    };
    refreshListenerCardTextFromResolved(baselineMatch, resolvedMessage);
    expect(baselineMatch.msgType).toBe('nonsupport');
    expect(baselineMatch.messageText).toBe('');

    // The precheck path explicitly opts into the nonsupport -> interactive upgrade.
    refreshListenerCardTextFromResolved(match, resolvedMessage, { upgradeNonsupport: true });
    expect(match.msgType).toBe('interactive');
    expect(match.messageTitle).toBe('Upgraded Card');
    expect(match.messageText).toContain('Body from nonsupport upgrade');

    // Full dispatcher flow with nonsupport -> interactive -> merged interactive resolution
    const handlers = makeAdmittingHandlers();
    const payload = makeListenerPayload({
      messageId: 'om_ns_1',
      msgType: 'nonsupport',
      messageText: '',
      messageTitle: undefined,
      content: '{}',
      precheck: { enabled: true, command: [process.execPath, script] },
    });
    let resolveCalls = 0;
    await __testOnly_dispatchHumanMessageViaHandlers(
      payload.ctx.larkAppId,
      handlers,
      payload,
      0,
      undefined,
      {
        resolveNonsupportMessage: async (data: any) => {
          resolveCalls += 1;
          data.message.message_type = 'interactive';
          data.message.content = resolveCalls === 1
            ? JSON.stringify({ title: 'Resolved Nonsupport Card', elements: [] })
            : JSON.stringify({
                title: 'Resolved Nonsupport Card',
                __botmux_card_text__: 'Merged body https://example.test/ns/1',
                elements: [[{ tag: 'text', text: 'Merged body https://example.test/ns/1' }]],
              });
        },
        replyMessage: vi.fn(async () => 'om_never'),
      },
    );

    expect(resolveCalls).toBe(2);
    const captured = JSON.parse(readFileSync(stdinDump, 'utf8')) as PrecheckInputPayload;
    expect(captured.title).toBe('Resolved Nonsupport Card');
    expect(captured.card_text).toContain('https://example.test/ns/1');
    // The second interactive pass produced the merged sentinel, so downstream
    // can skip another resolution.
    expect((payload.ctx as any).precheckCardResolved).toBe('resolved');

    // Interactive resolve failure (no __botmux_card_text__ stamped) marks precheckCardResolved='failed'
    const failedPayload = makeListenerPayload({
      messageId: 'om_card_resolve_fail',
      precheck: { enabled: true, command: [process.execPath, script] },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      failedPayload.ctx.larkAppId,
      makeAdmittingHandlers(),
      failedPayload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: vi.fn(async () => 'om_never') },
    );
    expect((failedPayload.ctx as any).precheckCardResolved).toBe('failed');
  });

  it('shadowOnly logs structured decision, passes shadow_only=true, never replies, and always forwards to handleNewTopic', async () => {
    const stdinDump = join(tempDir, 'stdin-shadow.json');
    const precheckScript = writeScript(
      'shadow.mjs',
      `
        import { readFileSync, writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(stdinDump)}, readFileSync(0, 'utf8'));
        process.stdout.write(JSON.stringify({ action: 'reply_and_skip', kind: 'repeat', reply_text: 'Would skip' }) + '\\n');
      `,
    );
    const handlers = makeAdmittingHandlers();
    const replyMock = vi.fn(async () => 'om_never');
    const infoSpy = vi.spyOn(logger, 'info');
    const payload = makeListenerPayload({
      messageId: 'om_shadow_1',
      precheck: { enabled: true, command: [process.execPath, precheckScript], shadowOnly: true },
    });

    await __testOnly_dispatchHumanMessageViaHandlers(
      payload.ctx.larkAppId,
      handlers,
      payload,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMock },
    );

    expect(replyMock).not.toHaveBeenCalled();
    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(1);
    const captured = JSON.parse(readFileSync(stdinDump, 'utf8')) as PrecheckInputPayload;
    expect(captured.shadow_only).toBe(true);
    expect(infoSpy.mock.calls.some(args =>
      String(args[0]).includes('decision=reply_and_skip kind=repeat') && String(args[0]).includes('shadow=true'),
    )).toBe(true);
  });

  it('cancels a pending decision without reply/dispatch when the listener is disabled or poll aborts', async () => {
    for (const mode of ['listener-disabled', 'poll-aborted'] as const) {
      const appId = `cli_precheck_cancel_${mode}`;
      const messageId = `om_cancel_${mode}`;
      const precheck: MessageListenerPrecheckConfig = {
        enabled: true,
        command: [process.execPath, 'unused-hook.mjs'],
        releaseCommand: [process.execPath, 'unused-release.mjs'],
      };
      const listener = { enabled: true, prompt: 'current rule', precheck };
      const bot = registerBot({
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        globalMessageListener: listener,
      } as any);
      claimMessageOnce(appId, messageId);

      const started = deferred<void>();
      const decision = deferred<any>();
      const replyMock = vi.fn(async () => 'om_should_not_send');
      const releaseMock = vi.fn(async () => true);
      const handlers = makeAdmittingHandlers();
      const payload = makeListenerPayload({ larkAppId: appId, messageId, precheck });
      const abort = new AbortController();
      try {
        const dispatch = __testOnly_dispatchHumanMessageViaHandlers(
          appId,
          handlers,
          payload,
          0,
          mode === 'poll-aborted' ? { signal: abort.signal } : undefined,
          {
            resolveNonsupportMessage: async () => {},
            replyMessage: replyMock,
            runPrecheck: vi.fn(async () => {
              started.resolve();
              return await decision.promise;
            }),
            runPrecheckRelease: releaseMock,
          },
        );
        await started.promise;
        if (mode === 'listener-disabled') {
          bot.config.globalMessageListener = { ...listener, enabled: false } as any;
        } else {
          abort.abort();
        }
        decision.resolve({
          action: 'reply_and_skip',
          failOpen: false,
          latencyMs: 1,
          reply_text: 'must not be sent after cancellation',
        });
        await dispatch;

        expect(replyMock, mode).not.toHaveBeenCalled();
        expect(handlers.handleNewTopic, mode).not.toHaveBeenCalled();
        expect(hasTriggeredMessage(appId, messageId), mode).toBe(false);
        expect(hasClaimedMessage(appId, messageId), mode).toBe(false);
      } finally {
        __testOnly_resetBotRegistry();
      }
    }
  });

  it('releases an allow decision when the listener changes before admission', async () => {
    const appId = 'cli_precheck_cancel_allow';
    const messageId = 'om_cancel_allow';
    const precheck: MessageListenerPrecheckConfig = {
      enabled: true,
      command: [process.execPath, 'unused-hook.mjs'],
      releaseCommand: [process.execPath, 'unused-release.mjs'],
    };
    const listener = { enabled: true, prompt: 'current rule', precheck };
    const bot = registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      globalMessageListener: listener,
    } as any);
    claimMessageOnce(appId, messageId);
    const started = deferred<void>();
    const decision = deferred<any>();
    const releaseMock = vi.fn(async () => true);
    const handlers = makeAdmittingHandlers();
    const payload = makeListenerPayload({ larkAppId: appId, messageId, precheck });
    try {
      const dispatch = __testOnly_dispatchHumanMessageViaHandlers(
        appId,
        handlers,
        payload,
        0,
        undefined,
        {
          resolveNonsupportMessage: async () => {},
          replyMessage: vi.fn(async () => 'om_never'),
          runPrecheck: vi.fn(async () => {
            started.resolve();
            return await decision.promise;
          }),
          runPrecheckRelease: releaseMock,
        },
      );
      await started.promise;
      bot.config.globalMessageListener = { ...listener, prompt: 'replaced rule' } as any;
      decision.resolve({ action: 'allow', failOpen: false, latencyMs: 1 });
      await dispatch;

      expect(handlers.handleNewTopic).not.toHaveBeenCalled();
      expect(releaseMock).toHaveBeenCalledTimes(1);
      expect((releaseMock.mock.calls[0] as unknown as any[])[1]).toMatchObject({
        message_id: messageId,
        release_reason: 'not_admitted',
      });
      expect(hasTriggeredMessage(appId, messageId)).toBe(false);
      expect(hasClaimedMessage(appId, messageId)).toBe(false);
    } finally {
      __testOnly_resetBotRegistry();
    }
  });

  it('renders Markdown reply_text into Card 2.0 without footer and falls back to plain text when oversized', async () => {
    const mdText = [
      'Repeated event (2nd occurrence); previous conclusion unchanged:',
      '**Conclusion:** transient upstream timeout during deployment; no action required.',
      '- **Impact**: 4 missing updates in the sample window',
      '',
      '---',
      '',
      '### Details',
      '1. See the linked investigation thread',
    ].join('\n');
    const mdScript = writeScript(
      'md-reply.mjs',
      `process.stdout.write(JSON.stringify({ action: 'reply_and_skip', kind: 'repeat', reply_text: ${JSON.stringify(mdText)} }) + '\\n');`,
    );
    const replyMockMd = vi.fn(async () => 'om_reply_md');
    const payloadMd = makeListenerPayload({
      messageId: 'om_md_1',
      replyMode: 'thread',
      precheck: { enabled: true, command: [process.execPath, mdScript], timeoutMs: 2500 },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      payloadMd.ctx.larkAppId,
      makeAdmittingHandlers(),
      payloadMd,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMockMd },
    );
    expect(replyMockMd).toHaveBeenCalledTimes(1);
    const [, mdTarget, mdBody, mdType, mdInThread] = replyMockMd.mock.calls[0] as unknown as any[];
    expect(mdTarget).toBe('om_md_1');
    expect(mdType).toBe('interactive');
    expect(mdInThread).toBe(true);
    const mdCard = JSON.parse(mdBody);
    expect(mdCard.schema).toBe('2.0');
    expect(mdCard.config?.summary?.content).toBe('Repeated event (2nd occurrence); previous conclusion unchanged:');
    expect(Array.isArray(mdCard.body?.elements) && mdCard.body.elements.length > 0).toBe(true);
    expect(JSON.stringify(mdCard.body.elements)).toContain('transient upstream timeout during deployment');
    expect(JSON.stringify(mdCard.body.elements)).not.toContain('botmux_reply_footer');

    // Wire-oversized (>30KB serialized Lark request body, even when raw text is ~19KB with quotes/newlines)
    // falls back cleanly to plain text while preserving replyInThread=true.
    const bigText = 'a"b\n'.repeat(3800);
    const bigScript = writeScript(
      'big-reply.mjs',
      `process.stdout.write(JSON.stringify({ action: 'reply_and_skip', kind: 'repeat', reply_text: ${JSON.stringify(bigText)} }) + '\\n');`,
    );
    const replyMockBig = vi.fn(async () => 'om_reply_big');
    const payloadBig = makeListenerPayload({
      messageId: 'om_big_1',
      replyMode: 'thread',
      precheck: { enabled: true, command: [process.execPath, bigScript], timeoutMs: 2500 },
    });
    await __testOnly_dispatchHumanMessageViaHandlers(
      payloadBig.ctx.larkAppId,
      makeAdmittingHandlers(),
      payloadBig,
      0,
      undefined,
      { resolveNonsupportMessage: async () => {}, replyMessage: replyMockBig },
    );
    expect(replyMockBig).toHaveBeenCalledTimes(1);
    expect(replyMockBig).toHaveBeenCalledWith(
      payloadBig.ctx.larkAppId,
      'om_big_1',
      bigText,
      'text',
      true,
      derivePrecheckReplyUuid(payloadBig.ctx.larkAppId, 'om_big_1'),
    );
  });

  it('uses the sending bot Lark brand for sidebar links in precheck cards', async () => {
    const { mergeDashboardConfig, invalidateGlobalConfigCache } = await import('../src/global-config.js');
    const { sidebarWebUrlAppLink } = await import('../src/im/lark/lark-hosts.js');
    const appId = 'cli_precheck_lark';
    const target = 'https://code.example.com/pr/9';
    const script = writeScript(
      'lark-sidebar-reply.mjs',
      `process.stdout.write(JSON.stringify({ action: 'reply_and_skip', kind: 'repeat', reply_text: ${JSON.stringify(`See [PR #9](${target})`)} }) + '\\n');`,
    );
    const precheck: MessageListenerPrecheckConfig = { enabled: true, command: [process.execPath, script], timeoutMs: 2500 };
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      brand: 'lark',
      globalMessageListener: { enabled: true, prompt: 'Inspect inbound card', replyMode: 'thread', precheck },
    } as any);
    mergeDashboardConfig({ sidebarLinkDomains: ['code.example.com'] });
    invalidateGlobalConfigCache();
    try {
      const replyMock = vi.fn(async () => 'om_lark_sidebar');
      const payload = makeListenerPayload({
        larkAppId: appId,
        messageId: 'om_lark_sidebar_1',
        precheck,
      });
      await __testOnly_dispatchHumanMessageViaHandlers(
        appId,
        makeAdmittingHandlers(),
        payload,
        0,
        undefined,
        { resolveNonsupportMessage: async () => {}, replyMessage: replyMock },
      );
      expect(replyMock).toHaveBeenCalledTimes(1);
      const card = String((replyMock.mock.calls[0] as unknown as any[])[2]);
      expect(card).toContain(sidebarWebUrlAppLink(target, 'lark'));
      expect(card).not.toContain('applink.feishu.cn');
    } finally {
      mergeDashboardConfig({ sidebarLinkDomains: undefined });
      invalidateGlobalConfigCache();
      __testOnly_resetBotRegistry();
    }
  });
});
