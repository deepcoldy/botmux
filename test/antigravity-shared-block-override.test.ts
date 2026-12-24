import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../src/bot-registry.js';
import type { CommandHandlerDeps } from '../src/core/command-handler.js';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import { DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE } from '../src/core/existing-app-server.js';

const harness = {
  dataDir: '',
  botConfig: undefined as BotConfig | undefined,
  forkWorker: vi.fn(),
};

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { get dataDir() { return harness.dataDir; } },
    daemon: { backendType: 'pty', cliId: 'antigravity', workingDir: '~', workingDirs: ['~'] },
  },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => {
    if (!harness.botConfig) throw new Error('test bot is not configured');
    return {
      config: harness.botConfig,
      botName: 'Antigravity shared override test',
      botOpenId: 'ou_bot',
      resolvedAllowedUsers: [],
      resolvedBlockedUsers: [],
    };
  }),
  getAllBots: vi.fn(() => []),
  getBotOpenId: vi.fn(),
  getOwnerOpenId: vi.fn(),
  getBotClient: vi.fn(),
  getBotBrand: vi.fn(() => 'feishu'),
  findOncallChat: vi.fn(),
  effectiveDefaultWorkingDir: vi.fn(),
  effectiveBotDisplayName: vi.fn(),
  loadBotConfigs: vi.fn(() => []),
}));

// NOTE: i18n is intentionally NOT mocked here — this file guards the real
// t()/promptOverride() customization priority end to end through the handler.
import {
  antigravitySharedBindingForSession,
  startAntigravitySharedConversationSession,
} from '../src/core/command-handler.js';
import { setDefaultLocale, setPromptOverrideResolver } from '../src/i18n/index.js';
import { __testOnly_resetBotTurnMutationGates } from '../src/core/bot-turn-mutation-gate.js';
import { activeSessionKey } from '../src/core/types.js';
import type { AntigravitySharedConversationSummary } from '../src/services/antigravity-shared-server.js';
import * as sessionStore from '../src/services/session-store.js';

const APP_ID = 'cli_agy_override_test';
const CHAT_ID = 'oc_agy_override';
const ROOT_ID = 'om_agy_override';
const LEGACY_KEY = 'cmd.antigravity_shared_adopt.pending_mutation';
const conversation: AntigravitySharedConversationSummary = {
  conversationId: 'de944915-f46a-444e-a8e1-70afdd4fb7c4',
  title: 'Shared target',
};

let home: string;

beforeEach(() => {
  harness.dataDir = mkdtempSync(join(tmpdir(), 'botmux-agy-override-'));
  home = join(harness.dataDir, 'home');
  harness.botConfig = {
    larkAppId: APP_ID,
    larkAppSecret: 'test-secret',
    cliId: 'antigravity',
    backendType: 'pty',
    existingAppServer: { serverFile: DEFAULT_ANTIGRAVITY_CLI_SERVER_FILE },
    env: { HOME: home },
    allowedUsers: [],
    locale: 'zh',
  } as BotConfig;
  harness.forkWorker.mockReset();
  sessionStore.init(APP_ID);
  setDefaultLocale('zh');
  setPromptOverrideResolver(undefined);
});

afterEach(() => {
  setPromptOverrideResolver(undefined);
  setDefaultLocale('zh');
  __testOnly_resetBotTurnMutationGates();
  vi.restoreAllMocks();
  rmSync(harness.dataDir, { recursive: true, force: true });
});

function blockedFixture() {
  const session = sessionStore.createSession(CHAT_ID, ROOT_ID, 'Original topic', 'group', 'thread');
  session.larkAppId = APP_ID;
  session.backendType = 'pty';
  session.workingDir = harness.dataDir;
  session.principalLaneQueuedTurns = [{
    version: 1,
    turnId: 'om_lane_override',
    caller: { requestUserOpenId: 'ou_owner', senderType: 'user' },
    userPrompt: 'queued',
    title: 'queued',
    cliInput: { content: 'queued' },
    createdAt: '2026-12-21T00:00:00.000Z',
    resume: true,
    dispatchState: 'queued',
  }] as Session['principalLaneQueuedTurns'];
  sessionStore.updateSession(session);

  const ds = {
    session,
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: APP_ID,
    chatId: CHAT_ID,
    chatType: 'group',
    scope: 'thread',
    workingDir: harness.dataDir,
    spawnedAt: Date.now(),
    cliVersion: '1.6.1',
    lastMessageAt: Date.now(),
    hasHistory: false,
  } as DaemonSession;
  const activeSessions = new Map<string, DaemonSession>([[activeSessionKey(ds), ds]]);
  const replies: string[] = [];
  const deps: CommandHandlerDeps = {
    activeSessions,
    forkWorkerForSharedAdopt: harness.forkWorker,
    sessionReply: vi.fn(async (_rootId, content) => {
      replies.push(String(content));
      return 'om_test_reply';
    }),
    getActiveCount: () => activeSessions.size,
    lastRepoScan: new Map(),
  };
  const sourceBinding = antigravitySharedBindingForSession(ds, harness.botConfig!);
  return { ds, deps, replies, sourceBinding };
}

describe('Antigravity shared adopt refusal customization priority', () => {
  it('keeps a saved override of the legacy pending_mutation key above owner-specific wording', async () => {
    setPromptOverrideResolver((key) => (key === LEGACY_KEY ? 'CUSTOM_REFUSAL' : undefined));
    const input = blockedFixture();

    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, input.sourceBinding);

    expect(harness.forkWorker).not.toHaveBeenCalled();
    expect(input.replies).toHaveLength(1);
    expect(input.replies[0]).toBe('CUSTOM_REFUSAL');
  });

  it('uses the owner-specific default when no override exists (positive control)', async () => {
    const input = blockedFixture();

    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, input.sourceBinding);

    expect(harness.forkWorker).not.toHaveBeenCalled();
    expect(input.replies).toHaveLength(1);
    expect(input.replies[0]).toContain('排队中的消息');
    expect(input.replies[0]).toContain('不能切换 Antigravity 共享对话');
    expect(input.replies[0]).not.toContain('CUSTOM_REFUSAL');
  });

  it('keeps an explicit empty-string override (suppress) instead of falling back', async () => {
    // t() renders an empty override as ''; the priority operator must be ??
    // (nullish), not ||, so '' is preserved rather than replaced by the default.
    setPromptOverrideResolver((key) => (key === LEGACY_KEY ? '' : undefined));
    const input = blockedFixture();

    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, input.sourceBinding);

    expect(harness.forkWorker).not.toHaveBeenCalled();
    expect(input.replies).toHaveLength(1);
    expect(input.replies[0]).toBe('');
  });

  it('resolves the legacy override in the active locale', async () => {
    setDefaultLocale('en');
    setPromptOverrideResolver((key, loc) => (key === LEGACY_KEY && loc === 'en' ? 'CUSTOM_REFUSAL_EN' : undefined));
    const input = blockedFixture();

    await startAntigravitySharedConversationSession(conversation, input.ds, input.deps, APP_ID, input.sourceBinding);

    expect(input.replies).toHaveLength(1);
    expect(input.replies[0]).toBe('CUSTOM_REFUSAL_EN');
  });
});
