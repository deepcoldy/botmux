/**
 * Unit tests for command-handler: DAEMON_COMMANDS set and handleCommand routing.
 *
 * All external dependencies are mocked. Tests verify that each /slash command
 * dispatches to the correct handler logic and calls the right deps methods.
 *
 * Run:  pnpm vitest run test/command-handler.test.ts
 */
// Must stay the first import: this file fakes node:fs, so refuse to run outside
// the data-dir fence instead of touching live botmux data (see the helper).
import './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from 'vitest';
import * as primaryContracts from '../src/core/session-contract-primary.js';
import { legacyTMatesResidualClause } from '../src/core/legacy-tmates.js';

const sessionTagCommandMocks = vi.hoisted(() => ({
  snapshot: vi.fn(),
  resend: vi.fn(),
  clear: vi.fn(),
  clearViaSubmit: vi.fn(async () => 'cleared' as const),
}));

vi.mock('../src/services/session-tag.js', () => ({
  sessionTagSnapshot: sessionTagCommandMocks.snapshot,
  resendSessionTagCard: sessionTagCommandMocks.resend,
  clearSessionTag: sessionTagCommandMocks.clear,
  clearSessionTagViaSubmit: sessionTagCommandMocks.clearViaSubmit,
}));

vi.mock('../src/services/feed-group-tagger.js', () => ({
  tagClosedSessionGroup: vi.fn(async () => ({ status: 'skipped' })),
}));
import { tagClosedSessionGroup } from '../src/services/feed-group-tagger.js';


vi.mock('../src/core/dismiss-command.js', () => ({
  dismissSessionGroup: vi.fn(async () => ({
    status: 'confirm', state: 'a'.repeat(64), disbandState: 'a'.repeat(64), keepChatState: 'b'.repeat(64), sessions: [],
  })),
  proveChatRetention: vi.fn(async () => 'retained'),
}));
import { dismissSessionGroup, proveChatRetention } from '../src/core/dismiss-command.js';
vi.mock('../src/services/session-groups-store.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/services/session-groups-store.js')>();
  return { ...actual, isSessionGroup: vi.fn(actual.isSessionGroup) };
});
import { isSessionGroup } from '../src/services/session-groups-store.js';

// ─── Mock external modules ──────────────────────────────────────────────────

// Command routing must not load or start a native terminal through transitive imports.
vi.mock('../src/utils/pty.js', () => ({ spawn: vi.fn(() => { throw new Error('unexpected native terminal spawn'); }) }));

// Mock node builtins that command-handler imports directly
// Global bot registry as seen via bots-info.json (the deployment-wide source the
// /group election reads). Two bots, distinct names — the realistic chat shape.
const BOTS_INFO = [
  { larkAppId: 'app-1', botOpenId: 'ou_claude', botName: 'Claude', cliId: 'claude-code' },
  { larkAppId: 'app-2', botOpenId: 'ou_codex', botName: 'Codex', cliId: 'codex' },
];

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const { dirname, resolve, sep } = await import('node:path');
  return {
    ...actual,
    existsSync: vi.fn((path) => {
      // /botconfig uses real temporary bots.json fixtures. Keep existence checks
      // in that directory real too: claiming every optional sidecar exists makes
      // the real persistence path try to lstat/read files the fixture never made.
      const botsFile = process.env.BOTS_CONFIG;
      if (botsFile && typeof path === 'string'
          && resolve(path).startsWith(dirname(resolve(botsFile)) + sep)) {
        return actual.existsSync(path);
      }
      return true;
    }),
    statSync: vi.fn(() => ({ isDirectory: () => true })),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn((p: any, ...rest: any[]) => {
      if (typeof p === 'string' && p.includes('bots-info.json')) return JSON.stringify(BOTS_INFO);
      return (actual.readFileSync as any)(p, ...rest);
    }),
  };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: vi.fn(() => '/home/testuser') };
});

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    daemon: { workingDir: '~', backendType: 'pty', cliId: 'claude-code' },
    session: (() => {
      let override: string | undefined;
      return {
        get dataDir() { return override ?? process.env.SESSION_DATA_DIR ?? '/fake/data'; },
        set dataDir(value: string) { override = value; },
      };
    })(),
  },
}));

// command-handler's cross-daemon calls are authenticated in production. These
// unit tests exercise relay orchestration with a stubbed global fetch, so keep
// that seam while bypassing host-secret filesystem setup.
vi.mock('../src/core/daemon-ipc-auth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/daemon-ipc-auth.js')>();
  return {
    ...actual,
    fetchDaemonIpc: (port: number, path: string, init?: RequestInit) =>
      fetch(`http://127.0.0.1:${port}${path}`, init),
  };
});

vi.mock('../src/global-config.js', () => ({
  readGlobalConfig: vi.fn(() => ({})),
  readGlobalConfigBestEffort: vi.fn(() => ({})),
  readRawGlobalSessionEnv: vi.fn(() => undefined),
  // The empty machine config has no raw secret names to redact. Keep title
  // admission's real isolation checks active instead of failing on a missing mock export.
  configuredProtectedMcpEnvKeys: vi.fn(() => []),
  isRemoteAccessEnabled: vi.fn(() => false),
  // Workflow feature defaults ON (production default) so /help renders the
  // workflow section as before; the gate itself is covered in workflow-feature-gate.test.ts.
  isWorkflowFeatureEnabled: vi.fn(() => true),
  // repoPickerScanOptions is the shared helper command-handler depends on;
  // default to legacy (include worktrees), overridden per-test.
  repoPickerScanOptions: vi.fn(() => ({ includeWorktrees: true })),
}));

// Mock role/profile stores so /role routing tests assert on calls (no real FS).
vi.mock('../src/core/role-resolver.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/role-resolver.js')>(),
  MAX_ROLE_BYTES: 32 * 1024,
  writeRoleFile: vi.fn(),
  deleteRoleFile: vi.fn(() => true),
  resolveRoleFile: vi.fn(() => null),
  resolveRole: vi.fn(() => ({ content: null, source: 'none', compositionMode: 'replace', effectiveTruncated: false })),
  readRoleFileStrict: vi.fn(() => ({ kind: 'missing' })),
  writeRoleComposition: vi.fn(),
  resolveTeamRoleFile: vi.fn(() => null),
  writeTeamRoleFile: vi.fn(),
  deleteTeamRoleFile: vi.fn(() => true),
}));
vi.mock('../src/services/bot-profile-store.js', () => ({
  getBotCapability: vi.fn(() => null),
  setBotCapability: vi.fn(),
  clearBotCapability: vi.fn(() => true),
}));
vi.mock('../src/services/role-profile-store.js', () => ({
  deleteRoleProfileEntry: vi.fn(() => true),
  deleteRoleProfileIfEmpty: vi.fn(() => true),
  isValidRoleProfileId: vi.fn((id: string) => /^[A-Za-z0-9._-]{1,64}$/.test(id)),
  listRoleProfileEntries: vi.fn(() => []),
  listRoleProfiles: vi.fn(() => []),
  MAX_ROLE_PROFILE_ENTRY_BYTES: 4096,
  readRoleProfileEntry: vi.fn(() => null),
  writeRoleProfileEntry: vi.fn(),
}));

// Shells out to `bytedcli`; these tests are about what /status and /login SAY,
// not about the real CLI being installed and logged in.
vi.mock('../src/services/bytedcli-auth.js', () => ({
  hasBytedcliHome: vi.fn(async () => false),
  startBytedcliLogin: vi.fn(async () => ({
    state: 'challenge' as const,
    challenge: { authUrl: 'https://cloud.example.com/auth?state=x', completeToken: 'tok-1' },
  }) as import('../src/services/bytedcli-auth.js').BytedcliLoginStart),
  completeBytedcliLogin: vi.fn(async () => ({ state: 'authorized' as const })),
  describeBytedcliAuth: vi.fn(async () => ({ state: 'needs-login' as const })),
  pendingBytedcliChallenge: vi.fn(() => null),
}));

// The Meego login runs the CLI too.
vi.mock('../src/services/meego-auth.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/meego-auth.js')>(),
  requestMeegoLogin: vi.fn(async () => ({ state: 'link' as const, authUrl: 'https://meego.example/device?code=M1' })),
}));

// lark-cli per-person HOME auth likewise shells out; script the verdicts.
// Platform credential source: controls whether this "machine" is bound.
vi.mock('../src/platform/credential-grant-client.js', () => ({
  platformCredentialsUrl: vi.fn((): string | null => null),
}));
vi.mock('../src/services/lark-cli-auth.js', () => ({
  beginLarkCliLogin: vi.fn(async () => ({ authUrl: 'https://lark.example.com/device' })),
  completeLarkCliLogin: vi.fn(async () => ({ state: 'failed' as const, detail: 'no active login — please start again' })),
  pendingLarkCliChallenge: vi.fn(() => null),
  hasLarkCliHome: vi.fn(() => false),
}));

vi.mock('../src/bot-registry.js', () => ({ normalizeCostDisplay: () => 'off', resolveCostDisplay: () => 'off', DEFAULT_COST_DISPLAY: 'off',
  loadBotConfigs: vi.fn(() => [{ larkAppId: 'app-1' }, { larkAppId: 'app-2' }]),
  loadBotConfigsCached: vi.fn(() => []),
  normalizeUsageDisplay: (cfg: { usageDisplay?: string }) => cfg.usageDisplay ?? 'streaming',
  getBot: vi.fn((id: string = 'app-1') => ({
    botName: id === 'app-2' ? 'Codex' : 'Claude',
    config: {
      larkAppId: id,
      larkAppSecret: 'secret-1',
      cliId: id === 'app-2' ? ('codex' as const) : ('claude-code' as const),
      workingDir: '~/projects',
      workingDirs: ['~/projects'],
    },
  })),
  findOncallChat: vi.fn(() => undefined),
  effectiveBotDisplayName: (state: any) => state.config.displayName || state.botName || state.config.larkAppId,
  effectiveDefaultWorkingDir: vi.fn((cfg: any) =>
    cfg?.defaultWorkingDir
    || (cfg?.defaultOncall?.enabled ? cfg?.defaultOncall?.workingDir : undefined)
    || undefined),
  readBotSkillPolicy: vi.fn((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const r = raw as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    if (Array.isArray(r.include)) out.include = r.include.filter((item) => typeof item === 'string' && item.startsWith('skill:'));
    return Object.keys(out).length ? out : undefined;
  }),
  getLoadedConfigPath: vi.fn(() => process.env.BOTS_CONFIG),
  // Provenance of the above (see core/config-dir.ts). A path resolved from
  // BOTS_CONFIG was really parsed, so it is 'loaded'; undefined when there is
  // no path at all.
  getLoadedConfigProvenance: vi.fn(() => (process.env.BOTS_CONFIG ? 'loaded' : undefined)),
  // Production runs ONE daemon per bot, so getAllBots() sees only this process's
  // own bot. Default to the Claude process; the split-brain test overrides this
  // to prove the /group election does NOT depend on getAllBots().
  getAllBots: vi.fn(() => [
    {
      botName: 'Claude',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'claude-code' as const,
        workingDir: '~/projects',
      },
    },
  ]),
  getBotOpenId: vi.fn((id: string = 'app-1') => (id === 'app-2' ? 'ou_codex' : 'ou_claude')),
  // /term (and /card) gate on this. Default owner is ou_owner; tests flip the
  // sender to ou_owner / a non-owner to exercise the gate.
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
  getStrictOwnerOpenId: vi.fn(() => 'ou_owner'),
  // Hot-apply hooks the real setBotAllowedUsers calls after a successful write.
  republishResolvedAllowedUsersDescriptor: vi.fn(),
  scheduleAllowedUsersResolveRetryFromMutation: vi.fn(),
}));

vi.mock('../src/utils/allowed-users-cache.js', () => ({
  allowedUsersCachePath: vi.fn(() => '/fake/data/allowed-users-cache.json'),
  readAllowedUsersResolveCache: vi.fn(() => ({})),
  writeAllowedUsersResolveCache: vi.fn(),
}));

vi.mock('../src/services/session-store.js', () => ({
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  clearLegacyTMatesRetirementNotice: vi.fn(),
  createSessionWithOwnedMutation: vi.fn(),
  createSession: vi.fn((_chatId: string, _rootId: string, title: string, chatType: string, scope?: 'thread' | 'chat') => ({
    sessionId: 'new-session-123',
    chatId: _chatId,
    rootMessageId: _rootId,
    scope,
    title,
    status: 'active' as const,
    createdAt: new Date().toISOString(),
    chatType,
  })),
  updateSession: vi.fn(),
  getSession: vi.fn(() => undefined),
  findActiveChatScopeSessionsByChat: vi.fn(() => []),
  findActiveSessionsByChatStrict: vi.fn(() => []),
  findActiveSessionsByWorkingDir: vi.fn(() => []),
  findActiveSessionsByWorkingDirStrict: vi.fn(() => []),
  getOwnedSession: vi.fn(() => undefined),
  resolvePrincipalLaneForIngress: vi.fn(() => ({ status: 'missing' })),
  hydratePrincipalLaneForIngress: vi.fn(async () => ({ status: 'missing', reason: 'lane_missing' })),
  retirePrincipalLane: vi.fn(() => ({ status: 'retired' })),
  listSessions: vi.fn(() => []),
  listSessionsStrict: vi.fn(() => []),
  collectBotmuxSessionIdentities: vi.fn(() => new Set<string>()),
}));

vi.mock('../src/services/schedule-store.js', () => ({
  listTasks: vi.fn(() => []),
}));

vi.mock('../src/core/scheduler.js', () => ({
  getRuntimeTasksStrict: vi.fn(() => []),
  resolveTaskExecutionPosition: vi.fn(task => task.executionPosition),
  removeTask: vi.fn(),
  enableTask: vi.fn(),
  disableTask: vi.fn(),
  runTaskNow: vi.fn(),
  getRuntimeTask: vi.fn(),
  parseNaturalSchedule: vi.fn().mockReturnValue(null),
  parseSchedule: vi.fn(),
  getNextRun: vi.fn(),
  addTask: vi.fn(),
  extractDeliveryMode: vi.fn((prompt: string) => ({ deliver: 'origin' as const, prompt })),
  extractScheduleModifiers: vi.fn((prompt: string) => ({ deliver: 'origin' as const, silent: false, prompt })),
}));

vi.mock('../src/core/project-group-command.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/project-group-command.js')>();
  return { ...actual, runProjectGroupSlashCommand: vi.fn(actual.runProjectGroupSlashCommand) };
});

vi.mock('../src/core/group-context-command.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/group-context-command.js')>();
  return { ...actual, runGroupContextSlashCommand: vi.fn(actual.runGroupContextSlashCommand) };
});

vi.mock('../src/services/project-scanner.js', () => ({
  scanProjects: vi.fn(() => []),
  scanMultipleProjects: vi.fn(() => []),
  describeProjectDir: vi.fn(() => null),
}));

vi.mock('../src/services/git-worktree.js', () => ({
  createRepoWorktree: vi.fn(),
  isValidBranchName: vi.fn(async (name: string) => !name.includes('..') && !name.includes(' ')),
  pushWorktreeBranch: vi.fn(async () => {}),
  isLinkedWorktree: vi.fn(async () => false),
  mainWorktreeFor: vi.fn(async () => '/home/testuser/project'),
  worktreeRootFor: vi.fn(async (dir: string) => dir),
  withWorktreeTargetLock: vi.fn(async (_path: string, fn: () => Promise<unknown>) => fn()),
  removeRepoWorktree: vi.fn(async () => {}),
  // The recovery card asks where a deleted worktree came from; none here.
  resolveDeletedWorktreeOrigin: vi.fn(async () => null),
  worktreeSafetyStatus: vi.fn(async () => ({
    dirty: false,
    dirtyCount: 0,
    dirtyFiles: [],
    uncommittedCount: 0,
    uncommittedFiles: [],
    ignoredCount: 0,
    ignoredFiles: [],
    ahead: 0,
    unpushedCommits: [],
    fingerprint: 'clean-state',
  })),
}));

vi.mock('../src/services/worktree-slug-ai.js', () => ({
  worktreeSlugFromContextAI: vi.fn(async (title?: string, firstPrompt?: string) => {
    const text = title?.trim() || firstPrompt?.trim();
    return text?.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }),
}));

vi.mock('../src/im/lark/card-builder.js', () => ({
  buildRepoSelectCard: vi.fn(() => '{"card":"json"}'),
  buildAdoptSelectCard: vi.fn(() => '{"card":"adopt-select"}'),
  buildCodexAppThreadSelectCard: vi.fn(() => '{"card":"codex-app-thread-select"}'),
  buildAdoptBlockedCard: vi.fn((rootId: string, sessionId: string, cliId?: string) => JSON.stringify({
    header: { title: { content: '⚠️ adopt blocked' } },
    elements: [
      { tag: 'markdown', content: 'waiting for repository selection' },
      { tag: 'action', actions: [{ tag: 'button', type: 'danger', value: { action: 'close', root_id: rootId, session_id: sessionId, cli_id: cliId ?? 'claude-code' } }] },
    ],
  })),
  buildSessionClosedCard: vi.fn(
    (sid: string) =>
      `{"header":{"title":{"content":"🛑 会话已关闭"}},"action":"resume","cmd":"botmux resume ${sid.substring(0, 12)}"}`,
  ),
  buildForkPanelCard: vi.fn((children: any[]) => JSON.stringify({ children })),
  buildSlashListCard: vi.fn((params: any) => JSON.stringify(params)),
  buildRelayPickerCard: vi.fn(
    (entries: any[], targetChatId: string, rootMessageId: string, _invokerOpenId?: string, _locale?: any, _state?: any, targetScope?: string, targetChatType?: string, visibility?: string) => JSON.stringify({
      schema: '2.0',
      body: {
        elements: entries.length === 0 ? [
          { tag: 'markdown', content: 'empty' },
        ] : entries.map((e: any) => ({
          tag: 'interactive_container',
          behaviors: [{
            type: 'callback',
            value: { action: 'relay_select', session_id: e.sessionId, target_chat_id: targetChatId, root_id: rootMessageId, target_scope: targetScope ?? 'chat', target_chat_type: targetChatType ?? 'group', visibility: visibility ?? 'public' },
          }],
          elements: [{ tag: 'markdown', content: `**${e.title}**\n${e.chatMode ?? 'group'}\n${e.chatLabel}` }],
        })),
      },
    }),
  ),
  getCliDisplayName: vi.fn((id: string) => {
    const names: Record<string, string> = {
      'claude-code': 'Claude',
      'aiden': 'Aiden',
    };
    return names[id] ?? id;
  }),
}));

vi.mock('../src/setup/owner-identity.js', () => ({
  detectUnusableOwnerEntries: vi.fn(async () => []),
}));

vi.mock('../src/im/lark/client.js', () => ({
  resolveUserUnionId: vi.fn(async () => ({})),
  // ou_ passes through literally (the reason the owner-identity probe exists);
  // on_xxx → ou_xxx (except on_ghost); emails/mobiles stay unresolved here
  // (modeling a definitive miss). Used by the real setBotAllowedUsers behind /botconfig.
  resolveAllowedUsersWithMap: vi.fn(async (_appId: string, raw: string[]) => {
    const map = new Map<string, string>();
    const entryStatus = new Map<string, 'resolved' | 'transient' | 'definitive'>();
    const resolved: string[] = [];
    for (const v of raw) {
      // on_ghost models a union_id the target app cannot see (e.g. 41050) → definitive drop.
      const id = v.startsWith('ou_') ? v : v.startsWith('on_') && v !== 'on_ghost' ? 'ou_' + v.slice(3) : undefined;
      if (id) { resolved.push(id); map.set(v, id); entryStatus.set(v, 'resolved'); }
      else entryStatus.set(v, 'definitive');
    }
    const definitiveMisses = raw.filter(v => entryStatus.get(v) === 'definitive');
    return { resolved, map, entryStatus, definitiveMisses };
  }),
  updateMessage: vi.fn(async () => {}),
  MessageWithdrawnError: class extends Error {},
  UserTokenMissingError: class UserTokenMissingError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'UserTokenMissingError';
    }
  },
  deleteMessage: vi.fn(async () => true),
  addReaction: vi.fn(async () => 'reaction-id'),
  sendMessage: vi.fn(async () => 'card-msg-id'),
  sendUserMessage: vi.fn(async () => 'private-msg-id'),
  uploadImage: vi.fn(async () => 'img_uploaded'),
  listChatMemberOpenIds: vi.fn(async () => ['ou_sender']),
  // /relay picker replies land anchored at the invocation message / 话题 via
  // replyMessage (reply-at-invocation), not sessionReply. Args mirror the
  // real signature: (appId, messageId, content, msgType, replyInThread).
  replyMessage: vi.fn(async () => 'picker-card-msg-id'),
  listChatBotMembers: vi.fn(async () => []),
  // Tests can override per-scenario via vi.mocked(getChatName).mockResolvedValue(...).
  // Default returns null so picker entries fall back to raw chatId.
  getChatName: vi.fn(async () => null),
  getChatNameAndMode: vi.fn(async () => ({ name: null, mode: 'group' as const })),
  getChatModeStrict: vi.fn(async () => 'topic' as const),
  getMessageThreadId: vi.fn(async () => 'omt_child'),
  getMessageDetail: vi.fn(),
  forwardMessage: vi.fn(async () => 'om_forwarded'),
  // privateCard /relay picker: chat-scope 普通群 sends the picker ephemeral
  // (visible-to-invoker) via this. Default resolves to a fake ephemeral id;
  // scenarios override with mockRejectedValueOnce to exercise the fallback.
  sendEphemeralCard: vi.fn(async () => 'eph_picker_msg_id'),
}));

vi.mock('../src/services/group-auto-title.js', () => ({
  registerGroupAutoTitle: vi.fn(),
  scheduleGroupAutoTitle: vi.fn(),
}));

vi.mock('../src/services/created-groups-store.js', () => ({
  recordCreatedGroup: vi.fn(),
  getCreatedGroup: vi.fn(),
  createdGroupWorkingDir: vi.fn(),
}));

vi.mock('../src/services/group-creator.js', () => ({
  createGroupWithBots: vi.fn(async (opts: any) => {
    if (opts.deferUserInvites) await opts.onChatCreated?.('oc_new_group');
    return {
      ok: true,
      chatId: 'oc_new_group',
      creator: opts.creatorLarkAppId,
      invalidBotIds: [],
      invalidUserIds: [],
      ownerTransferredTo: opts.transferOwnerTo ?? null,
      transferError: null,
      notifyMessageId: 'om_notify',
      notifyError: null,
      oncallBindings: [],
      roleProfileBootstrapMessageId: null,
      roleProfileBootstrapError: null,
      managersAdded: [],
      managerError: null,
    };
  }),
}));

vi.mock('../src/services/p2p-force-topic-store.js', () => ({
  recordP2pForceTopicRoot: vi.fn(),
  isP2pForceTopicRoot: vi.fn(() => false),
  removeP2pForceTopicRoot: vi.fn(),
}));

vi.mock('../src/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../src/core/worker-pool.js', () => ({
  resetSessionCodexModelSelection: vi.fn(() => true),
  scheduleStreamingCardTitlePatch: vi.fn(() => false),
  scheduleActiveRuntimePatch: vi.fn(() => true),
  killWorker: vi.fn(),
  teardownAuthoritativePersistentBackingBeforeClose: vi.fn(),
  suspendWorker: vi.fn(() => false),
  forkWorker: vi.fn(),
  recordTurnExplicitMention: vi.fn(),
  forkAdoptWorker: vi.fn().mockReturnValue('accepted'),
  adoptSandboxBlocked: vi.fn((botCfg, session) => botCfg?.sandbox === true || botCfg?.readIsolation === true || session?.sandbox === true || process.env.BOTMUX_SANDBOX === '1'),
  getCurrentCliVersion: vi.fn(() => '1.0.42'),
  requestSessionRestart: vi.fn((_ds: any, observer: any) => {
    // A fresh physical attempt each call, like the real coordinator: the status
    // card is shared per attempt, so reusing one id would join an earlier card.
    const attemptId = `attempt-test-${Math.random().toString(36).slice(2)}`;
    void observer.notify('in_progress', attemptId);
    return { attemptId, joined: false };
  }),
  isSessionTransferring: vi.fn(() => false),
  isSessionRestartInFlight: vi.fn(() => false),
  isSessionEffortChangeInFlight: vi.fn(() => false),
  updateOnlyLoopsRuntimeConfig: vi.fn(async () => ({ status: 'applied' })),
  updateCodexAppEffort: vi.fn(async () => ({ status: 'applied' })),
  updateAtomcodeEffort: vi.fn(async () => ({ status: 'future_only', reason: 'cli_next_turn' })),
  updateAtomcodeRuntimeConfig: vi.fn(async () => ({ status: 'applied' })),
  updateQoderEffort: vi.fn(async () => ({ status: 'applied' })),
  updateQoderConfig: vi.fn(async () => ({ status: 'applied' })),
  rollbackSessionModelPin: vi.fn(),
  writeSessionModelPin: vi.fn((ds: any, pin: any) => {
    const prev = ds.session.modelPin;
    if (!pin && !prev) return false;
    ds.session.modelPin = pin;
    return true;
  }),
  sessionAcceptsDirectCommand: vi.fn((ds: any) => !!ds?.workerReady && !!ds?.cliReady && ds?.lastScreenStatus === 'idle'),
  interruptCodexAppTurn: vi.fn(async () => 'delivered'),
  updateCodexCliEffort: vi.fn(async () => ({ status: 'future_only', reason: 'cli_next_turn' })),
  sendWorkerSessionInput: vi.fn(() => true),
  getCodexAppBtwWorker: vi.fn((ds: DaemonSession) => ds.worker),
  sendCodexAppBtw: vi.fn(() => true),
  // /close routes the「会话已关闭」card through this: ephemeral (visible-to-you)
  // when the chat supports it, else the visible reply fallback. The stub just
  // invokes the fallback so the existing card-shape assertions (on sessionReply)
  // still hold — topic-group behaviour, where ephemeral is unavailable.
  deliverEphemeralOrReply: vi.fn(async (_ds: any, _op: any, _content: string, _type: string, reply: () => Promise<unknown>) => { await reply(); }),
  transferSession: vi.fn(async () => ({ ok: true })),
  forkSession: vi.fn(async () => ({ ok: true, childSessionId: 'child-sess-1' })),
  forkClosedSession: vi.fn(async () => ({ ok: true, childSessionId: 'child-closed-1' })),
  isForkCapableSession: vi.fn(() => true),
  forkCapabilityError: vi.fn(() => undefined),
  isForkSourceBusy: (ds: DaemonSession) => !!ds.worker && !ds.worker.killed
    && ds.lastScreenStatus !== 'idle' && ds.lastScreenStatus !== 'limited',
  // /relay --create empty-leader path closes the scratch via this; default
  // resolves as idempotent close so unrelated tests don't need to think
  // about it.
  closeSession: vi.fn(async () => ({ ok: true, outcome: 'closed', alreadyClosed: false })),
  withActiveSessionKeyLock: vi.fn(async (_map: Map<string, any>, _key: string, action: () => any) => action()),
  // `isRelayableRealSession(ds)` — true when ds.worker is set OR persisted
  // CLI markers exist (session.cliId / session.lastCliInput). The default
  // makeSession fixture sets cliId='claude-code' so most tests pass the
  // predicate; empty-leader tests override `cliId: undefined`. We use the
  // real implementation here (not a vi.fn stub) so the predicate's branch
  // logic is genuinely exercised in every /relay --create scenario.
  isRelayableRealSession: (ds: any) =>
    !!ds?.worker || !!ds?.session?.cliId || !!ds?.session?.lastCliInput,
  // /term payload. Default to the in-chat visible-to-you channel; tests override
  // per-scenario (dm / failed / not_ready).
  deliverWritableTerminalCardTo: vi.fn(async () => 'ephemeral'),
  // /card show path. postFreshStreamingCard returns false for sessions that
  // structurally can't post a live card (VC meeting-receiver among them); the
  // handler then picks an accurate reason. Default false so /card show tests
  // exercise the not-ready / vc-receiver branch; override per-scenario.
  postFreshStreamingCard: vi.fn(async () => false),
  postPrivateSnapshotCard: vi.fn(async () => ({ notReady: false, sent: 1, total: 1 })),
  resolvePrivateCardAudience: vi.fn(() => ['ou_owner']),
  reconcileBotStreamingCardPins: vi.fn(),
  // The resume receipt / closed card ask for the LIVE `dshRuntime` toggle so a
  // `dsh` session can be described as the PTY-driven dsh-tui adapter. The
  // factory mock must export it or the call is `undefined` at runtime and the
  // resume reply dies inside handleCommand's catch. Default = headless.
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  // The R2 env-consistency fix routes the receipt freshness probe through the
  // session-composed env helper. These /adopt unit fixtures have no bot env
  // overlay, so the stub returns undefined → resumeSuccessMessage keeps the
  // pre-fix no-probe-env behaviour the wording assertions expect.
  resumeProbeEnvForSession: vi.fn((): NodeJS.ProcessEnv | undefined => undefined),
}));

vi.mock('../src/utils/daemon-discovery.js', () => ({
  findOnlineDaemon: vi.fn(() => null),
  listOnlineDaemons: vi.fn(() => []),
}));

vi.mock('../src/core/session-manager.js', () => ({
  expandHome: vi.fn((p: string) => p.replace(/^~/, '/home/testuser')),
  getSessionWorkingDir: vi.fn(() => '/home/testuser/projects'),
  getProjectScanDir: vi.fn(() => '/home/testuser'),
  getProjectScanDirs: vi.fn(() => ['/home/testuser']),
  rememberLastCliInput: vi.fn((ds: any, userPrompt: string, cliInput: string) => {
    ds.lastUserPrompt = userPrompt;
    ds.lastCliInput = cliInput;
  }),
  // Dynamically imported by the /repo pending-launch path (bare /repo + repo selection).
  buildNewTopicPrompt: vi.fn((prompt: string) => `WRAPPED:${prompt}`),
  buildNewTopicCliInput: vi.fn((prompt: string) => ({ content: `WRAPPED:${prompt}` })),
  downloadResources: vi.fn(async () => ({ attachments: [], needLogin: false })),
  ensureSessionWhiteboard: vi.fn((ds: any) => { ds.session.whiteboardId = 'wb_test'; }),
  getAvailableBots: vi.fn(async () => []),
  resumeSession: vi.fn(),
  spawnDashboardSession: vi.fn(async (activeSessions: Map<string, any>, _refresh: unknown, args: any) => {
    const sessionId = 'sess-task';
    activeSessions.set(`${args.chatId}::${args.larkAppId}`, {
      session: { sessionId, queued: true, status: 'active' },
      chatId: args.chatId,
      larkAppId: args.larkAppId,
      worker: null,
      pendingRepo: false,
      initialStartPending: false,
    });
    return { ok: true, sessionId };
  }),
  activateQueuedSession: vi.fn(async (ds: any) => {
    ds.session.queued = false;
    ds.worker = { killed: false };
    return { ok: true };
  }),
}));

// Only the two discovery/validation entrypoints are stubbed; keep the real
// pure helpers (adoptTargetLabel / adoptTargetKey, and any future exports)
// so the /adopt reply still surfaces the actual pane label and the mock can't
// silently drop newly-imported symbols.
vi.mock('../src/core/session-discovery.js', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('../src/core/session-discovery.js');
  return {
    ...actual,
    discoverAdoptableSessions: vi.fn(() => []),
    validateAdoptTarget: vi.fn(() => true),
  };
});

// The /adopt picker's live-name enrichment shells out to herdr and reads
// ~/.claude transcripts; keep it out of these tests (pass sessions through).
vi.mock('../src/services/adopt-live-enrich.js', () => ({
  enrichAdoptLiveSessions: vi.fn(async (sessions: unknown[]) => sessions),
}));

// Resume-history tests swap in a fake on-disk store (`resumeStore.list`) so they
// can see the exclude set the adapter receives; while it is unset every adapter
// is the real one, so other tests are unaffected.
const resumeStore = vi.hoisted(() => ({
  list: undefined as undefined | ((opts: { limit: number; exclude?: ReadonlySet<string> }) => Promise<any[]>),
}));
vi.mock('../src/adapters/cli/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/adapters/cli/registry.js')>();
  return {
    ...actual,
    createCliAdapterSync: ((...args: Parameters<typeof actual.createCliAdapterSync>) => {
      const adapter = actual.createCliAdapterSync(...args);
      if (resumeStore.list) adapter.listResumableSessions = resumeStore.list;
      return adapter;
    }) as typeof actual.createCliAdapterSync,
  };
});

// /adopt now merges tmux + zellij discovery; mock zellij so tests don't shell
// out to a real `zellij` on the host (would surface live sessions and flake).
vi.mock('../src/core/zellij-adopt-discovery.js', () => ({
  discoverAdoptableZellijSessions: vi.fn(() => []),
  validateZellijAdoptTarget: vi.fn(() => true),
}));

// Keep the final /adopt discovery backend isolated too. On Linux the
// executable named orca can be a desktop screen reader that never exits.
vi.mock('../src/core/orca-adopt-discovery.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/orca-adopt-discovery.js')>(),
  discoverAdoptableOrcaSessions: vi.fn(async () => []),
}));

vi.mock('../src/services/codex-app-threads.js', () => ({
  listCodexAppThreads: vi.fn(async () => []),
}));

vi.mock('../src/core/command-discovery.js', () => ({
  discoverSlashCommandsForAdapter: vi.fn(() => [{ name: '/project-cmd', description: 'Project command' }]),
  supportsFilesystemCommandDiscovery: vi.fn((adapter: any) => !!(adapter?.claudeDataDir || adapter?.skillsDir || adapter?.pluginDir)),
  listMcpServerNames: vi.fn(() => []),
}));

vi.mock('../src/services/revoke-trigger-user-auth.js', () => ({
  revokeTriggerUserAuth: vi.fn(async () => ({
    ok: true,
    openId: 'ou_sender',
    removed: { larkCli: false, bytedcli: false, meego: false, userToken: false },
    remoteLogout: { larkCli: 'skipped', bytedcli: 'skipped' },
    identitiesDropped: 0,
  })),
  revokeAllTriggerUserAuth: vi.fn(async () => ({
    ok: true,
    openId: 'ou_sender',
    removed: { larkCli: false, bytedcli: false, meego: true, userToken: false },
    remoteLogout: { larkCli: 'skipped', bytedcli: 'skipped' },
    identitiesDropped: 0,
  })),
}));

vi.mock('../src/core/platform-credential-source.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/platform-credential-source.js')>(),
  platformUnionIdFor: vi.fn(async () => null),
}));

vi.mock('../src/im/lark/hosted/hosted-oauth-client.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/im/lark/hosted/hosted-oauth-client.js')>();
  return {
    ...actual,
    syncHostedOAuthTransport: vi.fn((cfg: Parameters<typeof actual.syncHostedOAuthTransport>[0]) => actual.syncHostedOAuthTransport(cfg)),
  };
});

vi.mock('../src/utils/user-token.js', () => {
  const resolveOAuthRedirectUri = vi.fn(() => 'http://127.0.0.1:9768/callback');
  const generatedScopes = new Map<string, string[]>();
  const generateAuthUrl = vi.fn((_appId: string, _secret: string, _brand: string, extraScopes: string[] = []) => {
    const state = 'a'.repeat(64);
    generatedScopes.set(state, [...new Set(['im:message:readonly', 'offline_access', ...extraScopes])]);
    const redirect = encodeURIComponent(resolveOAuthRedirectUri());
    return {
      authUrl: `https://open.feishu.cn/auth/v1/test?redirect_uri=${redirect}`,
      state,
      expiresAt: Date.now() + 300_000,
    };
  });
  return {
    generateAuthUrl,
    trackAuthorizationCodeRequest: vi.fn(({ authUrl, state }) => ({
      authUrl, state, flow: 'authorization_code' as const,
      scopes: generatedScopes.get(state) ?? ['im:message:readonly', 'offline_access'], expiresIn: 300,
      poll: vi.fn(async () => ({ status: 'pending' as const })),
    })),
    getTokenStatus: vi.fn(() => 'User token: active'),
    resolveUserToken: vi.fn(async () => null),
    resolveUserTokenWithScopes: vi.fn(async () => null),
    listAuthorizedUsers: vi.fn(() => []),
    isUsableOpenId: (x: unknown) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(x),
    resolveOAuthRedirectUri,
    DOC_COMMENT_OAUTH_SCOPES: ['docs:document.comment:read'],
    FEED_GROUP_OAUTH_SCOPES: ['im:feed_group'],
  };
});

vi.mock('../src/im/lark/doc-comment.js', () => {
  class DocSubscriptionPermissionError extends Error {
    readonly larkCode = 1069603;
    constructor(readonly details: { source: 'user' | 'tenant' | 'both' | 'unknown' }) {
      super(`订阅文档被飞书拒绝（source: ${details.source}）。`);
      this.name = 'DocSubscriptionPermissionError';
    }
    get source() {
      return this.details.source;
    }
  }
  return {
    DocSubscriptionPermissionError,
    resolveDocFile: vi.fn(async () => ({ fileToken: 'doc_token_12345678901234567890', fileType: 'docx' })),
    listDocComments: vi.fn(async () => []),
    subscribeDocFile: vi.fn(async () => {}),
    unsubscribeDocFile: vi.fn(async () => {}),
    fetchDocTitle: vi.fn(async () => undefined),
  };
});

vi.mock('../src/services/doc-subs-store.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/services/doc-subs-store.js')>()),
  putDocSubscription: vi.fn(() => ({})),
  removeDocSubscription: vi.fn(),
  listDocSubscriptionsForSession: vi.fn(() => []),
  listAllDocSubscriptions: vi.fn(() => []),
  getDocSubscription: vi.fn(() => null),
}));

vi.mock('../src/services/vc-meeting-preparations-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/vc-meeting-preparations-store.js')>()),
  findVcMeetingPreparationByChat: vi.fn(() => undefined),
  getVcMeetingPreparation: vi.fn(() => undefined),
  listVcMeetingPreparations: vi.fn(() => []),
  putVcMeetingPreparation: vi.fn((_: string, input: any) => ({
    ...input,
    createdAt: 1,
    updatedAt: 1,
  })),
  removeVcMeetingPreparation: vi.fn(() => undefined),
  removeVcMeetingPreparationsByChat: vi.fn(() => 0),
  removeVcMeetingPreparationsForApp: vi.fn(() => 0),
}));
// The picker query helper now lives in services/relay-picker.ts — mock it so
// the /relay picker tests can control the entry list directly without
// patching activeSessions in lots of places.
vi.mock('../src/services/relay-picker.js', () => ({
  // Default returns whatever sessions are in the registry that match the
  // picker filter (same shape as the real impl). Tests can override.
  // MUST mirror the real predicate set in relay-picker.ts —
  // isRelayableRealSession added there as Codex review fix to filter out
  // daemon-command scratches (worker:null + no persisted CLI markers).
  // Skipping the same filter here would silently regress the picker-
  // scratch-exclusion test, which is exactly the bug Codex flagged.
  collectRelayPickerEntries: vi.fn(async (activeSessions: Map<string, any>, larkAppId: string, currentChatId: string, operatorOpenId: string) => {
    const out: any[] = [];
    for (const c of activeSessions.values()) {
      if (c.larkAppId !== larkAppId) continue;
      if (c.chatId === currentChatId) continue;
      if (c.session.ownerOpenId !== operatorOpenId) continue;
      if (c.session.adoptedFrom) continue;
      // Real-session filter (same predicate as production picker).
      if (!c.worker && !c.session?.cliId && !c.session?.lastCliInput) continue;
      out.push({
        sessionId: c.session.sessionId,
        chatLabel: c.chatId,
        title: c.session.title,
        workingDir: c.session.workingDir,
        cliId: c.session.cliId,
        lastMessageAt: c.lastMessageAt,
        chatMode: 'group',
      });
    }
    return out;
  }),
}));

vi.mock('../src/services/oncall-store.js', () => ({
  bindOncall: vi.fn(() => ({ ok: true, created: true })),
  unbindOncall: vi.fn(() => ({ ok: true })),
  getOncallStatus: vi.fn(() => undefined),
  registerOncallTraceSettingsCoordinator: vi.fn(),
}));

// /card and /term gate on canOperate (the operator model). Default allow; tests
// flip the return per-scenario to exercise the gate without re-testing canOperate's
// own open-mode / allowlist / peer-bot logic (that lives in event-dispatcher).
vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canOperate: vi.fn(() => true),
  canOperateBotSender: vi.fn((...args: any[]) => canOperate(...args)),
  canRunDaemonCommand: vi.fn((appId: string, chatId: string | undefined, openId: string | undefined, unionId: string | undefined,
    _cmd: string, _memberUnionId?: string, _chatType?: string, botSender?: boolean) =>
    botSender ? canOperateBotSender(appId, chatId, openId, unionId) : canOperate(appId, chatId, openId, unionId)),
  canTalk: vi.fn(() => true),
  // cross-ref bot 兜底腿默认 false（人类）；个别用例翻成 true 模拟「事件没盖
  // app/bot、但 open_id 已在 peer 互导表里」的 bot。
  isKnownPeerBot: vi.fn(() => false),
  isPlatformTeamBotTrustedForReceiver: vi.fn(() => false),
}));

vi.mock('../src/services/bot-union-ids-store.js', () => ({
  getBotUnionId: vi.fn(() => undefined),
}));

vi.mock('../src/services/team-bots-store.js', () => ({
  isTeamBot: vi.fn(() => false),
}));

vi.mock('../src/core/platform-authorization-request.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/platform-authorization-request.js')>(),
  askPlatformToAuthorize: vi.fn(async (): Promise<unknown> => ({ kind: 'legacy' })),
}));

vi.mock('../src/services/worktree-cleanup-store.js', async orig => ({
  ...await orig<typeof import('../src/services/worktree-cleanup-store.js')>(),
  putWorktreeCleanupJob: vi.fn((_: string, input: any) => ({ ...input, id: 'cleanup-123', createdAt: 1, updatedAt: 1 })),
  getWorktreeCleanupJob: vi.fn(() => undefined),
  deleteWorktreeCleanupJob: vi.fn(() => true),
}));

vi.mock('../src/services/card-mode-store.js', () => ({
  setCardMode: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/services/pin-streaming-card-mode-store.js', () => ({
  setChatStreamingCardPin: vi.fn(async () => ({ ok: true, changed: true })),
}));

vi.mock('../src/services/cot-mode-store.js', () => ({
  setCotMode: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/services/card-prefs-store.js', () => ({
  updateBotCardPrefs: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../src/im/lark/cot-message.js', () => ({
  handleCotThinkingUpdate: vi.fn(() => true),
  prepareCotMessageBeforeReply: vi.fn(async () => {}),
  hasCotMessageForTurn: vi.fn(() => true),
  cotMessageCarriesTurn: vi.fn(() => true),
  cotMessageFinishStatus: vi.fn(() => undefined),
}));

// ─── Imports (after mocks) ──────────────────────────────────────────────────

import { DAEMON_COMMANDS, SESSIONLESS_DAEMON_COMMANDS, EXISTING_SESSION_ONLY_DAEMON_COMMANDS, PASSTHROUGH_COMMANDS, cliHasNoRawPassthroughSurface, resolvePassthroughCommands, resolveAdapterDefaultPassthroughCommands, resolveAdapterExcludedPassthroughCommands, resolveAdapterArgRequiredPassthroughCommands, classifyBlockedPassthroughCommand, classifyPassthroughRequiresArgs, formatBlockedPassthroughReply, cancelQueuedForks, drainQueuedForks, isPendingForkTopic, handleCommand, reconcileRetiredEffortTaskInput, handleCardCommand, handleCotCommand, handleTermLinkCommand, parseSlashCommandInvocation, startAdoptSession, startResumeImportSession, startCodexAppThreadSession, startAntigravitySharedConversationSession, startForkSubtopicSession, discoverResumableSessionsForBot, isIsolatedResumeImportTargetUnavailable } from '../src/core/command-handler.js';
import { setCardMode } from '../src/services/card-mode-store.js';
import { atomcodeResumeTargetExists } from '../src/services/atomcode-sessions.js';
import { qoderProjectSlug } from '../src/services/qoder-sessions.js';
import { assistantUserHome, assistantWorkDir } from '../src/core/assistant-mode.js';
import { setChatStreamingCardPin } from '../src/services/pin-streaming-card-mode-store.js';
import { setCotMode } from '../src/services/cot-mode-store.js';
import { updateBotCardPrefs } from '../src/services/card-prefs-store.js';
import { handleCotThinkingUpdate } from '../src/im/lark/cot-message.js';
import { writeRoleFile, deleteRoleFile, writeTeamRoleFile, deleteTeamRoleFile, resolveRole, resolveRoleFile, readRoleFileStrict, writeRoleComposition, MAX_ROLE_BYTES } from '../src/core/role-resolver.js';
import { setBotCapability, clearBotCapability } from '../src/services/bot-profile-store.js';
import {
  listRoleProfiles,
  readRoleProfileEntry,
  writeRoleProfileEntry,
} from '../src/services/role-profile-store.js';
import type { CommandHandlerDeps } from '../src/core/command-handler.js';
import { ALL_CLI_IDS, cliAliasesSelecting } from '../src/adapters/cli/registry.js';
import { sessionKey } from '../src/core/types.js';
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';
import { setTerminalProxyPort } from '../src/core/terminal-url.js';
import { withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { setProjectAssociationConsumer } from '../src/core/project-session-association-events.js';
import type { DaemonSession } from '../src/core/types.js';
import type { LarkMessage, Session } from '../src/types.js';
import { updateOnlyLoopsRuntimeConfig, type WorkerForkAdmission, type CloseSessionResult, closeSession, closeSession as closeWorkerPoolSession, killWorker, teardownAuthoritativePersistentBackingBeforeClose, suspendWorker, forkWorker, forkAdoptWorker, forkSession, forkClosedSession, isForkCapableSession, forkCapabilityError, getCurrentCliVersion, deliverEphemeralOrReply, deliverWritableTerminalCardTo, requestSessionRestart, writeSessionModelPin, updateAtomcodeEffort, updateAtomcodeRuntimeConfig, updateQoderEffort, updateCodexAppEffort, updateCodexCliEffort, sendWorkerSessionInput, withActiveSessionKeyLock, postFreshStreamingCard, reconcileBotStreamingCardPins, dshRuntimeForSession } from '../src/core/worker-pool.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';
import { publishClosedSessionPatch } from '../src/core/session-activity.js';
import { getOwnerOpenId, getStrictOwnerOpenId } from '../src/bot-registry.js';
import { detectUnusableOwnerEntries } from '../src/setup/owner-identity.js';
import { canOperate, canOperateBotSender, canTalk, isKnownPeerBot, isPlatformTeamBotTrustedForReceiver } from '../src/im/lark/event-dispatcher.js';
import { deleteWorktreeCleanupJob, getWorktreeCleanupJob, putWorktreeCleanupJob } from '../src/services/worktree-cleanup-store.js';
import { getBotUnionId } from '../src/services/bot-union-ids-store.js';
import { isTeamBot } from '../src/services/team-bots-store.js';
import { getSessionWorkingDir, buildNewTopicPrompt, buildNewTopicCliInput, ensureSessionWhiteboard, getAvailableBots, resumeSession, spawnDashboardSession, activateQueuedSession } from '../src/core/session-manager.js';
import * as sessionStore from '../src/services/session-store.js';
import { resetSessionCodexModelSelection } from '../src/core/worker-pool.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import * as scheduler from '../src/core/scheduler.js';
import { addReaction, deleteMessage, updateMessage, sendMessage, sendUserMessage, sendEphemeralCard, replyMessage, listChatBotMembers, getChatModeStrict, getMessageThreadId, getMessageDetail, UserTokenMissingError, forwardMessage, getChatName, getChatNameAndMode } from '../src/im/lark/client.js';
import { recordP2pForceTopicRoot, removeP2pForceTopicRoot, isP2pForceTopicRoot } from '../src/services/p2p-force-topic-store.js';
import { buildAdoptSelectCard, buildRepoSelectCard, buildSlashListCard, buildSessionClosedCard } from '../src/im/lark/card-builder.js';
import { createGroupWithBots } from '../src/services/group-creator.js';
import { registerGroupAutoTitle, scheduleGroupAutoTitle } from '../src/services/group-auto-title.js';
import { recordCreatedGroup } from '../src/services/created-groups-store.js';
import { getAllBots, getBot, loadBotConfigs, findOncallChat, effectiveDefaultWorkingDir, type ChatReplyMode } from '../src/bot-registry.js';
import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';
import { getChatReplyModeState, resolveRegularGroupMode } from '../src/services/chat-reply-mode-store.js';
import { config } from '../src/config.js';
import { homedir } from 'node:os';
import { FileLockTimeoutError } from '../src/utils/file-lock.js';
import { t } from '../src/i18n/index.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { hasBytedcliHome, startBytedcliLogin, completeBytedcliLogin, describeBytedcliAuth, pendingBytedcliChallenge } from '../src/services/bytedcli-auth.js';
import { hasLarkCliHome, beginLarkCliLogin, completeLarkCliLogin, pendingLarkCliChallenge } from '../src/services/lark-cli-auth.js';
import { platformCredentialsUrl } from '../src/platform/credential-grant-client.js';
import { askPlatformToAuthorize } from '../src/core/platform-authorization-request.js';
import { isKnownLarkUserScope } from '../src/utils/lark-scope-catalog.js';
import { syncHostedOAuthTransport } from '../src/im/lark/hosted/hosted-oauth-client.js';
import { generateAuthUrl, trackAuthorizationCodeRequest, getTokenStatus, resolveUserToken, resolveOAuthRedirectUri, listAuthorizedUsers, DOC_COMMENT_OAUTH_SCOPES, FEED_GROUP_OAUTH_SCOPES } from '../src/utils/user-token.js';
import { readUserAuthorizationCardRecovery } from '../src/core/user-authorization-card-recovery.js';
import { DocSubscriptionPermissionError, resolveDocFile, subscribeDocFile, unsubscribeDocFile } from '../src/im/lark/doc-comment.js';
import { putDocSubscription, removeDocSubscription, listAllDocSubscriptions, getDocSubscription } from '../src/services/doc-subs-store.js';
import { bindOncall, unbindOncall, getOncallStatus } from '../src/services/oncall-store.js';
import { BotMemoryError } from '../src/services/bot-memory.js';
import {
  findVcMeetingPreparationByChat,
  getVcMeetingPreparation,
  listVcMeetingPreparations,
  putVcMeetingPreparation,
  removeVcMeetingPreparation,
  removeVcMeetingPreparationsByChat,
  removeVcMeetingPreparationsForApp,
} from '../src/services/vc-meeting-preparations-store.js';
import { StoreFileUnavailableError } from '../src/utils/json-file.js';
import { existsSync, statSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { codexHome } from '../src/services/codex-paths.js';
import { scanMultipleProjects, describeProjectDir } from '../src/services/project-scanner.js';
import { runProjectGroupSlashCommand } from '../src/core/project-group-command.js';
import { runGroupContextSlashCommand } from '../src/core/group-context-command.js';
import { readGlobalConfig, repoPickerScanOptions } from '../src/global-config.js';
import { createRepoWorktree, pushWorktreeBranch, isLinkedWorktree, mainWorktreeFor, removeRepoWorktree, withWorktreeTargetLock, worktreeRootFor, worktreeSafetyStatus } from '../src/services/git-worktree.js';
import { discoverAdoptableSessions, validateAdoptTarget } from '../src/core/session-discovery.js';
import { listCodexAppThreads } from '../src/services/codex-app-threads.js';
import { discoverSlashCommandsForAdapter } from '../src/core/command-discovery.js';
import { revokeAllTriggerUserAuth, revokeTriggerUserAuth } from '../src/services/revoke-trigger-user-auth.js';
import { platformUnionIdFor } from '../src/core/platform-credential-source.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

const LARK_APP_ID = 'app-1';
const CODEX_APP_ID = 'app-codex-app';
const ROOT_ID = 'om_root_abc123';
const CHAT_ID = 'oc_chat_xyz';

/** Makes the mocked bot run the given capabilities as the sender, until the test ends. */
function governBot(triggerUserAuth: unknown): void {
  const previous = vi.mocked(getBot).getMockImplementation()!;
  vi.mocked(getBot).mockImplementation(((id?: string) => {
    const bot = previous(id as any) as any;
    return { ...bot, config: { ...bot.config, triggerUserAuth: parseTriggerUserAuthConfig(triggerUserAuth) ?? undefined } };
  }) as any);
  onTestFinished(() => { vi.mocked(getBot).mockImplementation(previous); });
}

function defaultGetBot(id: string = 'app-1') {
  return {
    botName: id === 'app-2' ? 'Codex' : 'Claude',
    config: {
      larkAppId: id,
      larkAppSecret: 'secret-1',
      cliId: id === 'app-2' ? ('codex' as const) : ('claude-code' as const),
      workingDir: '~/projects',
      workingDirs: ['~/projects'],
    },
  };
}

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'sess-001',
    chatId: CHAT_ID,
    rootMessageId: ROOT_ID,
    title: 'Test Session',
    status: 'active',
    createdAt: new Date().toISOString(),
    // Default fixture represents a REAL session — a real CLI started here
    // at some point. `cliId` is a persisted marker that survives restart
    // (unlike runtime `hasHistory`); isRelayableRealSession reads it to
    // decide whether the session is safe to migrate. Tests simulating
    // daemon-command scratches (the worker:null + no-CLI-history case)
    // should explicitly override `cliId: undefined`.
    cliId: 'claude-code',
    ...overrides,
  };
}

function closeWorktreeState(
  sessionId: string,
  siblingSessionIds: string[] = [],
  safetyFingerprint = 'clean-state',
  invokerOpenId = 'ou_sender',
  worktreeDir = '/home/testuser/project-wt-task',
): string {
  return createHash('sha256').update(JSON.stringify({
    sessionId,
    worktreeDir: resolve(worktreeDir),
    siblingSessionIds: [...siblingSessionIds].sort(),
    safetyFingerprint,
    invokerOpenId,
  })).digest('hex');
}

function laneCloseState(
  safetyFingerprint = 'lane-clean',
  invokerOpenId = 'ou_sender',
): string {
  return createHash('sha256').update(JSON.stringify({
    sessionId: 'lane-session-b',
    worktreeDir: resolve('/home/testuser/project-wt-principal'),
    siblingSessionIds: [],
    safetyFingerprint,
    invokerOpenId,
  })).digest('hex');
}

function makeDaemonSession(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: makeSession(),
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: LARK_APP_ID,
    chatId: CHAT_ID,
    chatType: 'group',
    spawnedAt: Date.now() - 60_000,
    cliVersion: '1.0.42',
    lastMessageAt: Date.now() - 5_000,
    hasHistory: true,
    ...overrides,
  };
}

/** A session whose running worker predates the managed lark-cli binding (no
 *  binding file): `/login` keeps the legacy per-person device-code flow. */
function makeLegacyLarkSession(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return makeDaemonSession({ worker: { killed: false } as unknown as DaemonSession['worker'], ...overrides });
}

function makeLarkMessage(content: string, overrides: Partial<LarkMessage> = {}): LarkMessage {
  return {
    messageId: 'msg_001',
    rootId: ROOT_ID,
    senderId: 'ou_sender',
    senderType: 'user',
    msgType: 'text',
    content,
    createTime: String(Date.now()),
    ...overrides,
  };
}

// The most-recently constructed deps' activeSessions map. In production
// `setActiveSessionsRegistry(activeSessions)` makes worker-pool's authoritative
// `closeSession` delete from this very map; the mock below models that same
// registry removal so /close tests can assert the session is gone.
let lastMadeActiveSessions: Map<string, DaemonSession> | undefined;

function makeDeps(ds?: DaemonSession): CommandHandlerDeps {
  const activeSessions = new Map<string, DaemonSession>();
  if (ds) {
    activeSessions.set(sessionKey(ROOT_ID, ds.larkAppId), ds);
  }
  lastMadeActiveSessions = activeSessions;
  return {
    activeSessions,
    sessionReply: vi.fn(async () => 'reply-msg-id'),
    getActiveCount: vi.fn(() => activeSessions.size),
    lastRepoScan: new Map(),
    prewarmDocCommentSession: vi.fn(async () => {}),
    canRunQueuedFork: vi.fn(() => true),
  };
}

function expectAuthorizationButtonCard(cardJson: string, url: string, buttonKey?: string): any {
  const card = JSON.parse(cardJson);
  expect(card.schema).toBe('2.0');
  const elements = card.body?.elements;
  expect(Array.isArray(elements)).toBe(true);
  const button = elements.find((element: any) => element.tag === 'button'
    && element.behaviors?.some((behavior: any) => behavior.type === 'open_url'));
  expect(button?.behaviors).toEqual([{ type: 'open_url', default_url: url }]);
  if (buttonKey) expect(button.text.content).toBe(t(buttonKey, undefined, 'zh'));
  const markdown = elements
    .filter((element: any) => element.tag === 'markdown')
    .map((element: any) => String(element.content ?? ''))
    .join('\n');
  expect(markdown).not.toContain(url);
  return card;
}

function mockCodexAppBot(): void {
  vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => {
    if (id === CODEX_APP_ID) {
      return {
        botName: 'Codex APP',
        config: {
          larkAppId: CODEX_APP_ID,
          larkAppSecret: 'secret-1',
          cliId: 'codex-app' as const,
          cliPathOverride: '/opt/codex',
          workingDir: '~/projects',
          workingDirs: ['~/projects'],
        },
      };
    }
    return defaultGetBot(id);
  }) as any);
}

const receiptDir = '/srv/work/Project PrivateSuffix';

function expectReceiptPath(text: string, redacted: boolean): void {
  if (redacted) {
    expect(text).not.toContain(receiptDir.split(' ')[1]);
    expect(text).not.toContain(receiptDir);
    expect(text).toContain(t('card.local_address.internal_file', undefined, 'zh'));
  } else {
    expect(text).toContain(receiptDir);
  }
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('/tag', () => {
  beforeEach(() => {
    sessionTagCommandMocks.snapshot.mockReset();
    sessionTagCommandMocks.resend.mockReset();
    sessionTagCommandMocks.clear.mockReset();
    sessionTagCommandMocks.clearViaSubmit.mockReset();
    vi.mocked(canOperate).mockReset();
    vi.mocked(canOperate).mockReturnValue(true);
  });

  it('queries the current read-only tag snapshot', async () => {
    const ds = makeDaemonSession();
    const deps = makeDeps(ds);
    sessionTagCommandMocks.snapshot.mockReturnValue({
      selection: { path: ['proj-a'], toggles: { security: true } },
      seq: 2, submittedSeq: 2, sync: 'ok', cardExpired: false,
      sentAt: '2026-11-28T00:00:00.000Z',
    });
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag'), deps, LARK_APP_ID);
    expect(sessionTagCommandMocks.snapshot).toHaveBeenCalledWith(ds.session);
    expect(vi.mocked(deps.sessionReply).mock.calls[0]![1]).toContain('proj-a');
    expect(vi.mocked(deps.sessionReply).mock.calls[0]![1]).toContain('security');
  });

  it('resends a replacement card through the existing session reply path', async () => {
    const ds = makeDaemonSession();
    const deps = makeDeps(ds);
    sessionTagCommandMocks.resend.mockResolvedValue({ ok: true, messageId: 'om_replacement' });
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag resend'), deps, LARK_APP_ID);
    expect(sessionTagCommandMocks.resend).toHaveBeenCalledOnce();
    const [target, options] = sessionTagCommandMocks.resend.mock.calls[0]!;
    expect(target).toBe(ds);
    await options.sessionReply(ROOT_ID, 'card', 'interactive');
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, 'card', 'interactive', LARK_APP_ID, 'msg_001');
    expect(vi.mocked(deps.sessionReply).mock.calls.some(call => String(call[1]).includes('om_replacement'))).toBe(true);
  });

  it('clears the current tag and rejects unknown arguments', async () => {
    const ds = makeDaemonSession();
    const deps = makeDeps(ds);
    sessionTagCommandMocks.clearViaSubmit.mockResolvedValue('cleared');
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag clear'), deps, LARK_APP_ID);
    expect(sessionTagCommandMocks.clearViaSubmit).toHaveBeenCalledWith(ds.session, LARK_APP_ID, {
      workingDir: expect.any(Function),
    });
    expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)![1]).toContain('已清空');
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag unknown'), deps, LARK_APP_ID);
    expect(sessionTagCommandMocks.snapshot).not.toHaveBeenCalled();
    expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)![1]).toContain('/tag [status|resend|clear]');
  });

  it('reports clear failure when the durable empty-path submit did not deliver', async () => {
    const ds = makeDaemonSession();
    const deps = makeDeps(ds);
    sessionTagCommandMocks.clearViaSubmit.mockResolvedValue('failed');
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag clear'), deps, LARK_APP_ID);
    expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)![1]).toContain('未能送达');
  });

  it('allows the owner but rejects strangers before clear or resend mutations', async () => {
    const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_owner' }) });
    const deps = makeDeps(ds);
    vi.mocked(canOperate).mockReturnValue(false);
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag clear', { senderId: 'ou_stranger' }), deps, LARK_APP_ID);
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag resend', { senderId: 'ou_stranger' }), deps, LARK_APP_ID);
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag clear', { senderId: undefined }), deps, LARK_APP_ID);
    expect(sessionTagCommandMocks.clearViaSubmit).not.toHaveBeenCalled();
    expect(sessionTagCommandMocks.resend).not.toHaveBeenCalled();

    sessionTagCommandMocks.clearViaSubmit.mockResolvedValue('cleared');
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag clear', { senderId: 'ou_owner' }), deps, LARK_APP_ID);
    expect(sessionTagCommandMocks.clearViaSubmit).toHaveBeenCalledWith(ds.session, LARK_APP_ID, {
      workingDir: expect.any(Function),
    });
  });

  it('does not create a scratch session for a tag command', async () => {
    const deps = makeDeps();
    await handleCommand('/tag', ROOT_ID, makeLarkMessage('/tag'), deps, LARK_APP_ID);
    expect(sessionTagCommandMocks.snapshot).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenCalledOnce();
  });
});

describe('/models inherit', () => {
  it('delegates the Codex preference reset without replacing the current worker', async () => {
    const ds = makeDaemonSession({ session: makeSession({
      cliId: 'codex', cliSessionId: 'native-1', model: 'B',
      codexModelSelection: { nativeSessionId: 'native-1', launchModel: 'B', launchStartedAtMs: 1, override: 'B' },
    }) });
    const deps = makeDeps(ds);
    const worker = ds.worker;
    await handleCommand('/models', ROOT_ID, makeLarkMessage('/models inherit'), deps, LARK_APP_ID);
    expect(resetSessionCodexModelSelection).toHaveBeenCalledWith(ds);
    expect(ds.session.model).toBe('B');
    expect(ds.worker).toBe(worker);
  });

  it('requires operator permission before mutating the preference', async () => {
    vi.mocked(canOperate).mockReturnValueOnce(false);
    const ds = makeDaemonSession({ session: makeSession({
      cliId: 'codex', cliSessionId: 'native-1',
      codexModelSelection: { nativeSessionId: 'native-1', launchStartedAtMs: 1, override: 'B' },
    }) });
    const saved = structuredClone(ds.session);
    await handleCommand('/models', ROOT_ID, makeLarkMessage('/models inherit'), makeDeps(ds), LARK_APP_ID);
    expect(ds.session).toEqual(saved);
  });

  it('forwards the bot sender appId to the operator check', async () => {
    vi.mocked(canOperate).mockReturnValueOnce(false);
    const ds = makeDaemonSession({ session: makeSession({
      cliId: 'codex', cliSessionId: 'native-1',
      codexModelSelection: { nativeSessionId: 'native-1', launchModel: 'B', launchStartedAtMs: 1, override: 'B' },
    }) });
    const message = makeLarkMessage('/models inherit', { senderType: 'app', senderUnionId: 'on_ext', senderAppId: 'cli_ext' });
    await handleCommand('/models', ROOT_ID, message, makeDeps(ds), LARK_APP_ID);
    expect(canOperateBotSender).toHaveBeenCalledWith(ds.larkAppId, ds.chatId, message.senderId, 'on_ext', 'cli_ext');
  });

  it('does not mutate another CLI or an external session', async () => {
    for (const extra of [{ cliId: 'claude-code' as const }, { cliId: 'codex' as const, existingAppServerEndpoint: 'external' }]) {
      const ds = makeDaemonSession({ session: makeSession(extra) });
      const saved = structuredClone(ds.session);
      await handleCommand('/models', ROOT_ID, makeLarkMessage('/models inherit'), makeDeps(ds), LARK_APP_ID);
      expect(ds.session).toEqual(saved);
    }
  });
});

describe('DAEMON_COMMANDS set', () => {
  it('should contain all expected commands', () => {
    const expected = ['/dismiss', '/close', '/cleanup-wt', '/lane', '/stop', '/restart', '/status', '/retry', '/help', '/cd', '/repo', '/rename', '/schedule', '/role', '/botconfig', '/skills', '/pair', '/login', '/logout', '/adopt', '/connections', '/detach', '/disconnect', '/oncall', '/project', '/context-sharing', '/group', '/g', '/relay', '/quote', '/fork', '/forklist', '/card', '/cot', '/term', '/list-slash-command', '/slash', '/subscribe-lark-doc', '/watch-comment', '/vc', '/insight', '/dashboard', '/dash', '/sessions', '/vc-auth', '/issue', '/cli'];
    for (const cmd of expected) {
      expect(DAEMON_COMMANDS.has(cmd), `Expected DAEMON_COMMANDS to contain ${cmd}`).toBe(true);
    }
  });

  it('should no longer contain the removed /skip command (folded into bare /repo)', () => {
    expect(DAEMON_COMMANDS.has('/skip')).toBe(false);
  });

  it('uses /vc for meeting preparation without changing the existing /vc-auth command', () => {
    expect(DAEMON_COMMANDS.has('/vc')).toBe(true);
    expect(DAEMON_COMMANDS.has('/vc-auth')).toBe(true);
    expect(DAEMON_COMMANDS.has('/meeting')).toBe(false);
  });

  it('keeps one /watch-comment command family instead of several /doc-* commands', () => {
    for (const removed of ['/doc-watch', '/doc-unwatch', '/doc-pending', '/doc-approve', '/doc-deny']) {
      expect(DAEMON_COMMANDS.has(removed), `${removed} should not remain a top-level slash command`).toBe(false);
    }
  });

  it('should not contain passthrough or unknown commands', () => {
    // These pass through to the CLI and are NOT handled by the daemon
    expect(DAEMON_COMMANDS.has('/clear')).toBe(false);
    expect(DAEMON_COMMANDS.has('/cost')).toBe(false);
    expect(DAEMON_COMMANDS.has('/compact')).toBe(false);
    expect(DAEMON_COMMANDS.has('/model')).toBe(false);
    expect(DAEMON_COMMANDS.has('/usage')).toBe(false);
    expect(DAEMON_COMMANDS.has('/unknown')).toBe(false);
  });

  it('should have the correct size', () => {
    // /tabs 与 /tab 由 Lark pre-routing 拦截，不属于 daemon command；否则
    // bot 发送方和 `/t /tabs ...` 会建出 phantom session 后静默失效。
    // /fork 与 /issue 仍是一等 daemon 命令；/subscribe-lark-doc 保持原本的
    // 按文件 API 订阅命令语义，不做别名。
    expect(DAEMON_COMMANDS.has('/queue')).toBe(true);
    expect(DAEMON_COMMANDS.has('/tabs')).toBe(false);
    expect(DAEMON_COMMANDS.has('/tab')).toBe(false);
  });

  it('contains the /list-slash-command lister and its /slash alias', () => {
    expect(DAEMON_COMMANDS.has('/list-slash-command')).toBe(true);
    expect(DAEMON_COMMANDS.has('/slash')).toBe(true);
  });
});

describe('/queue prompt admission', () => {
  it.each(['allowed', 'denied', 'replaced', 'revoked', 'refused', 'unsupported', 'empty'] as const)('checks the actual queued text before dispatch (%s)', async scenario => {
    const ds = makeDaemonSession({
      session: makeSession({ cliId: scenario === 'unsupported' ? 'codex' : 'codex-app' }),
      worker: { killed: false } as DaemonSession['worker'],
    });
    const text = scenario === 'empty' ? '' : 'first line\n/restart';
    const message = makeLarkMessage('/queue ' + text, { senderType: 'user' });
    const admitTaskPrompt = vi.fn(async () => {
      if (scenario === 'revoked') vi.mocked(canTalk).mockReturnValueOnce(false);
      if (scenario === 'replaced') ds.worker = { killed: false } as DaemonSession['worker'];
      return scenario !== 'denied';
    });
    const quota = await import('../src/services/codex-app-btw-quota.js');
    const settle = vi.spyOn(quota, 'settleCodexAppBtwQuota').mockResolvedValue(true);
    const submitQueuedMessage = vi.fn(async () => scenario !== 'refused');
    const deps = { ...makeDeps(ds), admitTaskPrompt, submitQueuedMessage };
    await handleCommand('/queue', ROOT_ID, message, deps, LARK_APP_ID);
    if (scenario === 'unsupported' || scenario === 'empty') {
      expect(admitTaskPrompt).not.toHaveBeenCalled();
    } else {
      expect(admitTaskPrompt).toHaveBeenCalledExactlyOnceWith({
        larkAppId: LARK_APP_ID, anchor: ROOT_ID, content: text, deferredQuota: 'codex-app-queue',
        message: { ...message, chatId: CHAT_ID, chatType: ds.chatType },
      });
    }
    if (scenario === 'allowed' || scenario === 'refused' || scenario === 'replaced' || scenario === 'revoked') {
      expect(settle).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, message.messageId, scenario === 'allowed' ? 'answered' : 'released');
    } else {
      expect(settle).not.toHaveBeenCalled();
    }
    settle.mockRestore();
    if (scenario === 'allowed' || scenario === 'refused') {
      expect(submitQueuedMessage).toHaveBeenCalledExactlyOnceWith(ds, message, text, undefined);
    } else {
      expect(submitQueuedMessage).not.toHaveBeenCalled();
    }
  });

  it('keeps the reservation unsettled when dispatch throws an uncertain transport error', async () => {
    const ds = makeDaemonSession({
      session: makeSession({ cliId: 'codex-app' }),
      worker: { killed: false } as DaemonSession['worker'],
    });
    const message = makeLarkMessage('/queue keep this text', { senderType: 'user' });
    const admitTaskPrompt = vi.fn(async () => true);
    const quota = await import('../src/services/codex-app-btw-quota.js');
    const settle = vi.spyOn(quota, 'settleCodexAppBtwQuota').mockResolvedValue(true);
    // throwOnSendError surfaces a possibly-delivered transport failure as a rejection.
    const submitQueuedMessage = vi.fn(async () => {
      throw new Error('transport uncertain after peer read');
    });
    const deps = { ...makeDeps(ds), admitTaskPrompt, submitQueuedMessage };
    await handleCommand('/queue', ROOT_ID, message, deps, LARK_APP_ID);
    // Unknown outcome must not be refunded: the receipt stays active for recovery.
    expect(settle).not.toHaveBeenCalled();
    settle.mockRestore();
    expect(deps.sessionReply.mock.calls[0]?.[0]).toBe(ROOT_ID);
    expect(typeof deps.sessionReply.mock.calls[0]?.[1]).toBe('string');
  });
});

describe('/list-slash-command config dir discovery', () => {
  beforeEach(() => {
    vi.mocked(discoverSlashCommandsForAdapter).mockClear();
  });

  async function listerAdapter(ds: DaemonSession) {
    const deps = makeDeps(ds);
    await handleCommand('/list-slash-command', ROOT_ID, makeLarkMessage('/list-slash-command'), deps, LARK_APP_ID);
    expect(discoverSlashCommandsForAdapter).toHaveBeenCalledTimes(1);
    return vi.mocked(discoverSlashCommandsForAdapter).mock.calls[0]![1] as
      | { skillsDir?: string }
      | undefined;
  }

  it('passes the frozen Codex cliConfigDir to the discovery adapter', async () => {
    // command-discovery is mocked but receives the REAL codex adapter (the
    // registry mock wraps the factory with importOriginal).
    const ds = makeDaemonSession({
      session: makeSession({ cliId: 'codex', cliConfigDir: '/profiles/codex-a' }),
    });
    const adapterArg = await listerAdapter(ds);
    expect(adapterArg?.skillsDir).toBe(join('/profiles/codex-a', 'skills'));
  });

  it('keeps the CLI default for a frozen default-home session after the Bot gains a dir', async () => {
    // R3 blocker: a session that froze with no explicit dir froze the DEFAULT
    // home; a later Bot cliConfigDir must not redirect discovery.
    const prevCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    vi.mocked(getBot).mockImplementationOnce(((id: string = LARK_APP_ID) => ({
      botName: 'Claude',
      config: {
        larkAppId: id, larkAppSecret: 'secret-1', cliId: 'claude-code' as const,
        cliConfigDir: '/new-bot-home', workingDir: '~/projects',
      },
    })) as any);
    try {
      const ds = makeDaemonSession({
        session: makeSession({ cliId: 'codex', agentFrozen: true }),
      });
      const adapterArg = await listerAdapter(ds);
      expect(adapterArg?.skillsDir).toBe(join('/home/testuser', '.codex', 'skills'));
      expect(adapterArg?.skillsDir).not.toContain('new-bot-home');
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });

  it('uses an Entry-Agent snapshot own cliConfigDir for discovery', async () => {
    const ds = makeDaemonSession({
      session: makeSession({
        cliId: 'codex',
        cliLaunchSnapshot: {
          version: 1, state: 'resolved', entryId: 'entry-agent', cliId: 'codex',
          cliConfigDir: '/entry-agent-home', cliRuntime: null, cliPathOverride: null,
          wrapperCli: null, cliLaunchMode: null, model: null, reasoningEffort: null,
          launchShell: null, startupCommands: [],
        },
      }),
    });
    const adapterArg = await listerAdapter(ds);
    expect(adapterArg?.skillsDir).toBe(join('/entry-agent-home', 'skills'));
  });

  it('treats an explicit snapshot null cliConfigDir as the CLI default', async () => {
    const prevCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    try {
      const ds = makeDaemonSession({
        session: makeSession({
          cliId: 'codex',
          cliLaunchSnapshot: {
            version: 1, state: 'resolved', entryId: '/cli', cliId: 'codex',
            cliConfigDir: null, cliRuntime: null, cliPathOverride: null,
            wrapperCli: null, cliLaunchMode: null, model: null, reasoningEffort: null,
            launchShell: null, startupCommands: [],
          },
        }),
      });
      const adapterArg = await listerAdapter(ds);
      expect(adapterArg?.skillsDir).toBe(join('/home/testuser', '.codex', 'skills'));
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
    }
  });
});

describe('/cli session selection', () => {
  it('rejects unsupported CLIs using the frozen session policy before changing selection', async () => {
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ promptInjection: 'none', cliId: undefined, cliLaunchSnapshot: undefined }),
    });
    const deps = makeDeps(ds);
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli opencode'), deps, LARK_APP_ID);
    expect(ds.session.cliLaunchSnapshot).toBeUndefined();
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(deps.sessionReply).toHaveBeenLastCalledWith(ROOT_ID,
      expect.stringContaining('automatic final reply capture'), undefined, LARK_APP_ID, 'msg_001');
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli hermes'), deps, LARK_APP_ID);
    expect(ds.session.cliLaunchSnapshot?.cliId).toBe('hermes');
  });

  it('persists a pending CLI selection and allows pre-freeze reselection', async () => {
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ cliId: undefined, cliLaunchSnapshot: undefined, serviceTier: 'priority' }),
    });
    const deps = makeDeps(ds);
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli codex'), deps, LARK_APP_ID);
    expect(ds.session.serviceTier).toBe('priority');
    expect(ds.session.cliLaunchSnapshot).toEqual(expect.objectContaining({
      state: 'pending', entryId: 'codex', cliId: 'codex', cliRuntime: expect.objectContaining({ id: 'codex' }), wrapperCli: null,
      cliPathOverride: null, launchShell: null, startupCommands: [],
    }));
    expect(ds.session.agentFrozen).toBeUndefined();
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli hermes'), deps, LARK_APP_ID);
    expect(ds.session.cliLaunchSnapshot?.entryId).toBe('hermes');
    expect(ds.session.serviceTier).toBe('priority');
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli codex'), deps, LARK_APP_ID);
    expect(ds.session.serviceTier).toBe('priority');
  });

  it('rejects selection after history and does not mutate the snapshot', async () => {
    const snapshot = { version: 1 as const, state: 'pending' as const, entryId: 'codex', cliId: 'codex' as const, cliRuntime: null, cliPathOverride: null, wrapperCli: null, model: null, reasoningEffort: null, launchShell: null, startupCommands: [] };
    const ds = makeDaemonSession({ hasHistory: true, session: makeSession({ cliId: 'codex', cliLaunchSnapshot: snapshot }) });
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli codex'), makeDeps(ds), LARK_APP_ID);
    expect(ds.session.cliLaunchSnapshot).toEqual(snapshot);
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });

  it('answers bare /cli, extra tokens and unknown names with every selectable CLI and its aliases', async () => {
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ cliId: undefined }),
    });
    const deps = makeDeps(ds);
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli'), deps, LARK_APP_ID);
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli claude code'), deps, LARK_APP_ID);
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli does-not-exist'), deps, LARK_APP_ID);
    expect(ds.session.cliLaunchSnapshot).toBeUndefined();
    const replies = vi.mocked(deps.sessionReply).mock.calls.map(call => call[1]);
    expect(replies).toHaveLength(3);
    expect(replies[2]).toContain('does-not-exist');
    for (const reply of replies) {
      const lines = reply.split('\n');
      for (const id of ALL_CLI_IDS) {
        // riff is refused by /cli on every bot, so it is not offered.
        if (id === 'riff') expect(reply).not.toContain(id);
        else expect(reply).toContain(id);
        for (const alias of cliAliasesSelecting(id)) {
          expect(lines.some(line => line.includes(alias) && line.includes(id)), `${alias} listed with ${id}`).toBe(true);
        }
      }
      // Names that pick nothing on their own are not offered: `codex` is Codex's
      // own id rather than Codex App's alias, and `trae` is shared by coco and traex.
      const words = reply.split(/[^a-z0-9-]+/i);
      expect(words).not.toContain('trae');
      expect(words.filter(word => word === 'codex-app')).toHaveLength(1);
    }
  });

  it.each([
    ['cc', 'claude-code'],
    ['CC', 'claude-code'],
    ['claude', 'claude-code'],
    ['omp', 'oh-my-pi'],
    ['Agy', 'antigravity'],
    // codex is also the program codex-app runs; the exact cliId wins.
    ['codex', 'codex'],
  ] as const)('selects %s as %s', async (input, cliId) => {
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ cliId: undefined }),
    });
    const deps = makeDeps(ds);

    await handleCommand('/cli', ROOT_ID, makeLarkMessage(`/cli ${input}`), deps, LARK_APP_ID);

    expect(ds.session.cliLaunchSnapshot).toEqual(expect.objectContaining({ state: 'pending', entryId: cliId, cliId }));
    expect(deps.sessionReply).toHaveBeenLastCalledWith(ROOT_ID, expect.stringContaining(cliId), undefined, LARK_APP_ID, 'msg_001');
  });

  it('lists the candidates of an alias shared by several CLIs and keeps the current selection', async () => {
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ cliId: undefined }),
    });
    const deps = makeDeps(ds);
    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli hermes'), deps, LARK_APP_ID);
    const selected = ds.session.cliLaunchSnapshot;

    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli Trae'), deps, LARK_APP_ID);

    expect(ds.session.cliLaunchSnapshot).toBe(selected);
    expect(selected?.cliId).toBe('hermes');
    const reply = vi.mocked(deps.sessionReply).mock.lastCall?.[1] ?? '';
    expect(reply).toContain('/cli traex');
    expect(reply).toContain('/cli coco');
  });

  it('applies the operator check to a CLI picked by alias', async () => {
    vi.mocked(canOperate).mockReturnValueOnce(false);
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ cliId: undefined }),
    });
    const deps = makeDeps(ds);

    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli cc'), deps, LARK_APP_ID);

    expect(ds.session.cliLaunchSnapshot).toBeUndefined();
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });

  it('rejects riff because it requires bot-level backend configuration', async () => {
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ cliId: undefined }),
    });
    const deps = makeDeps(ds);

    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli riff'), deps, LARK_APP_ID);

    expect(ds.session.cliLaunchSnapshot).toBeUndefined();
    expect(deps.sessionReply).toHaveBeenLastCalledWith(
      ROOT_ID,
      'CLI selection rejected: Riff requires bot-level backend configuration and cannot be selected per session',
      undefined,
      LARK_APP_ID,
      'msg_001',
    );
  });

  it('canonicalizes accepted CLI ids before persisting the selection', async () => {
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ cliId: undefined }),
    });

    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli CODEX'), makeDeps(ds), LARK_APP_ID);

    expect(ds.session.cliLaunchSnapshot?.cliId).toBe('codex');
    expect(ds.session.cliLaunchSnapshot?.entryId).toBe('codex');
  });

  it('rejects mixed-case Riff before persisting the selection', async () => {
    const ds = makeDaemonSession({
      hasHistory: false,
      session: makeSession({ cliId: undefined }),
    });
    const deps = makeDeps(ds);

    await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli RIFF'), deps, LARK_APP_ID);

    expect(ds.session.cliLaunchSnapshot).toBeUndefined();
    expect(deps.sessionReply).toHaveBeenLastCalledWith(
      ROOT_ID,
      'CLI selection rejected: Riff requires bot-level backend configuration and cannot be selected per session',
      undefined,
      LARK_APP_ID,
      'msg_001',
    );
  });
});

describe('/list-slash-command discovery', () => {
  beforeEach(() => {
    vi.mocked(discoverSlashCommandsForAdapter).mockClear();
    vi.mocked(buildSlashListCard).mockClear();
  });

  it('uses the Codex adapter directory instead of Claude .claude commands', async () => {
    const ds = makeDaemonSession({
      larkAppId: 'app-2',
      session: makeSession({ cliId: 'codex' }),
    });
    const deps = makeDeps(ds);

    await handleCommand('/slash', ROOT_ID, makeLarkMessage('/slash'), deps, 'app-2');

    expect(discoverSlashCommandsForAdapter).toHaveBeenCalledWith(
      '/home/testuser/projects',
      expect.objectContaining({ id: 'codex', skillsDir: join(codexHome(), 'skills') }),
    );
    expect(buildSlashListCard).toHaveBeenCalledWith(
      expect.objectContaining({
        cliName: 'codex',
        discovered: [{ name: '/project-cmd', description: 'Project command' }],
        discoverySupported: true,
      }),
      expect.anything(),
    );
  });

  it('uses the frozen compatible runtime name for an existing Codex session', async () => {
    vi.mocked(getBot).mockImplementation((() => ({
      botName: 'Vendor bot',
      config: {
        larkAppId: 'app-runtime',
        larkAppSecret: 'secret-1',
        cliId: 'codex' as const,
        cliPathOverride: 'vendor-codex',
        cliRuntime: {
          id: 'vendor-codex',
          displayName: 'Live Vendor Name',
          executable: 'vendor-codex',
          update: { provider: 'auto' as const },
        },
        workingDir: '~/projects',
        workingDirs: ['~/projects'],
      },
    })) as any);
    try {
      const ds = makeDaemonSession({
        larkAppId: 'app-runtime',
        session: makeSession({
          cliId: 'codex',
          cliPathOverride: 'vendor-codex',
          cliRuntime: {
            id: 'vendor-codex',
            displayName: 'Frozen Vendor Codex',
            executable: 'vendor-codex',
            source: 'configured',
            update: { provider: 'auto' },
          },
        }),
      });
      await handleCommand('/slash', ROOT_ID, makeLarkMessage('/slash'), makeDeps(ds), 'app-runtime');

      expect(buildSlashListCard).toHaveBeenCalledWith(
        expect.objectContaining({ cliName: 'Frozen Vendor Codex' }),
        expect.anything(),
      );
    } finally {
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });

  it('mirrors the frozen CLI in the listing: Codex App shows only compact, interactive Codex keeps /goal', async () => {
    mockCodexAppBot(); // bot CURRENT config.cliId = 'codex-app'

    // Only the framed compact action is allowed.
    const appDs = makeDaemonSession({
      larkAppId: CODEX_APP_ID,
      session: makeSession({ cliId: 'codex-app' }),
    });
    await handleCommand('/slash', ROOT_ID, makeLarkMessage('/slash'), makeDeps(appDs), CODEX_APP_ID);
    expect(buildSlashListCard).toHaveBeenLastCalledWith(
      expect.objectContaining({ builtin: ['/compact'], adapterDefaults: [], custom: [] }),
      expect.anything(),
    );

    // Inverse: bot flipped to Codex App but this session is frozen as
    // interactive Codex → listing keeps builtin + the adapter-scoped /goal.
    vi.mocked(buildSlashListCard).mockClear();
    const tuiDs = makeDaemonSession({
      larkAppId: CODEX_APP_ID,
      session: makeSession({ cliId: 'codex' }),
    });
    await handleCommand('/slash', ROOT_ID, makeLarkMessage('/slash'), makeDeps(tuiDs), CODEX_APP_ID);
    const call = vi.mocked(buildSlashListCard).mock.calls.at(-1)?.[0] as any;
    expect(call.builtin).toContain('/model');
    expect(call.adapterDefaults).toContain('/goal');
  });

  it.each(['mira', 'mir', 'dsh'] as const)('shows NO passthrough for runner CLI %s', async (cliId) => {
    const ds = makeDaemonSession({
      larkAppId: LARK_APP_ID,
      session: makeSession({ cliId }),
    });
    await handleCommand('/slash', ROOT_ID, makeLarkMessage('/slash'), makeDeps(ds), LARK_APP_ID);
    expect(buildSlashListCard).toHaveBeenLastCalledWith(
      expect.objectContaining({ builtin: [], adapterDefaults: [], custom: [] }),
      expect.anything(),
    );
  });

  it('shows only effective custom passthrough commands (drops daemon-shadow + junk, normalizes)', async () => {
    // 手写 bots.json 可能留下 `/status`（遮蔽 daemon 命令，parser 出于兼容会保留但
    // 路由会丢弃）、非法项、大小写不一；展示侧须与 resolvePassthroughCommands 同口径。
    vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => {
      const b = defaultGetBot(id);
      (b.config as any).customPassthroughCommands = ['/status', '/b@d', '/GOAL', '/export', '/goal'];
      return b;
    }) as any);
    try {
      const deps = makeDeps(makeDaemonSession());
      await handleCommand('/slash', ROOT_ID, makeLarkMessage('/slash'), deps, LARK_APP_ID);
      expect(buildSlashListCard).toHaveBeenCalledWith(
        expect.objectContaining({ custom: ['/goal', '/export'] }),
        expect.anything(),
      );
    } finally {
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });

  it('keeps Claude-family filesystem discovery enabled', async () => {
    const deps = makeDeps(makeDaemonSession());

    await handleCommand('/slash', ROOT_ID, makeLarkMessage('/slash'), deps, LARK_APP_ID);

    expect(discoverSlashCommandsForAdapter).toHaveBeenCalledWith(
      '/home/testuser/projects',
      expect.objectContaining({ id: 'claude-code', claudeDataDir: expect.any(String) }),
    );
    expect(buildSlashListCard).toHaveBeenCalledWith(
      expect.objectContaining({
        cliName: 'Claude',
        discovered: [{ name: '/project-cmd', description: 'Project command' }],
        discoverySupported: true,
      }),
      expect.anything(),
    );
  });
});

describe('SESSIONLESS_DAEMON_COMMANDS set', () => {
  it('contains /group and its /g alias', () => {
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/group')).toBe(true);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/g')).toBe(true);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/project')).toBe(true);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/skills')).toBe(true);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/sessions')).toBe(true);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/cleanup-wt')).toBe(true);
  });

  it('is a subset of DAEMON_COMMANDS (they are still daemon-handled)', () => {
    for (const cmd of SESSIONLESS_DAEMON_COMMANDS) {
      expect(DAEMON_COMMANDS.has(cmd), `${cmd} must also be a daemon command`).toBe(true);
    }
  });

  it('keeps the whole /watch-comment family session-less', () => {
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/watch-comment')).toBe(true);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/subscribe-lark-doc')).toBe(false);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/vc')).toBe(false);
  });

  it('excludes conversation/state commands that need a session', () => {
    // These attach state to or operate on an active session, so they must
    // keep going through the session-creating path.
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/repo')).toBe(false);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/cd')).toBe(false);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/close')).toBe(false);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/stop')).toBe(false);
    expect(SESSIONLESS_DAEMON_COMMANDS.has('/card')).toBe(false);
  });
});

describe('EXISTING_SESSION_ONLY_DAEMON_COMMANDS set', () => {
  it('keeps /stop existing-session-only so it cannot create a phantom command session', () => {
    expect(EXISTING_SESSION_ONLY_DAEMON_COMMANDS.has('/stop')).toBe(true);
    expect(DAEMON_COMMANDS.has('/stop')).toBe(true);
  });

  it('keeps /lane existing-session-only so status and cleanup never create a phantom session', () => {
    expect(EXISTING_SESSION_ONLY_DAEMON_COMMANDS.has('/lane')).toBe(true);
    expect(DAEMON_COMMANDS.has('/lane')).toBe(true);
  });
});

describe('/project status', () => {
  it.each(['终态刷新修复', '终'.repeat(41)])('群回复隐藏完整或截断的尾部任务标记，正文样例 %#', async body => {
    vi.mocked(getBot).mockImplementation(((id?: string) => ({ ...defaultGetBot(id), resolvedAllowedUsers: ['ou_sender'] })) as any);
    vi.mocked(runProjectGroupSlashCommand).mockResolvedValueOnce({
      kind: 'status',
      config: { mode: 'project', coordinatorAppId: LARK_APP_ID, workerAppIds: [] },
      project: { title: (body + ' [task:0917f0d4099c854321c8aca3f1459c31]').slice(0, 80), phase: 'executing' },
    } as any);
    const deps = makeDeps();
    try {
      await handleCommand('/project', ROOT_ID, makeLarkMessage('/project status', { chatId: 'oc_project' }), deps, LARK_APP_ID);
    } finally {
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
    const reply = String(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]);
    expect(reply).toContain(body + ' · executing');
    expect(reply).not.toContain('[task:');
  });
});

describe('/context-sharing live card refresh', () => {
  it('repaints every active session for the updated bot and chat only', async () => {
    vi.mocked(getBot).mockImplementation(((id?: string) => ({
      ...defaultGetBot(id), resolvedAllowedUsers: ['ou_sender'],
    })) as any);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(defaultGetBot as any); });
    vi.mocked(runGroupContextSlashCommand).mockResolvedValueOnce({
      kind: 'updated', enabled: true, changed: true,
      settings: { enabled: true, allowHistoryLookup: true },
    } as any);
    onTestFinished(() => { vi.mocked(runGroupContextSlashCommand).mockReset(); });

    const target = makeDaemonSession();
    const sameGroup = makeDaemonSession({
      session: makeSession({ sessionId: 'sess-same-group', rootMessageId: 'om_same_group' }),
    });
    const otherBot = makeDaemonSession({
      larkAppId: 'app-2',
      session: makeSession({ sessionId: 'sess-other-bot', rootMessageId: 'om_other_bot' }),
    });
    const otherChat = makeDaemonSession({
      chatId: 'oc_other_chat',
      session: makeSession({ sessionId: 'sess-other-chat', rootMessageId: 'om_other_chat', chatId: 'oc_other_chat' }),
    });
    const deps = makeDeps(target);
    deps.activeSessions.set(sessionKey('om_same_group', LARK_APP_ID), sameGroup);
    deps.activeSessions.set(sessionKey('om_other_bot', 'app-2'), otherBot);
    deps.activeSessions.set(sessionKey('om_other_chat', LARK_APP_ID), otherChat);
    const { scheduleActiveRuntimePatch } = await import('../src/core/worker-pool.js');
    vi.mocked(scheduleActiveRuntimePatch).mockClear();
    onTestFinished(() => { vi.mocked(scheduleActiveRuntimePatch).mockClear(); });

    await handleCommand('/context-sharing', ROOT_ID,
      makeLarkMessage('/context-sharing on', { chatId: CHAT_ID }), deps, LARK_APP_ID);

    expect(vi.mocked(scheduleActiveRuntimePatch).mock.calls.map(call => call[0])).toEqual([target, sameGroup]);
  });

  it('uses direct missed-message wording and states that off hides the card segment', async () => {
    vi.mocked(getBot).mockImplementation(((id?: string) => ({
      ...defaultGetBot(id), resolvedAllowedUsers: ['ou_sender'],
    })) as any);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(defaultGetBot as any); });
    vi.mocked(runGroupContextSlashCommand).mockResolvedValueOnce({
      kind: 'updated', enabled: false, changed: true, settings: { enabled: false },
    } as any);
    onTestFinished(() => { vi.mocked(runGroupContextSlashCommand).mockReset(); });

    const deps = makeDeps();
    await handleCommand('/context-sharing', ROOT_ID,
      makeLarkMessage('/context-sharing off', { chatId: CHAT_ID }), deps, LARK_APP_ID);

    const reply = vi.mocked(deps.sessionReply).mock.calls[0]![1] as string;
    expect(reply).toContain('漏读提示');
    expect(reply).toContain('不再显示');
    expect(reply).not.toContain('上下文共享');
  });
});

describe('/botconfig text snapshot path privacy', () => {
  it.each([
    { enabled: true, chatType: 'group', redacted: true },
    { enabled: false, chatType: 'group', redacted: false },
    { enabled: true, chatType: 'p2p', redacted: false },
  ] as const)('formats /botconfig get in $chatType with path privacy $enabled', async ({ enabled, chatType, redacted }) => {
    onTestFinished(setHideLocalAddressesResolver(() => enabled));
    const bot = defaultGetBot();
    const defaultDir = '/srv/work/Default OtherSuffix';
    const summary = '/srv/docs/Summary SummarySuffix';
    const assistant = '/srv/templates/Assistant TemplateSuffix';
    const authorizer = '/srv/bin/External AuthorizerSuffix';
    const jwtHome = '/srv/auth/Jwt HomeSuffix';
    const jwtBinary = '/srv/bin/Refresh BinarySuffix';
    const shell = '/srv/bin/Login ShellSuffix';
    const scriptArg = '/srv/scripts/Refresh ScriptSuffix';
    vi.mocked(getBot).mockReturnValue({
      ...bot, config: {
        ...bot.config, workingDirs: [receiptDir], defaultWorkingDir: defaultDir, summaryMemoryPath: summary,
        assistantTemplateDir: assistant, launchShell: shell, externalActorAuthorization: { enabled: true, command: authorizer, waitTimeoutMs: 1234 },
        riff: { baseUrl: 'https://example.test', jwtHome, jwtRefreshCmd: [jwtBinary, scriptArg, '--profile-flag'] },
      }, resolvedAllowedUsers: ['ou_sender'],
    } as ReturnType<typeof getBot>);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(defaultGetBot as any); });
    const deps = makeDeps();

    await handleCommand('/botconfig', ROOT_ID, makeLarkMessage('/botconfig get', { chatType }), deps, LARK_APP_ID);

    const reply = vi.mocked(deps.sessionReply).mock.calls[0]![1];
    expectReceiptPath(reply, redacted);
    for (const path of [defaultDir, summary, assistant, shell, authorizer, jwtHome, jwtBinary, scriptArg]) {
      if (redacted) {
        expect(reply).not.toContain(path);
        expect(reply).not.toContain(path.split(' ')[1]);
      } else expect(reply).toContain(path);
    }
    expect(reply).toContain('--profile-flag');
    expect(reply).toContain('1234');
  });

  it('still answers /botconfig get in a redacted group when hand-edited values have unexpected shapes', async () => {
    onTestFinished(setHideLocalAddressesResolver(() => true));
    const bot = defaultGetBot();
    vi.mocked(getBot).mockReturnValue({
      ...bot, config: {
        ...bot.config, workingDirs: [receiptDir, 42 as unknown as string], launchShell: 'fish',
        riff: { baseUrl: 'https://example.test', jwtRefreshCmd: 'refresh-token --now' as unknown as string[] },
      }, resolvedAllowedUsers: ['ou_sender'],
    } as ReturnType<typeof getBot>);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(defaultGetBot as any); });
    const deps = makeDeps();

    await handleCommand('/botconfig', ROOT_ID, makeLarkMessage('/botconfig get', { chatType: 'group' }), deps, LARK_APP_ID);

    const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1];
    expect(reply).toContain('refresh-token --now');
    expect(reply).toContain('fish');
    expectReceiptPath(reply!, true);
  });

  it('scrubs embedded host paths inside composite riff jwtRefreshCmd argv', async () => {
    onTestFinished(setHideLocalAddressesResolver(() => true));
    const bot = defaultGetBot();
    vi.mocked(getBot).mockReturnValue({
      ...bot, config: {
        ...bot.config,
        riff: {
          baseUrl: 'https://example.test',
          jwtRefreshCmd: [
            'env',
            'HOME=/home/alice',
            '/srv/bin/refresh-binary',
            '-c',
            'refresh --config=/srv/private/token.json',
          ],
        },
      }, resolvedAllowedUsers: ['ou_sender'],
    } as ReturnType<typeof getBot>);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(defaultGetBot as any); });
    const deps = makeDeps();

    await handleCommand('/botconfig', ROOT_ID, makeLarkMessage('/botconfig get', { chatType: 'group' }), deps, LARK_APP_ID);

    const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
    expect(reply).not.toContain('/home/alice');
    expect(reply).not.toContain('/srv/private/token.json');
    expect(reply).not.toContain('/srv/bin/refresh-binary');
    // Structural tokens and non-path flags stay readable.
    expect(reply).toContain('env');
    expect(reply).toContain('HOME=');
    expect(reply).toContain('--config=');
    expect(reply).toContain('-c');
  });

  it('scrubs embedded paths in a malformed string jwtRefreshCmd without dropping the value', async () => {
    onTestFinished(setHideLocalAddressesResolver(() => true));
    const bot = defaultGetBot();
    vi.mocked(getBot).mockReturnValue({
      ...bot, config: {
        ...bot.config,
        riff: { baseUrl: 'https://example.test', jwtRefreshCmd: 'refresh --config=/srv/private/token.json' as unknown as string[] },
      }, resolvedAllowedUsers: ['ou_sender'],
    } as ReturnType<typeof getBot>);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(defaultGetBot as any); });
    const deps = makeDeps();

    await handleCommand('/botconfig', ROOT_ID, makeLarkMessage('/botconfig get', { chatType: 'group' }), deps, LARK_APP_ID);

    const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
    expect(reply).not.toContain('/srv/private/token.json');
    expect(reply).toContain('refresh --config=');
  });

  it('keeps composite riff jwtRefreshCmd argv verbatim when the switch is off', async () => {
    onTestFinished(setHideLocalAddressesResolver(() => false));
    const bot = defaultGetBot();
    vi.mocked(getBot).mockReturnValue({
      ...bot, config: {
        ...bot.config,
        riff: { baseUrl: 'https://example.test', jwtRefreshCmd: ['env', 'HOME=/home/alice', 'refresh --config=/srv/private/token.json'] },
      }, resolvedAllowedUsers: ['ou_sender'],
    } as ReturnType<typeof getBot>);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(defaultGetBot as any); });
    const deps = makeDeps();

    await handleCommand('/botconfig', ROOT_ID, makeLarkMessage('/botconfig get', { chatType: 'group' }), deps, LARK_APP_ID);

    const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
    expect(reply).toContain('HOME=/home/alice');
    expect(reply).toContain('--config=/srv/private/token.json');
  });
});

describe('/botconfig skills JSON text command', () => {
  it('persists skills as a parsed policy object, not a raw JSON string', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-skills-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'codex',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Codex',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'codex' as const,
        allowedUsers: ['ou_sender'],
        workingDir: '~/projects',
        workingDirs: ['~/projects'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);

    try {
      await handleCommand(
        '/botconfig',
        ROOT_ID,
        makeLarkMessage('/botconfig set skills {"include":["skill:deploy-runbook"],"delivery":"prompt","projectSkills":"all"}', { senderId: 'ou_sender' }),
        makeDeps(),
        'app-1',
      );

      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored.skills).toEqual({ include: ['skill:deploy-runbook'] });
      expect(typeof stored.skills).toBe('object');
      expect(bot.config.skills).toEqual({ include: ['skill:deploy-runbook'] });
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });
});

describe('/botconfig defaultWorkingDirAutoWorktreeNotify boolean (#4961)', () => {
  it('text get/set/unset round-trips the worktree notice toggle under the strict admin gate', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-wt-notify-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'codex',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Codex',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'codex' as const,
        allowedUsers: ['ou_sender'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);
    const deps = makeDeps();
    const run = (content: string, senderId = 'ou_sender') => handleCommand(
      '/botconfig',
      ROOT_ID,
      makeLarkMessage(content, { senderId }),
      deps,
      'app-1',
    );
    const lastReply = () => vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] ?? '';

    try {
      // Default-on: an unset field reads as on.
      await run('/botconfig get');
      expect(lastReply()).toContain('defaultWorkingDirAutoWorktreeNotify = on');

      // set off persists the explicit false and hot-updates memory.
      await run('/botconfig set defaultWorkingDirAutoWorktreeNotify off');
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].defaultWorkingDirAutoWorktreeNotify).toBe(false);
      expect((bot.config as any).defaultWorkingDirAutoWorktreeNotify).toBe(false);
      expect(lastReply()).toContain('defaultWorkingDirAutoWorktreeNotify');

      await run('/botconfig get');
      expect(lastReply()).toContain('defaultWorkingDirAutoWorktreeNotify = off');

      // set on returns to the default-on representation (key removed).
      await run('/botconfig set defaultWorkingDirAutoWorktreeNotify on');
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('defaultWorkingDirAutoWorktreeNotify');
      expect((bot.config as any).defaultWorkingDirAutoWorktreeNotify).toBeUndefined();

      // Strict admin gate: a non-allowlisted sender cannot change it.
      vi.mocked(deps.sessionReply).mockClear();
      await run('/botconfig set defaultWorkingDirAutoWorktreeNotify off', 'ou_stranger');
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('defaultWorkingDirAutoWorktreeNotify');
      expect(lastReply()).toMatch(/owner|allowedUsers|管理员/);
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });
});

describe('/botconfig qoderPermissionMode text entry keeps canonical mixed-case values', () => {
  it('persists acceptEdits/dontAsk and snake aliases instead of lowercasing them away', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-qoder-enum-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'qodercli',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Qoder',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'qodercli' as const,
        allowedUsers: ['ou_sender'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);
    const deps = makeDeps();
    const run = (content: string) => handleCommand(
      '/botconfig', ROOT_ID, makeLarkMessage(content, { senderId: 'ou_sender' }), deps, 'app-1',
    );
    const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0];

    try {
      await run('/botconfig set qoderPermissionMode acceptEdits');
      expect(stored().qoderPermissionMode).toBe('acceptEdits');
      expect(bot.config.qoderPermissionMode).toBe('acceptEdits');

      await run('/botconfig set qoderPermissionMode dontAsk');
      expect(stored().qoderPermissionMode).toBe('dontAsk');

      // Ergonomic snake_case alias normalizes to the canonical camelCase value.
      await run('/botconfig set qoderPermissionMode accept_edits');
      expect(stored().qoderPermissionMode).toBe('acceptEdits');

      // A genuinely invalid value is rejected and leaves the last good value intact.
      vi.mocked(deps.sessionReply).mockClear();
      await run('/botconfig set qoderPermissionMode acceptEdit');
      expect(stored().qoderPermissionMode).toBe('acceptEdits');
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });
});

describe('/botconfig canTalkDaemonCommands uses the field parser (not the passthrough one)', () => {
  it('persists daemon commands via the text command path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-ctdc-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'codex',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Codex',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'codex' as const,
        allowedUsers: ['ou_sender'],
        workingDir: '~/projects',
        workingDirs: ['~/projects'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);

    try {
      await handleCommand(
        '/botconfig',
        ROOT_ID,
        // 默认 stringList 解析器（parseCustomPassthroughInput）会拒绝一切 daemon
        // 命令——本字段必须走 spec.parseList，否则这里被当成"空值"拒绝。
        makeLarkMessage('/botconfig set canTalkDaemonCommands status /Help', { senderId: 'ou_sender' }),
        makeDeps(),
        'app-1',
      );

      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored.canTalkDaemonCommands).toEqual(['/status', '/help']);
      expect((bot.config as any).canTalkDaemonCommands).toEqual(['/status', '/help']);
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });
});

describe('/botconfig reasoningEffort compatibility validation', () => {
  it('recovers a rejected MiniMax CLI switch through the command suggested in the reply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-cli-effort-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    const entry = {
      larkAppId: 'app-1', larkAppSecret: 'fixture', cliId: 'codex',
      reasoningEffort: 'high', allowedUsers: ['ou_sender'],
    };
    writeFileSync(configPath, JSON.stringify([entry]));
    const before = readFileSync(configPath, 'utf8');
    const bot = { config: { ...entry }, resolvedAllowedUsers: ['ou_sender'] };
    vi.mocked(getBot).mockReturnValue(bot as any);
    const deps = makeDeps();
    const run = (content: string) => handleCommand('/botconfig', ROOT_ID,
      makeLarkMessage(content, { senderId: 'ou_sender' }), deps, 'app-1');
    try {
      await run('/botconfig set cli minimax');
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(bot.config).toMatchObject({ cliId: 'codex', reasoningEffort: 'high' });
      const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] ?? '';
      const recovery = reply.match(/\/botconfig unset reasoningEffort/)?.[0];
      expect(recovery).toBeDefined();
      await run(recovery!);
      await run('/botconfig set cli minimax');
      expect(bot.config.cliId).toBe('minimax');
      expect(bot.config.reasoningEffort).toBeUndefined();
      const saved = JSON.parse(readFileSync(configPath, 'utf8'))[0];
      expect(saved.cliId).toBe('minimax');
      expect(saved.reasoningEffort).toBeUndefined();
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });

  it.each([
    ['set model MiniMax-M3', 'set model MiniMax-M3', 'MiniMax-M3'],
    ['unset model', 'unset model', undefined],
  ])('recovers a rejected MiniMax model change (%s) through the command suggested in the reply', async (_label, change, expectedModel) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-model-effort-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    const entry = {
      larkAppId: 'app-1', larkAppSecret: 'fixture', cliId: 'minimax',
      model: 'MiniMax-M3.1-Flash', reasoningEffort: 'xhigh', allowedUsers: ['ou_sender'],
    };
    writeFileSync(configPath, JSON.stringify([entry]));
    const before = readFileSync(configPath, 'utf8');
    const bot = { config: { ...entry }, resolvedAllowedUsers: ['ou_sender'] };
    vi.mocked(getBot).mockReturnValue(bot as any);
    const deps = makeDeps();
    const run = (content: string) => handleCommand('/botconfig', ROOT_ID,
      makeLarkMessage(content, { senderId: 'ou_sender' }), deps, 'app-1');
    try {
      await run(`/botconfig ${change}`);
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(bot.config).toMatchObject({ model: 'MiniMax-M3.1-Flash', reasoningEffort: 'xhigh' });
      const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] ?? '';
      expect(reply).not.toContain('reasoning_effort_not_supported_by_model');
      const recovery = reply.match(/\/botconfig unset reasoningEffort/)?.[0];
      expect(recovery).toBeDefined();
      await run(recovery!);
      await run(`/botconfig ${change}`);
      const saved = JSON.parse(readFileSync(configPath, 'utf8'))[0];
      expect(saved.model).toBe(expectedModel);
      expect(saved.reasoningEffort).toBeUndefined();
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });

  it('rejects unsupported TraeX reasoning effort before writing bots.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-reasoning-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'traex',
      model: 'DeepSeek-V4-Pro',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'TraeX',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'traex' as const,
        model: 'DeepSeek-V4-Pro',
        allowedUsers: ['ou_sender'],
        workingDir: '~/projects',
        workingDirs: ['~/projects'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);
    const deps = makeDeps();

    try {
      await handleCommand(
        '/botconfig',
        ROOT_ID,
        makeLarkMessage('/botconfig set reasoningEffort xhigh', { senderId: 'ou_sender' }),
        deps,
        'app-1',
      );

      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].reasoningEffort).toBeUndefined();
      expect((bot.config as any).reasoningEffort).toBeUndefined();
      expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('reasoning_effort_not_supported_by_model');
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });
});

describe('/botconfig set p2pOpen (私聊对话全开) via the real text command', () => {
  it('turns DMs on and off through `/botconfig set`, keeping bots.json tidy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-p2popen-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'codex',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Codex',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'codex' as const,
        allowedUsers: ['ou_sender'],
        workingDir: '~/projects',
        workingDirs: ['~/projects'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);

    // 真实入口是带 set 子命令的形式（`/botconfig` 只认 get/set/unset/help），
    // 所以这里执行的是用户会打的那串字，而不是直接调 applyConfigField。
    const run = (text: string) => handleCommand('/botconfig', ROOT_ID, makeLarkMessage(text, { senderId: 'ou_sender' }), makeDeps(), 'app-1');
    const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0];

    try {
      await run('/botconfig set p2pOpen on');
      expect(stored().p2pOpen).toBe(true);
      expect((bot.config as any).p2pOpen).toBe(true);

      // off → 删 key（缺省即关），内存同步成 undefined；与 dashboard 通道同语义。
      await run('/botconfig set p2pOpen off');
      expect('p2pOpen' in stored()).toBe(false);
      expect((bot.config as any).p2pOpen).toBeUndefined();
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });
});

describe('/botconfig set cardActionAckTimeoutMs via the real text command', () => {
  it('sets, range-checks, and unsets the bot-level ACK cutoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-card-ack-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'codex',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Codex',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'codex' as const,
        allowedUsers: ['ou_sender'],
        workingDir: '~/projects',
        workingDirs: ['~/projects'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);

    const run = (text: string) => handleCommand('/botconfig', ROOT_ID, makeLarkMessage(text, { senderId: 'ou_sender' }), makeDeps(), 'app-1');
    const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0];

    try {
      await run('/botconfig set cardActionAckTimeoutMs 1200');
      expect(stored().cardActionAckTimeoutMs).toBe(1_200);
      expect((bot.config as any).cardActionAckTimeoutMs).toBe(1_200);

      await run('/botconfig set cardActionAckTimeoutMs 2501');
      expect(stored().cardActionAckTimeoutMs).toBe(1_200);
      expect((bot.config as any).cardActionAckTimeoutMs).toBe(1_200);

      await run('/botconfig unset cardActionAckTimeoutMs');
      expect(stored().cardActionAckTimeoutMs).toBeUndefined();
      expect((bot.config as any).cardActionAckTimeoutMs).toBeUndefined();
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });
});

describe('/botconfig string field goes through coerceConfigValue (maxLen)', () => {
  it('persists pinStreamingCard and returns promptly even when hot reconciliation throws or hangs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-pinstreaming-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'codex',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Codex',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'codex' as const,
        allowedUsers: ['ou_sender'],
        workingDir: '~/projects',
        workingDirs: ['~/projects'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);
    const run = (text: string) => handleCommand('/botconfig', ROOT_ID, makeLarkMessage(text, { senderId: 'ou_sender' }), makeDeps(), 'app-1');
    const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0];
    const change = await import('../src/services/pin-streaming-card-change.js');

    try {
      const disposeThrow = change.registerPinStreamingCardChangeHandler(() => {
        throw new Error('reconcile failed');
      });
      await expect(run('/botconfig set pinStreamingCard on')).resolves.toBeUndefined();
      disposeThrow();
      expect(stored().pinStreamingCard).toBe(true);
      expect((bot.config as any).pinStreamingCard).toBe(true);

      let release!: () => void;
      const disposePending = change.registerPinStreamingCardChangeHandler(() => {
        void new Promise<void>((resolve) => { release = resolve; });
      });
      await expect(run('/botconfig set pinStreamingCard off')).resolves.toBeUndefined();
      disposePending();
      expect('pinStreamingCard' in stored()).toBe(false);
      expect((bot.config as any).pinStreamingCard).toBeUndefined();
      release();
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });

  it('rejects an over-long displayName and persists a valid one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-displayname-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1',
      larkAppSecret: 'secret-1',
      cliId: 'codex',
      allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Codex',
      config: {
        larkAppId: 'app-1',
        larkAppSecret: 'secret-1',
        cliId: 'codex' as const,
        allowedUsers: ['ou_sender'],
        workingDir: '~/projects',
        workingDirs: ['~/projects'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);

    try {
      // 65 chars > spec maxLen 64 → the IM text entry point must reject too.
      await handleCommand(
        '/botconfig',
        ROOT_ID,
        makeLarkMessage(`/botconfig set displayName ${'x'.repeat(65)}`, { senderId: 'ou_sender' }),
        makeDeps(),
        'app-1',
      );
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].displayName).toBeUndefined();
      expect((bot.config as any).displayName).toBeUndefined();

      await handleCommand(
        '/botconfig',
        ROOT_ID,
        makeLarkMessage('/botconfig set displayName 小助手', { senderId: 'ou_sender' }),
        makeDeps(),
        'app-1',
      );
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].displayName).toBe('小助手');
      expect((bot.config as any).displayName).toBe('小助手');
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  });
});

describe('/botconfig set allowedUsers surfaces owner-identity verdicts', () => {
  async function runAllow(text: string, detected: string[]) {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-botconfig-allow-'));
    const configPath = join(dir, 'bots.json');
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app-1', larkAppSecret: 'secret-1', cliId: 'codex', allowedUsers: ['ou_sender'],
    }]));
    const bot = {
      botName: 'Codex',
      config: {
        larkAppId: 'app-1', larkAppSecret: 'secret-1', cliId: 'codex' as const,
        allowedUsers: ['ou_sender'], workingDir: '~/projects', workingDirs: ['~/projects'],
      },
      resolvedAllowedUsers: ['ou_sender'],
    };
    vi.mocked(getBot).mockReturnValue(bot as any);
    vi.mocked(detectUnusableOwnerEntries).mockClear().mockResolvedValueOnce(detected);
    const deps = makeDeps();
    try {
      await handleCommand('/botconfig', ROOT_ID, makeLarkMessage(text, { senderId: 'ou_sender' }), deps, 'app-1');
      return {
        replies: deps.sessionReply.mock.calls.map((c: any[]) => String(c[1])),
        stored: JSON.parse(readFileSync(configPath, 'utf-8'))[0].allowedUsers,
        bot,
      };
    } finally {
      delete process.env.BOTS_CONFIG;
      rmSync(dir, { recursive: true, force: true });
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    }
  }

  it('rejects a foreign-app open_id with a localized reason that lists the entry', async () => {
    const { replies, stored, bot } = await runAllow('/botconfig set allowedUsers ou_sender, ou_foreign 确认', ['ou_foreign']);
    expect(vi.mocked(detectUnusableOwnerEntries)).toHaveBeenCalledWith('app-1', 'secret-1', 'feishu', ['ou_foreign'], { openApiBaseUrl: undefined, larkTransport: undefined });
    expect(replies).toEqual([t('cmd.config.allow_unusable_owner', { items: 'ou_foreign' }, 'zh')]);
    expect(replies[0]).not.toContain('unusable_owner_entries');
    expect(stored).toEqual(['ou_sender']);
    expect(bot.resolvedAllowedUsers).toEqual(['ou_sender']);
  });

  it('writes but warns when a union_id cannot be resolved by this app', async () => {
    // The precheck only probes ou_ (none besides the sender here); the warning
    // comes from the resolver's own per-entry verdict.
    const { replies, stored } = await runAllow('/botconfig set allowedUsers ou_sender on_ghost 确认', []);
    expect(vi.mocked(detectUnusableOwnerEntries)).not.toHaveBeenCalled();
    expect(stored).toEqual(['ou_sender', 'on_ghost']);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(t('cmd.config.allow_ok', { count: 1, total: 2 }, 'zh'));
    expect(replies[0]).toContain(t('cmd.config.allow_warn_union', { items: 'on_ghost' }, 'zh'));
  });

  it('writes but warns in /botconfig when an email/mobile definitively fails to resolve', async () => {
    // 邮箱确定性解析失败：照常落盘（可能临时不可见），回复里点名未生效条目，
    // 且不与 union_id 告警串台。
    const { replies, stored } = await runAllow('/botconfig set allowedUsers ou_sender, ghost@corp.com 确认', []);
    expect(stored).toEqual(['ou_sender', 'ghost@corp.com']);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain(t('cmd.config.allow_ok', { count: 1, total: 2 }, 'zh'));
    expect(replies[0]).toContain(t('cmd.config.allow_warn_contacts', { items: 'ghost@corp.com' }, 'zh'));
    expect(replies[0]).not.toContain('union_id');
  });
});

describe('/vc preparation command', () => {
  it('binds a regular chat-scope Agent session to the normalized meeting number', async () => {
    const ds = makeDaemonSession({
      scope: 'chat',
      session: makeSession({ scope: 'chat' }),
    });
    const deps = makeDeps(ds);

    await handleCommand(
      '/vc',
      ROOT_ID,
      makeLarkMessage('/vc prepare https://vc-my.larkoffice.com/j/688542737 --qa auto', { senderId: 'ou_owner' }),
      deps,
      LARK_APP_ID,
    );

    expect(putVcMeetingPreparation).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        larkAppId: LARK_APP_ID,
        meetingNo: '688542737',
        prepChatId: CHAT_ID,
        agentAppId: LARK_APP_ID,
        agentSessionId: 'sess-001',
        qaMode: 'auto',
      }),
    );
    expect(deps.sessionReply).toHaveBeenCalledWith(
      ROOT_ID,
      expect.stringMatching(/688542737[\s\S]*当前会话未绑定项目目录/),
      undefined,
      LARK_APP_ID,
      'msg_001',
    );
  });

  it('hides the bound project in the /vc group preparation receipt', async () => {
    onTestFinished(setHideLocalAddressesResolver(() => true));
    const deps = makeDeps(makeDaemonSession({ scope: 'chat', workingDir: receiptDir }));

    await handleCommand('/vc', ROOT_ID,
      makeLarkMessage('/vc prepare 688542737', { senderId: 'ou_owner' }), deps, LARK_APP_ID);

    const reply = vi.mocked(deps.sessionReply).mock.calls[0]![1];
    expect(reply).toContain('688542737');
    expectReceiptPath(reply, true);
  });

  it('reports the project already bound to the preparation session', async () => {
    const ds = makeDaemonSession({
      scope: 'chat',
      workingDir: '/work/ai-coding',
      session: makeSession({ scope: 'chat', workingDir: '/work/ai-coding' }),
    });
    const deps = makeDeps(ds);

    await handleCommand(
      '/vc',
      ROOT_ID,
      makeLarkMessage('/vc prepare 688542737', { senderId: 'ou_owner' }),
      deps,
      LARK_APP_ID,
    );

    expect(deps.sessionReply).toHaveBeenCalledWith(
      ROOT_ID,
      expect.stringContaining('已复用当前会话绑定的项目：/work/ai-coding'),
      undefined,
      LARK_APP_ID,
      'msg_001',
    );
  });

  it('tells the owner when the preparations file cannot be read instead of failing silently', async () => {
    const ds = makeDaemonSession({ scope: 'chat', session: makeSession({ scope: 'chat' }) });
    const deps = makeDeps(ds);
    const unavailable = new StoreFileUnavailableError(
      'vc-meeting-preparations-store', '/data/vc-meeting-preparations.json', 'read',
      Object.assign(new Error('too many open files'), { code: 'EMFILE' }),
    );
    vi.mocked(putVcMeetingPreparation).mockImplementationOnce(() => { throw unavailable; });
    vi.mocked(removeVcMeetingPreparationsByChat).mockImplementationOnce(() => { throw unavailable; });

    for (const content of ['/vc prepare 688542737', '/vc off']) {
      await handleCommand('/vc', ROOT_ID, makeLarkMessage(content, { senderId: 'ou_owner' }), deps, LARK_APP_ID);
    }

    const replies = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1]));
    expect(replies.filter(text => text.includes('会议准备记录暂时不可读写'))).toHaveLength(2);
    expect(replies.some(text => text.includes('会议准备群已就绪'))).toBe(false);
  });

  it('uses strict reads for the /vc answers, but a tolerant pre-read for /vc prepare', async () => {
    const ds = makeDaemonSession({ scope: 'chat', session: makeSession({ scope: 'chat' }) });
    const deps = makeDeps(ds);
    for (const content of ['/vc status', '/vc status 688542737', '/vc prepare 688542737']) {
      await handleCommand('/vc', ROOT_ID, makeLarkMessage(content, { senderId: 'ou_owner' }), deps, LARK_APP_ID);
    }
    const strict = { ioErrors: 'throw' };
    expect(listVcMeetingPreparations).toHaveBeenCalledWith(expect.any(String), LARK_APP_ID, strict);
    expect(getVcMeetingPreparation).toHaveBeenCalledWith(expect.any(String), LARK_APP_ID, '688542737', strict);
    // This read only feeds the "replaced" note; it must stay tolerant so a
    // corrupt file can still be rebuilt by the strict write that follows.
    expect(findVcMeetingPreparationByChat).toHaveBeenCalledWith(expect.any(String), LARK_APP_ID, CHAT_ID);
    expect(findVcMeetingPreparationByChat).not.toHaveBeenCalledWith(expect.any(String), LARK_APP_ID, CHAT_ID, strict);
  });

  it('names rebuild paths for corrupt content but asks for retry only for transient read failures', async () => {
    const ds = makeDaemonSession({ scope: 'chat', session: makeSession({ scope: 'chat' }) });
    const deps = makeDeps(ds);
    const corrupt = new StoreFileUnavailableError(
      'vc-meeting-preparations-store', '/data/vc-meeting-preparations.json', 'parse',
      new SyntaxError('Unexpected token b'),
    );
    const transient = new StoreFileUnavailableError(
      'vc-meeting-preparations-store', '/data/vc-meeting-preparations.json', 'read',
      Object.assign(new Error('i/o error'), { code: 'EIO' }),
    );
    vi.mocked(listVcMeetingPreparations).mockImplementationOnce(() => { throw corrupt; });
    vi.mocked(getVcMeetingPreparation).mockImplementationOnce(() => { throw transient; });

    await handleCommand('/vc', ROOT_ID, makeLarkMessage('/vc status', { senderId: 'ou_owner' }), deps, LARK_APP_ID);
    await handleCommand('/vc', ROOT_ID, makeLarkMessage('/vc status 688542737', { senderId: 'ou_owner' }), deps, LARK_APP_ID);

    const replies = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1]));
    expect(replies.some(text => text.includes('文件已损坏') && text.includes('/vc prepare'))).toBe(true);
    const corruptReply = replies.find(text => text.includes('文件已损坏'))!;
    expect(corruptReply.includes('请稍后重试')).toBe(false);
    expect(replies.some(text => text.includes('暂时不可读写') && text.includes('请稍后重试'))).toBe(true);
  });

  it('removes all of the bot\'s preparations in one store update for /vc off all', async () => {
    const ds = makeDaemonSession({ scope: 'chat', session: makeSession({ scope: 'chat' }) });
    const deps = makeDeps(ds);
    vi.mocked(removeVcMeetingPreparationsForApp).mockReturnValueOnce(3);

    await handleCommand('/vc', ROOT_ID, makeLarkMessage('/vc off all', { senderId: 'ou_owner' }), deps, LARK_APP_ID);

    expect(removeVcMeetingPreparationsForApp).toHaveBeenCalledWith(expect.any(String), LARK_APP_ID);
    expect(removeVcMeetingPreparation).not.toHaveBeenCalled();
    expect(vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1])))
      .toContain('已解除 3 条会议准备绑定。');
  });
});

describe('PASSTHROUGH_COMMANDS set', () => {
  it('should contain expected slash commands forwarded to CLI', () => {
    for (const cmd of ['/compact', '/model', '/clear', '/plugin', '/usage', '/context', '/cost', '/mcp', '/diff', '/btw', '/effort']) {
      expect(PASSTHROUGH_COMMANDS.has(cmd), `Expected PASSTHROUGH_COMMANDS to contain ${cmd}`).toBe(true);
    }
  });

  it('every passthrough command is a slash command and unique', () => {
    for (const cmd of PASSTHROUGH_COMMANDS) {
      expect(cmd.startsWith('/'), `${cmd} should start with /`).toBe(true);
      expect(cmd, `${cmd} should be lowercase`).toBe(cmd.toLowerCase());
    }
  });

  it('should not overlap with DAEMON_COMMANDS', () => {
    for (const cmd of PASSTHROUGH_COMMANDS) {
      expect(DAEMON_COMMANDS.has(cmd), `${cmd} must not be in both sets`).toBe(false);
    }
  });

  it('keeps raw passthrough off structured/service CLIs while honoring a frozen interactive override', () => {
    mockCodexAppBot();

    // App Server turns must use the structured message lane; raw_input has no
    // matching dispatch reservation and would leave the session stuck after
    // the model final arrives.
    expect([...resolvePassthroughCommands(CODEX_APP_ID)]).toEqual(['/compact']);

    // Existing sessions freeze their CLI. A pre-switch interactive Codex
    // session must retain native slash passthrough even if the bot config now
    // points at Codex App, while the inverse must stay structured.
    expect(resolvePassthroughCommands(CODEX_APP_ID, 'codex').has('/model')).toBe(true);
    expect([...resolvePassthroughCommands(LARK_APP_ID, 'codex-app')]).toEqual(['/compact']);
    // Runner adapters (mira/mir/dsh) only accept framed input; raw slash
    // passthrough would be rejected by the runner and wedge the session.
    expect(resolvePassthroughCommands(LARK_APP_ID, 'mira').size).toBe(0);
    expect(resolvePassthroughCommands(LARK_APP_ID, 'mir').size).toBe(0);
    expect(resolvePassthroughCommands(LARK_APP_ID, 'dsh').size).toBe(0);
    expect(cliHasNoRawPassthroughSurface('minimax')).toBe(true);
    expect(resolvePassthroughCommands(LARK_APP_ID, 'minimax').size).toBe(0);
    // ebsd is interactive, but every external message must pass through the
    // service-user envelope and structured terminal-marker ledger.
    expect(cliHasNoRawPassthroughSurface('ebsd')).toBe(true);
    expect(resolvePassthroughCommands(LARK_APP_ID, 'ebsd').size).toBe(0);
  });

  it('keeps raw passthrough off Riff while mojo and interactive Codex keep theirs', () => {
    // Riff turns every write into its own remote task: `/compact` and its Enter
    // would arrive as two remote prompts and no slash parser would see it.
    expect(cliHasNoRawPassthroughSurface('riff')).toBe(true);
    expect(resolvePassthroughCommands(LARK_APP_ID, 'riff').size).toBe(0);
    expect(resolvePassthroughCommands(LARK_APP_ID, 'mojo').has('/compact')).toBe(true);
    expect(resolvePassthroughCommands(LARK_APP_ID, 'codex').has('/compact')).toBe(true);
  });

  it('threads the frozen CLI through the ADAPTER-SCOPED layer, not just the builtin set', () => {
    // Regression for the earlier miss: the override only guarded the codex-app
    // early return, so `resolveAdapterDefaultPassthroughCommands` still read the
    // bot's CURRENT config. When the bot default flips codex→codex-app, a frozen
    // interactive Codex session then LOST its adapter-scoped `/goal` (it fell
    // through as a plain message instead of raw_input). Builtin `/model` masked
    // this because it never touches the adapter layer — so assert `/goal`.
    mockCodexAppBot(); // bot CURRENT config.cliId = 'codex-app'

    // Frozen interactive Codex session (override='codex'): keeps native /goal.
    expect(resolvePassthroughCommands(CODEX_APP_ID, 'codex').has('/goal')).toBe(true);
    expect(resolveAdapterDefaultPassthroughCommands(CODEX_APP_ID, 'codex')).toContain('/goal');
    // No override → reads current codex-app config → adapter layer is empty.
    expect(resolveAdapterDefaultPassthroughCommands(CODEX_APP_ID)).not.toContain('/goal');
    // Inverse: a bot whose current CLI is codex, frozen as codex-app → framed compaction only.
    expect([...resolvePassthroughCommands('app-2', 'codex-app')]).toEqual(['/compact']);
    expect(resolveAdapterDefaultPassthroughCommands('app-2', 'codex-app')).not.toContain('/goal');
  });

  it('keeps /goal out of the global passthrough list but enables it for Claude and Codex adapters', () => {
    expect(PASSTHROUGH_COMMANDS.has('/goal')).toBe(false);
    expect(resolvePassthroughCommands('app-1').has('/goal')).toBe(true);
    expect(resolvePassthroughCommands('app-2').has('/goal')).toBe(true);
  });

  it('keeps TRAE native /goal available for a frozen session after switching the bot CLI', () => {
    expect(resolvePassthroughCommands('app-2', 'traex').has('/goal')).toBe(true);
    expect(resolveAdapterDefaultPassthroughCommands('app-2', 'traex')).toContain('/goal');
    expect([...resolvePassthroughCommands('app-2', 'codex-app')]).toEqual(['/compact']);
  });

  it.each(['seed', 'relay'])('enables native goal passthrough and cold-start for %s', cliId => {
    expect(resolveAdapterDefaultPassthroughCommands('app-2', cliId)).toContain('/goal');
  });

  it('routes configured command names while preserving the full native command text', async () => {
    const { classifySlash } = await import('../src/core/command-router.js');
    const { writeRawCommandLine } = await import('../src/core/raw-command-writer.js');
    const previous = vi.mocked(getBot).getMockImplementation()!;
    const bot = getBot('app-2');
    try {
      bot.config.customPassthroughCommands = ['/export'];
      vi.mocked(getBot).mockReturnValue(bot);
      const passthrough = resolvePassthroughCommands('app-2');
      expect(passthrough.has('/export')).toBe(true);
      expect(resolvePassthroughCommands('app-2', undefined, false).has('/export')).toBe(false);
      const content = '/export "release notes 中文" --format json --path C:\\tmp\\report';
      const decision = classifySlash({ text: content, cliId: 'codex', context: 'thread', phase: 'running',
        passthrough, coldStartPassthrough: new Set(), senderIsBot: false, acceptSlashFromBots: false });
      expect(decision).toEqual({ kind: 'passthrough', cmd: '/export', content, delivery: 'to_session' });
      const backend = { sendText: vi.fn(() => true), sendSpecialKeys: vi.fn(() => true), write: vi.fn(() => true) };
      await writeRawCommandLine(backend, content, { delay: async () => {} });
      expect(backend.sendText).toHaveBeenCalledWith(content);
      expect(backend.sendSpecialKeys).toHaveBeenCalledWith('Enter');
    } finally { vi.mocked(getBot).mockImplementation(previous); }
  });

  it('forwards /fast as a global passthrough WITHOUT cold-start (not adapter-scoped)', () => {
    // /fast is a tier toggle, not "start a unit of work": it lives in the global
    // PASSTHROUGH_COMMANDS (forwarded to Codex on an existing session), and is
    // deliberately NOT in any adapter's defaultPassthroughCommands — so a bare
    // /fast in an empty topic must not cold-start a session (owner policy).
    // Regression guard: an earlier revision put /fast in the codex adapter
    // default, which both broke that no-cold-start policy and (before that) a
    // revision that removed /fast from every set left it never reaching Codex.
    expect(PASSTHROUGH_COMMANDS.has('/fast')).toBe(true);
    expect(resolvePassthroughCommands('app-2').has('/fast')).toBe(true); // codex
    expect(resolvePassthroughCommands('app-1').has('/fast')).toBe(true); // claude-code (harmless unknown-command)
    expect(resolvePassthroughCommands(undefined).has('/fast')).toBe(true);
    expect(resolveAdapterDefaultPassthroughCommands('app-2')).not.toContain('/fast'); // no cold-start
    expect(resolveAdapterDefaultPassthroughCommands('app-1')).not.toContain('/fast');
  });

  it('exposes /effort globally to every CLI (best-effort passthrough)', () => {
    // /effort 放在全局 PASSTHROUGH_COMMANDS,而非某个 adapter 的 defaultPassthroughCommands
    // ——所有 CLI 都尽力透传(Claude 家族 / Codex 原生支持;其它 CLI 认不得顶多回
    // unknown-command,不崩溃)。未来新 CLI 零改动自动继承。
    expect(PASSTHROUGH_COMMANDS.has('/effort')).toBe(true);
    expect(resolvePassthroughCommands('app-1').has('/effort')).toBe(true); // claude-code
    expect(resolvePassthroughCommands('app-2').has('/effort')).toBe(true); // codex
    // 无 bot 上下文时也回落到全局集合,仍含 /effort。
    expect(resolvePassthroughCommands(undefined).has('/effort')).toBe(true);
  });

  it('keeps /effort OUT of the adapter default layer so it never gains cold-start', () => {
    // 核心语义护栏:冷启动能力(空 topic 里发命令能否拉起新会话)只认 adapter 层的
    // defaultPassthroughCommands(见 daemon.ts 的 isInitialSessionPassthrough →
    // resolveAdapterDefaultPassthroughCommands),不认全局 PASSTHROUGH_COMMANDS。
    // /effort 是「调档」而非「开一段工作」的命令,必须留在全局层、绝不进 adapter 层,
    // 否则空话题单发 /effort 会凭空 spawn 一个没活干的会话。这条断言锁住该语义:
    // 即使有人日后误把 /effort 加回某个 adapter 的 default,resolvePassthroughCommands
    // 层的可见性测试仍会全绿(全局也有),唯有这里能抓住回归。
    expect(resolveAdapterDefaultPassthroughCommands('app-1')).not.toContain('/effort'); // claude-code
    expect(resolveAdapterDefaultPassthroughCommands('app-2')).not.toContain('/effort'); // codex
    // /goal 相反:它是「开启目标工作」的命令,刻意留在 adapter 层保留冷启动语义。
    expect(resolveAdapterDefaultPassthroughCommands('app-1')).toContain('/goal');
    expect(resolveAdapterDefaultPassthroughCommands('app-2')).toContain('/goal');
  });

  it('does not expose Codex interactive /title through the Lark channel', () => {
    expect(PASSTHROUGH_COMMANDS.has('/title')).toBe(false);
    expect(DAEMON_COMMANDS.has('/title')).toBe(false);
    expect(resolvePassthroughCommands('app-2').has('/title')).toBe(false);
  });

  it('excludes Antigravity unconditional modal commands while keeping other CLIs unchanged', () => {
    const excluded = resolveAdapterExcludedPassthroughCommands('app-1', 'antigravity');
    expect(excluded).toEqual(expect.arrayContaining(['/usage', '/context', '/mcp', '/diff']));

    const agyEffective = resolvePassthroughCommands('app-1', 'antigravity');
    const agyDefaults = resolvePassthroughCommands('app-1', 'antigravity', false);
    for (const cmd of ['/usage', '/context', '/mcp', '/diff']) {
      expect(agyEffective.has(cmd)).toBe(false);
      expect(agyDefaults.has(cmd)).toBe(false);
      expect(classifyBlockedPassthroughCommand(cmd, 'app-1', 'antigravity')).toEqual({
        kind: 'excluded_by_adapter',
        cmd,
        cliId: 'antigravity',
      });
    }
    // Safe/parameterizable Antigravity commands remain in the effective set.
    for (const cmd of ['/clear', '/new', '/btw', '/model', '/effort', '/plugin']) {
      expect(agyEffective.has(cmd)).toBe(true);
    }

    // Bare selector-modal commands are blocked; parameterized calls stay allowed.
    // Authenticated real-PTY matrix on agy 1.5.22 confirms all three bare forms
    // open esc-close modals in the production fleet state.
    expect(resolveAdapterArgRequiredPassthroughCommands('app-1', 'antigravity')).toEqual(['/model', '/effort', '/plugin']);
    for (const cmd of ['/model', '/effort', '/plugin']) {
      expect(classifyPassthroughRequiresArgs(cmd, cmd, 'app-1', 'antigravity')).toEqual({
        kind: 'requires_args',
        cmd,
        cliId: 'antigravity',
      });
      expect(classifyPassthroughRequiresArgs(cmd, `${cmd}   `, 'app-1', 'antigravity')).toEqual({
        kind: 'requires_args',
        cmd,
        cliId: 'antigravity',
      });
    }
    expect(classifyPassthroughRequiresArgs('/model', '/model gemini-3.1-pro', 'app-1', 'antigravity')).toBeUndefined();
    expect(classifyPassthroughRequiresArgs('/effort', '/effort high', 'app-1', 'antigravity')).toBeUndefined();
    expect(classifyPassthroughRequiresArgs('/plugin', '/plugin list', 'app-1', 'antigravity')).toBeUndefined();

    // Transport-aware adapter capabilities: the ACP adapter is runner-framed and
    // declares no TUI modal lists, so ACP sessions keep /usage and bare /model.
    expect(resolveAdapterExcludedPassthroughCommands('app-1', 'antigravity', 'acp')).toEqual([]);
    expect(resolveAdapterArgRequiredPassthroughCommands('app-1', 'antigravity', 'acp')).toEqual([]);
    const agyAcp = resolvePassthroughCommands('app-1', 'antigravity', true, 'acp');
    expect(agyAcp.has('/usage')).toBe(true);
    expect(agyAcp.has('/model')).toBe(true);
    expect(classifyBlockedPassthroughCommand('/usage', 'app-1', 'antigravity', 'acp')).toBeUndefined();
    expect(classifyPassthroughRequiresArgs('/model', '/model', 'app-1', 'antigravity', 'acp')).toBeUndefined();
    expect(classifyBlockedPassthroughCommand('/usage', 'app-1', 'antigravity', 'terminal')).toEqual({
      kind: 'excluded_by_adapter',
      cmd: '/usage',
      cliId: 'antigravity',
    });

    // Zero breaking change for other interactive CLIs.
    for (const otherCli of ['claude-code', 'codex', 'seed', 'relay', 'pi', 'traex', 'zcode']) {
      const resolved = resolvePassthroughCommands('app-1', otherCli);
      for (const cmd of ['/usage', '/context', '/mcp', '/diff', '/model', '/effort', '/plugin']) {
        expect(resolved.has(cmd), `${otherCli} should keep ${cmd}`).toBe(true);
      }
      expect(classifyBlockedPassthroughCommand('/usage', 'app-1', otherCli)).toBeUndefined();
      expect(classifyPassthroughRequiresArgs('/model', '/model', 'app-1', otherCli)).toBeUndefined();
    }
  });

  it('applies bot-level disabledPassthroughCommands with deny-wins precedence over defaults and custom', () => {
    const previous = vi.mocked(getBot).getMockImplementation()!;
    const bot = defaultGetBot('app-1');
    try {
      bot.config.customPassthroughCommands = ['/export', '/usage', '/status'];
      bot.config.disabledPassthroughCommands = ['/usage', '/goal', '/export', '/status'];
      vi.mocked(getBot).mockReturnValue(bot);

      const effective = resolvePassthroughCommands('app-1');
      // Disabled overrides builtin (/usage), adapter default (/goal), and custom (/export).
      expect(effective.has('/usage')).toBe(false);
      expect(effective.has('/goal')).toBe(false);
      expect(effective.has('/export')).toBe(false);
      // Unmentioned defaults remain intact.
      expect(effective.has('/compact')).toBe(true);
      expect(effective.has('/clear')).toBe(true);
      // includeCustom=false still reports CLI defaults for Dashboard display.
      const defaultsOnly = resolvePassthroughCommands('app-1', undefined, false);
      expect(defaultsOnly.has('/usage')).toBe(true);
      expect(defaultsOnly.has('/goal')).toBe(true);
      expect(defaultsOnly.has('/export')).toBe(false);

      expect(classifyBlockedPassthroughCommand('/usage', 'app-1')).toEqual({
        kind: 'disabled_by_bot',
        cmd: '/usage',
        cliId: 'claude-code',
      });
      // Daemon commands cannot be disabled via disabledPassthroughCommands.
      expect(classifyBlockedPassthroughCommand('/status', 'app-1')).toBeUndefined();
      expect(formatBlockedPassthroughReply({ kind: 'disabled_by_bot', cmd: '/usage', cliId: 'claude-code' }, 'zh'))
        .toContain('/usage');
      expect(formatBlockedPassthroughReply({ kind: 'excluded_by_adapter', cmd: '/usage', cliId: 'antigravity' }, 'en'))
        .toContain('/term');
      expect(formatBlockedPassthroughReply({ kind: 'requires_args', cmd: '/model', cliId: 'antigravity' }, 'zh'))
        .toContain('/model <模型名>');
    } finally {
      vi.mocked(getBot).mockImplementation(previous);
    }
  });

  it('matches a disabled command family by first token for card-style full invocations', () => {
    // Reply-card model picker passes the full `/model <slug>` string as `cmd`;
    // normalizing the whole string would turn it into `/model-gpt-test` and miss
    // a `disabledPassthroughCommands: ['/model']` entry (R1 blocker 1).
    const previous = vi.mocked(getBot).getMockImplementation()!;
    const bot = defaultGetBot('app-1');
    try {
      bot.config.disabledPassthroughCommands = ['/model'];
      vi.mocked(getBot).mockReturnValue(bot);

      expect(classifyBlockedPassthroughCommand('/model gpt-test', 'app-1')).toEqual({
        kind: 'disabled_by_bot',
        cmd: '/model',
        cliId: 'claude-code',
      });
      expect(classifyBlockedPassthroughCommand('/model gemini-3.1-pro --reasoning=high', 'app-1')).toEqual({
        kind: 'disabled_by_bot',
        cmd: '/model',
        cliId: 'claude-code',
      });
      expect(classifyBlockedPassthroughCommand('/model', 'app-1')).toEqual({
        kind: 'disabled_by_bot',
        cmd: '/model',
        cliId: 'claude-code',
      });
      // Unrelated command families are unaffected.
      expect(classifyBlockedPassthroughCommand('/modelx', 'app-1')).toBeUndefined();
    } finally {
      vi.mocked(getBot).mockImplementation(previous);
    }
  });

  it('lets customPassthroughCommands re-allow an adapter-excluded command unless also disabled', () => {
    const previous = vi.mocked(getBot).getMockImplementation()!;
    const bot = defaultGetBot('app-1');
    try {
      bot.config.cliId = 'antigravity';
      bot.config.customPassthroughCommands = ['/usage'];
      bot.config.disabledPassthroughCommands = undefined;
      vi.mocked(getBot).mockReturnValue(bot);

      expect(resolvePassthroughCommands('app-1').has('/usage')).toBe(true);
      expect(classifyBlockedPassthroughCommand('/usage', 'app-1')).toBeUndefined();

      // Adding the same command to disabledPassthroughCommands wins (deny-wins).
      bot.config.disabledPassthroughCommands = ['/usage'];
      expect(resolvePassthroughCommands('app-1').has('/usage')).toBe(false);
      expect(classifyBlockedPassthroughCommand('/usage', 'app-1')).toEqual({
        kind: 'disabled_by_bot',
        cmd: '/usage',
        cliId: 'antigravity',
      });
    } finally {
      vi.mocked(getBot).mockImplementation(previous);
    }
  });

  it('keeps /list-slash-command aligned with adapter exclusions and bot disabled commands', async () => {
    const previous = vi.mocked(getBot).getMockImplementation()!;
    const bot = defaultGetBot('app-1');
    try {
      bot.config.cliId = 'antigravity';
      bot.config.customPassthroughCommands = ['/export', '/diff'];
      bot.config.disabledPassthroughCommands = ['/compact', '/diff'];
      vi.mocked(getBot).mockReturnValue(bot);

      const ds = makeDaemonSession({ session: makeSession({ cliId: 'antigravity' }) });
      const deps = makeDeps(ds);
      await handleCommand('/list-slash-command', ROOT_ID, makeLarkMessage('/list-slash-command'), deps, LARK_APP_ID);

      const cardJson = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      const params = JSON.parse(cardJson) as {
        builtin: string[];
        custom: string[];
        excluded: string[];
        disabled: string[];
      };
      expect(params.builtin).not.toContain('/usage');
      expect(params.builtin).not.toContain('/compact');
      expect(params.builtin).toContain('/clear');
      expect(params.custom).toContain('/export');
      expect(params.custom).not.toContain('/diff');
      expect(params.excluded).toEqual(expect.arrayContaining(['/usage', '/context', '/mcp']));
      expect(params.excluded).not.toContain('/diff');
      expect(params.disabled).toEqual(['/compact', '/diff']);
    } finally {
      vi.mocked(getBot).mockImplementation(previous);
    }
  });
});

describe('parseSlashCommandInvocation', () => {
  it('parses a normal daemon command', () => {
    expect(parseSlashCommandInvocation('/adopt 0:2.0')).toEqual({
      cmd: '/adopt',
      content: '/adopt 0:2.0',
    });
  });

  it('ignores placeholder command examples', () => {
    expect(parseSlashCommandInvocation('/adopt <pane>')).toBeNull();
    expect(parseSlashCommandInvocation('/adopt --takeover [<pane>]')).toBeNull();
  });

  it('ignores multi-line slash command lists', () => {
    const content = [
      '/adopt <pane>',
      '/adopt --takeover [<pane>]',
      '/adopt --takeover --kill-origin <pane?>',
      '这三个没人会用的吧？',
    ].join('\n');
    expect(parseSlashCommandInvocation(content)).toBeNull();
  });

  it('allows multiline schedule commands without a second slash-command line', () => {
    const content = '/schedule add 明天 9 点\n生成昨天的 PR 总结';
    expect(parseSlashCommandInvocation(content)).toEqual({
      cmd: '/schedule',
      content,
    });
  });

  it('preserves multiline fork tasks as one daemon command', () => {
    const content = '/fork 调研这个问题\n补齐失败清理';
    expect(parseSlashCommandInvocation(content)).toEqual({
      cmd: '/fork',
      content,
    });
  });

  it('ignores non-command text', () => {
    expect(parseSlashCommandInvocation('请解释 /adopt 怎么设计')).toBeNull();
  });
});

describe('handleCommand', () => {
  beforeEach(() => {
    vi.mocked(loadBotConfigs).mockReturnValue([{ larkAppId: 'app-1' }, { larkAppId: 'app-2' }] as any);
    vi.clearAllMocks();
    vi.mocked(tagClosedSessionGroup).mockResolvedValue({ status: 'skipped' });
    vi.mocked(proveChatRetention).mockResolvedValue('retained');
    vi.mocked(dismissSessionGroup).mockResolvedValue({
      status: 'confirm', state: 'a'.repeat(64), disbandState: 'a'.repeat(64), keepChatState: 'b'.repeat(64), sessions: [],
    });
    vi.mocked(closeSession).mockImplementation(async (sessionId: string) => {
      // Model the authoritative close lifecycle's dashboard contract. The
      // command must delegate this side effect instead of publishing a second
      // patch itself.
      publishClosedSessionPatch(sessionId);
      // Model the authoritative registry removal too: in production
      // setActiveSessionsRegistry wires worker-pool's map to deps.activeSessions,
      // so closeSession deletes the closed session from it. /close no longer
      // deletes the key itself — it delegates to this lifecycle.
      if (lastMadeActiveSessions) {
        for (const [k, candidate] of lastMadeActiveSessions) {
          if (candidate.session.sessionId === sessionId) lastMadeActiveSessions.delete(k);
        }
      }
      return { ok: true, outcome: 'closed', alreadyClosed: false, known: true };
    });
    vi.mocked(teardownAuthoritativePersistentBackingBeforeClose).mockImplementation(() => undefined);
    vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    vi.mocked(listCodexAppThreads).mockResolvedValue([]);
    vi.mocked(resolveUserToken).mockResolvedValue(null);
    vi.mocked(resolveDocFile).mockResolvedValue({ fileToken: 'doc_token_12345678901234567890', fileType: 'docx' });
    vi.mocked(getDocSubscription).mockReturnValue(null);
    vi.mocked(putDocSubscription).mockReturnValue({});
    // NOTE: vi.clearAllMocks() only clears call history — it does NOT undo
    // mockReturnValue/mockImplementation overrides set inside individual
    // tests (verified on vitest 4; resetAllMocks is what restores factory
    // impls). Every mock that tests override must therefore be restored to
    // its default here, or the last override leaks into subsequent tests.
    vi.mocked(readGlobalConfig).mockReturnValue({});
    vi.mocked(pendingBytedcliChallenge).mockReturnValue(null);
    vi.mocked(completeBytedcliLogin).mockReset().mockResolvedValue({ state: 'authorized' });
    vi.mocked(describeBytedcliAuth).mockReset().mockResolvedValue({ state: 'needs-login' });
    vi.mocked(startBytedcliLogin).mockReset().mockResolvedValue({
      state: 'challenge', challenge: { authUrl: 'https://cloud.example.com/auth?state=x', completeToken: 'tok-1' },
    });
    vi.mocked(repoPickerScanOptions).mockReturnValue({ includeWorktrees: true });
    vi.mocked(findOncallChat).mockReturnValue(undefined);
    vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue(null);
    vi.mocked(scheduler.extractDeliveryMode).mockImplementation((prompt: string) => ({ deliver: 'origin' as const, prompt }));
    vi.mocked(scheduler.extractScheduleModifiers).mockImplementation((prompt: string) => ({
      deliver: 'origin' as const,
      silent: false,
      prompt,
    }));
    // Shared fs mocks: other describes set existsSync=false / throwing statSync
    // without always restoring, and the schedule workingDir validation depends
    // on them — pin the factory defaults so tests pass in any order (shuffle).
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(statSync).mockReturnValue({ isDirectory: () => true } as any);
    vi.mocked(deleteMessage).mockResolvedValue(true);
    vi.mocked(sendMessage).mockResolvedValue('card-msg-id');
    // Auth-link delivery: a test that queues a DM / private-card failure with
    // mockRejectedValueOnce and never reaches it would hand that failure to a
    // later test; mockReset drops the queue, then the default comes back.
    vi.mocked(sendUserMessage).mockReset().mockResolvedValue('private-msg-id');
    vi.mocked(sendEphemeralCard).mockReset().mockResolvedValue('eph_picker_msg_id');
    vi.mocked(replyMessage).mockResolvedValue('picker-card-msg-id');
    vi.mocked(getChatModeStrict).mockResolvedValue('topic');
    vi.mocked(getMessageThreadId).mockResolvedValue('omt_child');
    vi.mocked(forkSession).mockResolvedValue({ ok: true, childSessionId: 'child-sess-1' });
    vi.mocked(isForkCapableSession).mockReturnValue(true);
    vi.mocked(sessionStore.getSession).mockReturnValue(undefined);
    vi.mocked(sessionStore.getOwnedSession).mockReturnValue(undefined);
    vi.mocked(sessionStore.listSessions).mockReturnValue([]);
    vi.mocked(resumeSession).mockReset();
    vi.mocked(forkWorker).mockReset();
    vi.mocked(forkAdoptWorker).mockReset().mockReturnValue('accepted');
  });

  describe('/fork source protection', () => {
    const writes: string[] = [];
    beforeEach(() => {
      writes.length = 0;
      vi.mocked(getBot).mockImplementation((id: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, topicUnavailablePolicy: 'stop' } } as any;
      });
      vi.mocked(getMessageDetail).mockReset().mockImplementation(async (_app, id) => ({
        items: [{ message_id: id, deleted: false, ...(id === 'msg_001' ? { root_id: ROOT_ID } : {}) }],
      }) as any);
      // Execute the actual captured guard; a parameter-only assertion would
      // miss callbacks that read mutable state or skip source queries.
      vi.mocked(replyMessage).mockImplementation(async (...args) => {
        await args[7]?.beforeWrite?.(); writes.push('reply'); return 'om_new_panel';
      });
      vi.mocked(sendMessage).mockImplementation(async (...args) => {
        await args[6]?.beforeWrite?.(); writes.push('send'); return 'om_child_seed';
      });
    });
    const parent = (scope: 'chat' | 'thread' = 'thread') => makeDaemonSession({ scope,
      session: makeSession({ scope, forkPanelCardId: 'om_old_panel' }) });

    it.each(['deleted', 'unknown', 'error'] as const)('keeps the old panel when the source is %s', async mode => {
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => {
        if (mode === 'error') throw new Error('read timeout');
        return { items: [{ message_id: id, ...(mode === 'unknown' ? {} : { deleted: true }) }] } as any;
      });
      const ds = parent();
      await handleCommand('/forklist', ROOT_ID, makeLarkMessage('/forklist'), makeDeps(ds), LARK_APP_ID);
      expect(writes).toEqual([]); expect(sendMessage).not.toHaveBeenCalled();
      expect(replyMessage).toHaveBeenCalledTimes(1); expect(deleteMessage).not.toHaveBeenCalled();
      expect(ds.session.forkPanelCardId).toBe('om_old_panel');
    });
    it('does not switch to another reply or flat send after a provider error', async () => {
      vi.mocked(replyMessage).mockImplementation(async (...args) => {
        await args[7]?.beforeWrite?.(); throw new Error('provider timeout');
      });
      const ds = parent();
      await handleCommand('/forklist', ROOT_ID, makeLarkMessage('/forklist'), makeDeps(ds), LARK_APP_ID);
      expect(replyMessage).toHaveBeenCalledTimes(1); expect(sendMessage).not.toHaveBeenCalled();
      expect(deleteMessage).not.toHaveBeenCalled();
    });
    it('only recalls the stale panel after confirmation of its replacement', async () => {
      vi.mocked(deleteMessage).mockImplementation(async () => { writes.push('delete'); return true; });
      const ds = parent();
      await handleCommand('/forklist', ROOT_ID, makeLarkMessage('/forklist'), makeDeps(ds), LARK_APP_ID);
      expect(writes).toEqual(['reply', 'delete']); expect(ds.session.forkPanelCardId).toBe('om_new_panel');
      expect(getMessageDetail).toHaveBeenCalledWith(LARK_APP_ID, ROOT_ID, expect.objectContaining({ timeoutMs: 10000 }));
    });
    it('does not treat a chat anchor as a message root', async () => {
      const ds = parent('chat'); ds.session.rootMessageId = CHAT_ID;
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: false }] }) as any);
      await handleCommand('/forklist', ROOT_ID, makeLarkMessage('/forklist'), makeDeps(ds), LARK_APP_ID);
      expect(writes).toEqual(['reply']);
      expect(vi.mocked(getMessageDetail).mock.calls.map(([, id]) => id)).toEqual(['msg_001']);
    });
    // A flat DM session's root is the DM chatId (oc_) or, for one opened by a
    // DM message, that first message (om_): replying to the root would bury
    // the panel in a topic under the conversation's first message.
    it.each([CHAT_ID, 'om_dm_first_message'])('flat DM parent with root %s posts the fork panel flat instead of opening a topic', async rootMessageId => {
      // p2p chat mode: replying reply_in_thread to the /forklist command would
      // spawn a brand-new DM topic just to hold the panel. It must flat-send instead.
      const ds = makeDaemonSession({
        chatType: 'p2p',
        scope: 'chat',
        session: makeSession({ chatType: 'p2p', scope: 'chat', rootMessageId, forkPanelCardId: 'om_old_panel' }),
      });
      const deps = makeDeps();
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      await handleCommand('/forklist', CHAT_ID, makeLarkMessage('/forklist'), deps, LARK_APP_ID);
      expect(writes).toEqual(['send']);
      expect(replyMessage).not.toHaveBeenCalled();
    });
    const flatDmParent = () => makeDaemonSession({
      chatType: 'p2p',
      scope: 'chat',
      session: makeSession({ chatType: 'p2p', scope: 'chat', rootMessageId: 'om_dm_first_message', forkPanelCardId: 'om_old_panel' }),
    });
    it('flat DM /forklist sent inside a native DM topic answers in that topic', async () => {
      const ds = flatDmParent();
      const deps = makeDeps();
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      deps.invocationReplyTarget = { mode: 'thread', rootMessageId: 'om_dm_topic_root' };
      await handleCommand('/forklist', CHAT_ID, makeLarkMessage('/forklist'), deps, LARK_APP_ID);
      expect(writes).toEqual(['reply']);
      expect(vi.mocked(replyMessage).mock.calls.map(([, target]) => target)).toEqual(['om_dm_topic_root']);
      expect(sendMessage).not.toHaveBeenCalled();
    });
    it('flat DM /forklist keeps the old panel when its command message is gone', async () => {
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: id === 'msg_001' }] }) as any);
      const ds = flatDmParent();
      const deps = makeDeps();
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      await handleCommand('/forklist', CHAT_ID, makeLarkMessage('/forklist'), deps, LARK_APP_ID);
      expect(writes).toEqual([]);
      expect(deleteMessage).not.toHaveBeenCalled();
      expect(ds.session.forkPanelCardId).toBe('om_old_panel');
    });
    it.each(['', CHAT_ID])('refuses a thread with invalid source root %s', async root => {
      const ds = parent(); ds.session.rootMessageId = root;
      await handleCommand('/forklist', ROOT_ID, makeLarkMessage('/forklist'), makeDeps(ds), LARK_APP_ID);
      expect(writes).toEqual([]); expect(deleteMessage).not.toHaveBeenCalled();
    });
    it('retains legacy panel fallback and does not query source state', async () => {
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      vi.mocked(replyMessage).mockRejectedValue(new Error('expired reply window'));
      const ds = parent();
      await handleCommand('/forklist', ROOT_ID, makeLarkMessage('/forklist'), makeDeps(ds), LARK_APP_ID);
      expect(replyMessage).toHaveBeenCalledTimes(2); expect(writes).toEqual(['send']);
      expect(getMessageDetail).not.toHaveBeenCalled();
    });
    it.each([ROOT_ID, CHAT_ID])('preserves legacy chat fallback for anchor %s', async rootId => {
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      vi.mocked(replyMessage).mockRejectedValueOnce(new Error('preferred reply failed'));
      const ds = parent('chat'); ds.session.rootMessageId = rootId;
      await handleCommand('/forklist', ROOT_ID, makeLarkMessage('/forklist'), makeDeps(ds), LARK_APP_ID);
      expect(vi.mocked(replyMessage).mock.calls.map(([, id]) => id))
        .toEqual(rootId === ROOT_ID ? ['msg_001', ROOT_ID] : ['msg_001']);
      expect(writes).toEqual([rootId === ROOT_ID ? 'reply' : 'send']);
      expect(getMessageDetail).not.toHaveBeenCalled();
    });
    it.each(['codex', 'claude-code'] as const)('freezes the %s command source before attachment preparation', async cliId => {
      const ds = parent(); ds.session.cliId = cliId;
      const message = makeLarkMessage('/fork image', { msgType: 'post', threadId: 'omt_parent',
        rawPostContent: JSON.stringify({ content: [[{ tag: 'img', image_key: 'img_original' }]] }) });
      const { downloadResources } = await import('../src/core/session-manager.js');
      vi.mocked(downloadResources).mockImplementationOnce(async () => {
        message.messageId = 'om_later_command'; ds.session.rootMessageId = 'om_later_root';
        return { attachments: [], needLogin: false };
      });
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: id === ROOT_ID,
        ...(id === 'msg_001' ? { root_id: ROOT_ID } : {}) }] }) as any);
      const result = await startForkSubtopicSession('image', ds, message, LARK_APP_ID);
      expect(result).toEqual({ ok: false, error: 'topic_creation_failed', orphanTopic: false });
      expect(writes).toEqual([]); expect(forkSession).not.toHaveBeenCalled(); expect(deleteMessage).not.toHaveBeenCalled();
      expect(vi.mocked(getMessageDetail).mock.calls.map(([, id]) => id)).toEqual(['msg_001', ROOT_ID]);
    });
    it('rechecks the frozen source when the transport retries the seed', async () => {
      let unavailable = false;
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: unavailable }] }) as any);
      vi.mocked(sendMessage).mockImplementation(async (...args) => {
        await args[6]?.beforeWrite?.(); writes.push('attempt'); unavailable = true;
        await args[6]?.beforeWrite?.(); writes.push('retry'); return 'om_should_not_send';
      });
      const result = await startForkSubtopicSession('task', parent(), makeLarkMessage('/fork task', { threadId: 'omt_parent' }), LARK_APP_ID);
      expect(result.ok).toBe(false); expect(writes).toEqual(['attempt']); expect(forkSession).not.toHaveBeenCalled();
    });
    it.each(['thread lookup', 'bot lookup'] as const)('rechecks the source after %s before starting fork', async lookup => {
      let unavailable = false;
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: unavailable }] }) as any);
      if (lookup === 'thread lookup') {
        vi.mocked(getMessageThreadId).mockImplementationOnce(async () => { unavailable = true; return 'omt_child'; });
      } else {
        vi.mocked(getAvailableBots).mockImplementationOnce(async () => { unavailable = true; return []; });
      }
      const ds = parent();
      const result = await startForkSubtopicSession('task', ds, makeLarkMessage('/fork task', { threadId: 'omt_parent' }), LARK_APP_ID);
      expect(result).toEqual({ ok: false, error: 'fork_subtopic_failed', orphanTopic: false });
      expect(writes).toEqual(['send']);
      expect(forkSession).not.toHaveBeenCalled();
      expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, 'om_child_seed');
      expect(ds.session.forkPanelCardId).toBe('om_old_panel');
    });
    it('guards the regular-group in-thread topic reply with the frozen source', async () => {
      vi.mocked(getChatModeStrict).mockResolvedValue('group');
      let unavailable = false;
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: unavailable }] }) as any);
      vi.mocked(sendMessage).mockImplementation(async (...args) => {
        await args[6]?.beforeWrite?.(); writes.push('send'); unavailable = true; return 'om_child_seed';
      });
      const result = await startForkSubtopicSession('task', parent(), makeLarkMessage('/fork task', { threadId: 'omt_parent' }), LARK_APP_ID);
      // The source vanished after the seed: the topic-opening reply must not be
      // written, and the failure is a topic-creation failure (no topic yet).
      expect(result).toEqual({ ok: false, error: 'topic_creation_failed', orphanTopic: false });
      expect(writes).toEqual(['send']);
      expect(replyMessage).toHaveBeenCalledTimes(1);
      expect(forkSession).not.toHaveBeenCalled();
      expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, 'om_child_seed');
    });
    it('keeps the original command as the source of the post-fork panel refresh', async () => {
      let forked = false;
      vi.mocked(forkSession).mockImplementationOnce(async () => { forked = true; return { ok: true, childSessionId: 'child-sess-1' }; });
      vi.mocked(sessionStore.getSession).mockReturnValue(makeSession({ sessionId: 'child-sess-1' }));
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: forked && id === 'msg_001' }] }) as any);
      const result = await startForkSubtopicSession('task', parent(), makeLarkMessage('/fork task', { threadId: 'omt_parent' }), LARK_APP_ID);
      expect(result.ok).toBe(true); expect(writes).toEqual(['send']); expect(deleteMessage).not.toHaveBeenCalled();
    });
    it('gives the entry launch snapshot path authority when building the fork opening input', async () => {
      // R2 P3: an entry snapshot with an explicit null path means the selected
      // CLI uses its standard binary; the parent row's stale path and the bot
      // default path must not leak into the fork opening input construction.
      const ds = parent();
      ds.session.cliPathOverride = '/fixture/parent-default';
      ds.session.cliLaunchSnapshot = {
        version: 1, state: 'pending', entryId: 'codex', cliId: 'codex',
        cliRuntime: null, cliPathOverride: null, wrapperCli: null, cliLaunchMode: null,
        model: null, reasoningEffort: null, modelBackendVariant: null, launchShell: null,
        startupCommands: [], entryAgent: { kind: 'cli', selectionKey: 'codex' },
      } as any;
      let forked = false;
      vi.mocked(forkSession).mockImplementationOnce(async (_parentId, _chatId, _anchor, _chatType, _scope, opts: any) => {
        forked = true;
        await opts.buildInitialPrompt('child-sess-1');
        return { ok: true, childSessionId: 'child-sess-1' };
      });
      vi.mocked(sessionStore.getSession).mockReturnValue(makeSession({ sessionId: 'child-sess-1' }));
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: forked && id === 'msg_001' }] }) as any);
      const result = await startForkSubtopicSession('task', ds, makeLarkMessage('/fork task', { threadId: 'omt_parent' }), LARK_APP_ID);
      expect(result.ok).toBe(true);
      const { buildNewTopicCliInput } = await import('../src/core/session-manager.js');
      expect(vi.mocked(buildNewTopicCliInput).mock.calls.at(-1)?.[3]).toBeUndefined();
    });
  });

  it.each([
    { outcome: 'restored' as const, reply: undefined },
    { outcome: 'fresh' as const, reply: 'card.action.resume_success_fresh' as const },
    { outcome: 'failed' as const, reply: 'card.action.resume_start_failed' as const },
  ])('/resume with quiet notices preserves $outcome behavior', async ({ outcome, reply }) => {
    vi.mocked(getBot).mockImplementation((id: string) => {
      const bot = defaultGetBot(id);
      return { ...bot, config: { ...bot.config, suppressResumeSuccessNotice: true } } as any;
    });
    const closed = makeSession({
      status: 'closed',
      cliId: 'copilot',
      cliSessionId: outcome === 'fresh' ? undefined : 'cli-session-id',
    });
    vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
    vi.mocked(resumeSession).mockResolvedValueOnce(outcome === 'failed'
      ? { ok: false, error: 'resume_start_failed' }
      : { ok: true, ds: makeDaemonSession({ session: { ...closed, status: 'active' } }) });
    const deps = makeDeps();

    await handleCommand('/resume', ROOT_ID, makeLarkMessage(`/resume ${closed.sessionId}`), deps, LARK_APP_ID);

    expect(resumeSession).toHaveBeenCalledWith(closed.sessionId, deps.activeSessions);
    if (reply) {
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID, t(reply, { cliName: 'copilot' }, 'zh'), undefined, LARK_APP_ID, 'msg_001',
      );
    } else {
      expect(deps.sessionReply).not.toHaveBeenCalled();
    }
  });

  it('/resume without an id selects the closed session from the invocation privilege lane', async () => {
    const laneClosed = makeSession({
      sessionId: 'closed-owner-lane', status: 'closed', closedAt: '2026-01-01T00:00:00.000Z',
      cliSessionId: 'native-owner-lane',
      personalSubstituteSessionLane: 'unrestricted',
    });
    const legacyClosed = makeSession({
      sessionId: 'closed-legacy-visible', status: 'closed', closedAt: '2026-02-01T00:00:00.000Z',
      cliSessionId: 'native-legacy-visible',
    });
    vi.mocked(sessionStore.listSessions).mockReturnValue([legacyClosed, laneClosed]);
    vi.mocked(resumeSession).mockResolvedValueOnce({
      ok: true,
      ds: makeDaemonSession({ session: { ...laneClosed, status: 'active' } }),
    });
    const deps = makeDeps();
    deps.invocationSessionRouting = {
      visibleAnchor: ROOT_ID,
      runtimeAnchor: personalSubstituteSessionRoutingAnchor(ROOT_ID, 'unrestricted'),
    };

    await handleCommand('/resume', ROOT_ID, makeLarkMessage('/resume'), deps, LARK_APP_ID);

    expect(resumeSession).toHaveBeenCalledWith('closed-owner-lane', deps.activeSessions);
    expect(resumeSession).not.toHaveBeenCalledWith('closed-legacy-visible', deps.activeSessions);
  });

  it('/resume maps the legacy TMates refusal to the shared migration diagnostic', async () => {
    const closed = makeSession({ status: 'closed', cliId: 'remote-runner' });
    vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
    vi.mocked(resumeSession).mockResolvedValueOnce({ ok: false, error: 'legacy_tmates_retirement' });
    const deps = makeDeps();

    await handleCommand('/resume', ROOT_ID, makeLarkMessage(`/resume ${closed.sessionId}`), deps, LARK_APP_ID);

    expect(resumeSession).toHaveBeenCalledWith(closed.sessionId, deps.activeSessions);
    expect(deps.sessionReply).toHaveBeenCalledWith(
      ROOT_ID, `⚠️ ${legacyTMatesResidualClause()}`, undefined, LARK_APP_ID, 'msg_001',
    );
  });

  it('uses the resume-specific scratch notice with the local-resume workaround for another anchor', async () => {
    const closed = makeSession({
      status: 'closed',
      scope: 'thread',
      rootMessageId: 'om_other_anchor',
      cliId: 'antigravity',
    });
    vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
    vi.mocked(forkClosedSession).mockResolvedValueOnce({ ok: false, error: 'fork_scratch_unsupported' } as any);
    const deps = makeDeps();

    await handleCommand('/resume', ROOT_ID, makeLarkMessage(`/resume ${closed.sessionId}`), deps, LARK_APP_ID);

    expect(forkClosedSession).toHaveBeenCalledOnce();
    const texts = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1] ?? ''));
    expect(texts).toContain(t('cmd.resume.fork_scratch_unsupported', { id: closed.sessionId }, 'zh'));
    expect(texts.some(text => text.includes('botmux resume'))).toBe(true);
  });

  describe('/fork sub-topic', () => {
    it('answers the scratch-specific gate refusal instead of the generic CLI-unsupported copy', async () => {
      vi.mocked(forkCapabilityError).mockReturnValue('fork_scratch_unsupported' as any);
      onTestFinished(() => vi.mocked(forkCapabilityError).mockReturnValue(undefined));
      const ds = makeLegacyLarkSession({ scope: 'chat', lastScreenStatus: 'idle', session: makeSession({
        cliId: 'antigravity', scope: 'chat', rootMessageId: CHAT_ID, ownerOpenId: 'ou_sender', cliSessionId: 'agy-parent',
      }) });
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      const msg = makeLarkMessage('/fork 继承上下文', { messageId: 'om_fork_scratch', chatId: CHAT_ID, rootId: '' });
      await handleCommand('/fork', CHAT_ID, msg, deps, LARK_APP_ID);
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1] ?? ''));
      // Exactly the dedicated scratch notice; the generic unsupported-backend
      // copy (which names Antigravity as supported) must not be rendered.
      expect(replies).toEqual([t('cmd.fork.scratch_unsupported')]);
      expect(forkSession).not.toHaveBeenCalled();
      expect(replyMessage).not.toHaveBeenCalled();
    });

    it.each(['available', 'withdrawn', 'source changed', 'source replaced'] as const)(
      'queues a dedicated-group /fork until idle with original command %s', async condition => {
        vi.mocked(isSessionGroup).mockReturnValue(true);
        onTestFinished(() => { vi.mocked(isSessionGroup).mockReturnValue(false); });
        vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({
          items: [{ message_id: id, deleted: condition === 'withdrawn' }],
        }));
        const ds = makeLegacyLarkSession({ scope: 'chat', lastScreenStatus: 'working', session: makeSession({
          cliId: 'antigravity', scope: 'chat', rootMessageId: CHAT_ID, ownerOpenId: 'ou_sender', cliSessionId: 'agy-parent',
        }) });
        const deps = makeDeps(ds);
        const key = sessionKey(CHAT_ID, LARK_APP_ID);
        deps.activeSessions.set(key, ds);
        const msg = makeLarkMessage('/fork 继承上下文', { messageId: 'om_waiting_fork', chatId: CHAT_ID, rootId: '' });
        await handleCommand('/fork', CHAT_ID, msg, deps, LARK_APP_ID);
        await handleCommand('/fork', CHAT_ID, msg, deps, LARK_APP_ID);
        await drainQueuedForks(ds);
        const target = { mode: 'thread', rootMessageId: msg.messageId };
        expect(deps.sessionReply).toHaveBeenCalledExactlyOnceWith(CHAT_ID, expect.any(String),
          'interactive', LARK_APP_ID, msg.messageId, { replyTarget: target, uuid: expect.stringMatching(/^[a-f0-9]{40}$/) });
        expect(replyMessage).not.toHaveBeenCalled();
        expect(forkSession).not.toHaveBeenCalled();
        expect(isPendingForkTopic(ds, msg.messageId)).toBe(true);

        if (condition === 'source changed') ds.session.cliSessionId = 'agy-new';
        if (condition === 'source replaced') deps.activeSessions.set(key, makeDaemonSession());
        ds.lastScreenStatus = 'idle';
        await Promise.all([drainQueuedForks(ds), drainQueuedForks(ds)]);
        await drainQueuedForks(ds);
        expect(isPendingForkTopic(ds, msg.messageId)).toBe(false);
        if (condition === 'available') {
          expect(replyMessage).toHaveBeenCalledTimes(1);
          expect(vi.mocked(replyMessage).mock.calls[0]?.slice(0, 5)).toEqual([
            LARK_APP_ID, msg.messageId, expect.any(String), 'post', true,
          ]);
          expect(forkSession).toHaveBeenCalledExactlyOnceWith('sess-001', CHAT_ID, msg.messageId, 'group', 'thread',
            expect.objectContaining({ turnId: msg.messageId, forkTaskText: '继承上下文' }));
        } else {
          expect(forkSession).not.toHaveBeenCalled();
          expect(replyMessage).not.toHaveBeenCalled();
          if (condition === 'source changed') {
            expect(deps.sessionReply).toHaveBeenLastCalledWith(CHAT_ID, expect.any(String),
              'text', LARK_APP_ID, msg.messageId, { replyTarget: target });
          }
        }
      },
    );

    it('maps a shared source read failure to the localized fork-source notice', async () => {
      const { ds, deps } = await queueDedicatedForkForTest('om_fork_src_unavailable');
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'fork_source_unavailable' } as any);
      ds.lastScreenStatus = 'idle';
      await drainQueuedForks(ds);
      const texts = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1] ?? ''));
      expect(texts).toContain(t('cmd.fork.fork_source_unavailable', undefined, 'zh'));
      // The raw internal error code must never be rendered to the user.
      expect(texts.some(text => text.includes('fork_source_unavailable'))).toBe(false);
    });

    it('shows retry guidance and does not requeue a server-only inProgress fork', async () => {
      const { ds, deps, msg } = await queueDedicatedForkForTest('om_fork_server_busy');
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'fork_source_turn_in_progress' } as any);
      ds.lastScreenStatus = 'idle';
      await drainQueuedForks(ds);
      const texts = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1] ?? ''));
      expect(texts).toContain(t('cmd.fork.server_turn_in_progress', undefined, 'zh'));
      expect(texts.some(text => text.includes('fork_source_turn_in_progress'))).toBe(false);
      // The distinct server-busy code must not re-enter the local-idle queue.
      expect(isPendingForkTopic(ds, msg.messageId)).toBe(false);
    });

    it('maps a scratch refusal returned after the gate to the scratch notice', async () => {
      const { ds, deps } = await queueDedicatedForkForTest('om_fork_scratch_late');
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'fork_scratch_unsupported' } as any);
      ds.lastScreenStatus = 'idle';
      await drainQueuedForks(ds);
      const texts = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1] ?? ''));
      expect(texts).toContain(t('cmd.fork.scratch_unsupported', undefined, 'zh'));
      // The raw internal code must never be rendered as the generic failure.
      expect(texts.some(text => text.includes('fork_scratch_unsupported'))).toBe(false);
    });

    async function queueDedicatedForkForTest(messageId = 'om_queued_fixture') {
      vi.mocked(isSessionGroup).mockReturnValue(true);
      onTestFinished(() => { vi.mocked(isSessionGroup).mockReturnValue(false); });
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({
        items: [{ message_id: id, deleted: false }],
      }));
      const ds = makeLegacyLarkSession({ scope: 'chat', lastScreenStatus: 'working', session: makeSession({
        cliId: 'antigravity', scope: 'chat', rootMessageId: CHAT_ID, ownerOpenId: 'ou_sender', cliSessionId: 'agy-parent',
      }) });
      const deps = makeDeps(ds);
      const key = sessionKey(CHAT_ID, LARK_APP_ID);
      deps.activeSessions.set(key, ds);
      const msg = makeLarkMessage('/fork 继承上下文', { messageId, chatId: CHAT_ID, rootId: '' });
      await handleCommand('/fork', CHAT_ID, msg, deps, LARK_APP_ID);
      expect(isPendingForkTopic(ds, messageId)).toBe(true);
      expect(forkSession).not.toHaveBeenCalled();
      return { ds, deps, msg, key };
    }

    it('re-checks live route authorization before executing a queued fork', async () => {
      const { ds, deps, msg } = await queueDedicatedForkForTest('om_fork_revoked');
      deps.canRunQueuedFork = vi.fn(() => false);
      ds.lastScreenStatus = 'idle';
      await drainQueuedForks(ds);
      expect(deps.canRunQueuedFork).toHaveBeenCalledExactlyOnceWith(ds, msg);
      expect(forkSession).not.toHaveBeenCalled();
      expect(isPendingForkTopic(ds, msg.messageId)).toBe(false);
      expect(deps.sessionReply).toHaveBeenLastCalledWith(CHAT_ID, expect.any(String),
        'text', LARK_APP_ID, msg.messageId, { replyTarget: { mode: 'thread', rootMessageId: msg.messageId } });
    });

    it('settles the old queue on close before replacement readiness without draining the old object', async () => {
      const { ds, deps, msg, key } = await queueDedicatedForkForTest('om_fork_close_replaced');
      ds.session.status = 'closed';
      deps.activeSessions.delete(key);
      await cancelQueuedForks(ds, 'source_changed');
      const replacement = makeDaemonSession({ scope: 'chat', lastScreenStatus: 'idle' });
      deps.activeSessions.set(key, replacement);
      await drainQueuedForks(replacement);
      expect(isPendingForkTopic(ds, msg.messageId)).toBe(false);
      expect(isPendingForkTopic(replacement, msg.messageId)).toBe(false);
      expect(forkSession).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenLastCalledWith(CHAT_ID, expect.any(String),
        'text', LARK_APP_ID, msg.messageId, { replyTarget: { mode: 'thread', rootMessageId: msg.messageId } });
    });

    it('does not resume a provider-waiting drain after cancellation and same-object replacement', async () => {
      const { ds, deps, msg, key } = await queueDedicatedForkForTest('om_fork_cancel_provider_wait');
      ds.lastScreenStatus = 'idle';
      let releaseProvider!: () => void;
      const providerWait = new Promise<void>(resolve => { releaseProvider = resolve; });
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => {
        await providerWait;
        return { items: [{ message_id: id, deleted: false }] };
      });
      const draining = drainQueuedForks(ds);
      await vi.waitFor(() => expect(getMessageDetail).toHaveBeenCalledOnce());
      await cancelQueuedForks(ds, 'source_changed');
      // Keep both the DaemonSession object and native id: only the Session
      // generation changes, which must still invalidate the old awaiter.
      ds.session = makeSession({ sessionId: 'sess-provider-replacement', cliId: 'antigravity', scope: 'chat',
        rootMessageId: CHAT_ID, cliSessionId: 'agy-parent' });
      deps.activeSessions.set(key, ds);
      releaseProvider();
      await draining;
      expect(deps.canRunQueuedFork).not.toHaveBeenCalled();
      expect(forkSession).not.toHaveBeenCalled();
      expect(isPendingForkTopic(ds, msg.messageId)).toBe(false);
    });

    it('does not requeue an in-flight fork after close replaces its source session', async () => {
      const { ds, deps, msg, key } = await queueDedicatedForkForTest('om_fork_inflight_replaced');
      ds.lastScreenStatus = 'idle';
      vi.mocked(forkSession).mockImplementationOnce(async () => {
        await cancelQueuedForks(ds, 'source_changed');
        ds.session = makeSession({ sessionId: 'sess-replacement', cliId: 'antigravity', scope: 'chat', rootMessageId: CHAT_ID });
        deps.activeSessions.set(key, ds);
        return { ok: false, error: 'worker_busy' };
      });
      await drainQueuedForks(ds);
      expect(forkSession).toHaveBeenCalledOnce();
      expect(isPendingForkTopic(ds, msg.messageId)).toBe(false);
    });

    it('continues with the next queued fork when one cancellation notice fails', async () => {
      const { ds, deps, key } = await queueDedicatedForkForTest('om_fork_notice_a');
      const second = makeLarkMessage('/fork 第二个任务', { messageId: 'om_fork_notice_b', chatId: CHAT_ID, rootId: '' });
      await handleCommand('/fork', CHAT_ID, second, deps, LARK_APP_ID);
      expect(deps.activeSessions.get(key)).toBe(ds);
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => {
        if (id === 'om_fork_notice_a') throw new Error('provider lookup failed');
        return { items: [{ message_id: id, deleted: false }] };
      });
      vi.mocked(deps.sessionReply).mockRejectedValueOnce(new Error('provider write failed'));
      ds.lastScreenStatus = 'idle';
      await expect(drainQueuedForks(ds)).resolves.toBeUndefined();
      expect(isPendingForkTopic(ds, 'om_fork_notice_a')).toBe(false);
      expect(isPendingForkTopic(ds, 'om_fork_notice_b')).toBe(false);
      expect(forkSession).toHaveBeenCalledTimes(1);
      expect(forkSession).toHaveBeenCalledWith('sess-001', CHAT_ID, 'om_fork_notice_b', 'group', 'thread',
        expect.objectContaining({ turnId: 'om_fork_notice_b' }));
    });

    it('rejects a quoted session-group fork before creating an unprotected topic anchor', async () => {
      vi.mocked(isSessionGroup).mockReturnValue(true);
      onTestFinished(() => { vi.mocked(isSessionGroup).mockReturnValue(false); });
      const ds = makeLegacyLarkSession({ scope: 'chat', lastScreenStatus: 'idle', session: makeSession({
        cliId: 'antigravity', scope: 'chat', rootMessageId: CHAT_ID, ownerOpenId: 'ou_sender', cliSessionId: 'agy-parent',
      }) });
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      const quoted = makeLarkMessage('/fork 引用任务', {
        messageId: 'om_fork_quoted', rootId: 'om_some_other_message', chatId: CHAT_ID,
      });
      await handleCommand('/fork', CHAT_ID, quoted, deps, LARK_APP_ID);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(replyMessage).not.toHaveBeenCalled();
      expect(getAvailableBots).not.toHaveBeenCalled();
      expect(forkSession).not.toHaveBeenCalled();
      expect(isPendingForkTopic(ds, quoted.messageId)).toBe(false);
      expect(deps.sessionReply).toHaveBeenCalledOnce();
    });

    it('uses the idle notification that arrives while the failed fork seed is being recalled', async () => {
      vi.mocked(isSessionGroup).mockReturnValue(true);
      onTestFinished(() => { vi.mocked(isSessionGroup).mockReturnValue(false); });
      vi.mocked(getMessageDetail).mockImplementation(async (_app, id) => ({ items: [{ message_id: id, deleted: false }] }));
      const ds = makeLegacyLarkSession({ scope: 'chat', lastScreenStatus: 'working', session: makeSession({
        cliId: 'antigravity', scope: 'chat', rootMessageId: CHAT_ID, ownerOpenId: 'ou_sender', cliSessionId: 'agy-parent',
      }) });
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      const msg = makeLarkMessage('/fork 继续任务', { messageId: 'om_fork_retry', chatId: CHAT_ID, rootId: '' });
      await handleCommand('/fork', CHAT_ID, msg, deps, LARK_APP_ID);
      vi.mocked(replyMessage).mockResolvedValueOnce('om_seed_first').mockResolvedValueOnce('om_seed_retry');
      vi.mocked(forkSession).mockImplementationOnce(async () => {
        ds.lastScreenStatus = 'working';
        return { ok: false, error: 'worker_busy' };
      });
      vi.mocked(deleteMessage).mockImplementationOnce(async () => {
        ds.lastScreenStatus = 'idle';
        await drainQueuedForks(ds);
        return true;
      });
      ds.lastScreenStatus = 'idle';
      await drainQueuedForks(ds);
      expect(forkSession).toHaveBeenCalledTimes(2);
      expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, 'om_seed_first');
      expect(vi.mocked(replyMessage).mock.calls[0]?.[5]).not.toBe(vi.mocked(replyMessage).mock.calls[1]?.[5]);
      expect(ds.session.forkChildSessionIds).toEqual(['child-sess-1']);
      expect(isPendingForkTopic(ds, msg.messageId)).toBe(false);
    });

    it.each([true, false])('uses an Antigravity session-group command as the topic root (thread created: %s)', async threadCreated => {
      vi.mocked(isSessionGroup).mockReturnValue(true);
      onTestFinished(() => { vi.mocked(isSessionGroup).mockReturnValue(false); });
      vi.mocked(replyMessage).mockResolvedValue('om_fork_seed');
      vi.mocked(getMessageThreadId).mockResolvedValue(threadCreated ? 'omt_fork_child' : null);
      const ds = makeDaemonSession({ scope: 'chat', lastScreenStatus: 'idle', session: makeSession({
        cliId: 'antigravity', scope: 'chat', rootMessageId: CHAT_ID, ownerOpenId: 'ou_sender', cliSessionId: 'agy-parent',
      }) });
      const deps = makeDeps(ds);
      const task = '检查继承的上下文';
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      vi.mocked(replyMessage).mockImplementationOnce(async () => {
        expect(isPendingForkTopic(ds, 'om_fork_command')).toBe(true);
        return 'om_fork_seed';
      });
      await handleCommand('/fork', CHAT_ID, makeLarkMessage(`/fork ${task}`, {
        messageId: 'om_fork_command', rootId: 'om_fork_command', chatId: CHAT_ID,
      }), deps, LARK_APP_ID);

      expect(isPendingForkTopic(ds, 'om_fork_command')).toBe(false);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(vi.mocked(replyMessage).mock.calls[0]?.slice(0, 5)).toEqual([
        LARK_APP_ID, 'om_fork_command', expect.stringContaining(task), 'post', true,
      ]);
      expect(vi.mocked(replyMessage).mock.calls[0]?.[5]).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
      if (threadCreated) {
        expect(forkSession).toHaveBeenCalledWith('sess-001', CHAT_ID, 'om_fork_command', 'group', 'thread',
          expect.objectContaining({ turnId: 'om_fork_command', larkThreadId: 'omt_fork_child', forkTaskText: task }));
        expect(ds.session.forkChildSessionIds).toEqual(['child-sess-1']);
        expect(deps.sessionReply).not.toHaveBeenCalled();
      } else {
        expect(forkSession).not.toHaveBeenCalled();
        expect(deleteMessage).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, 'om_fork_seed');
      }
    });

    it.each([
      ['codex', 'topic'],
      ['claude-code', 'topic'],
      ['codex', 'group'],
      ['claude-code', 'group'],
    ] as const)('passes post images into the %s first turn and renders them in the root (%s chat)', async (cliId, chatMode) => {
      vi.mocked(getChatModeStrict).mockResolvedValue(chatMode);
      vi.mocked(replyMessage).mockResolvedValue('om_topic_reply');
      vi.mocked(getMessageThreadId).mockResolvedValue('omt_child');
      const { downloadResources } = await import('../src/core/session-manager.js');
      const attachments = [{ type: 'image' as const, path: '/tmp/fork-image.jpg', name: 'img_source.jpg' }];
      vi.mocked(downloadResources).mockResolvedValueOnce({ attachments, needLogin: false });
      const ds = makeDaemonSession({ scope: 'thread', session: makeSession({ cliId, scope: 'thread' }) });
      const task = '检查图片 https://example.com/docs [图片 1]';
      const result = await startForkSubtopicSession(task, ds, makeLarkMessage(`/fork ${task}`, {
        msgType: 'post',
        threadId: 'omt_parent',
        rawPostContent: JSON.stringify({ content: [
          [{ tag: 'text', text: '/fork 检查图片 ' }, { tag: 'a', text: '设计文档', href: 'https://example.com/docs' }],
          [{ tag: 'img', image_key: 'img_source' }],
        ] }),
      }), LARK_APP_ID);
      expect(result.ok).toBe(true);
      // The rich seed (title + images + back link) is always the top-level anchor;
      // a regular group only adds a plain-text in-thread reply to open the topic.
      expect(sendMessage).toHaveBeenCalledTimes(1);
      const seed = JSON.parse(vi.mocked(sendMessage).mock.calls[0][2]).zh_cn;
      expect(seed.title).toBe('[分身] 检查图片 设计文档');
      expect(seed.content[1]).toEqual([{ tag: 'img', image_key: 'img_uploaded' }]);
      expect(seed.content.at(-1).at(-1).href).toContain('omt_parent');
      if (chatMode === 'group') {
        expect(vi.mocked(replyMessage).mock.calls[0]).toEqual(
          [LARK_APP_ID, 'card-msg-id', expect.stringContaining('继承上下文'), 'text', true],
        );
      } else {
        expect(vi.mocked(replyMessage).mock.calls.filter(([, target]) => target === 'card-msg-id')).toEqual([]);
      }
      expect(downloadResources).toHaveBeenLastCalledWith(LARK_APP_ID, 'msg_001',
        [{ type: 'image', key: 'img_source', name: 'img_source.jpg' }], 'ou_sender', undefined, 'host',
        expect.objectContaining({ senderType: 'user', senderIsBot: false }));
      const options = vi.mocked(forkSession).mock.calls[0][5]!;
      options.buildInitialPrompt?.('child-sess-1');
      expect(vi.mocked(buildNewTopicCliInput).mock.calls.at(-1)?.[4]).toEqual(attachments);
      expect(options.forkTaskText).toBe(task);
    });

    it('creates a child topic and forwards the multiline task as the first fork turn', async () => {
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({
          ownerOpenId: 'ou_sender',
          cliSessionId: 'cli-parent-1',
          scope: 'thread',
        }),
      });
      const deps = makeDeps(ds);
      const task = '调研这个问题\n补齐失败清理';

      await handleCommand(
        '/fork',
        ROOT_ID,
        makeLarkMessage(`/fork ${task}`, { threadId: 'omt_parent' }),
        deps,
        LARK_APP_ID,
      );

      expect(getChatModeStrict).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
      expect(sendMessage).toHaveBeenCalledWith(
        LARK_APP_ID,
        CHAT_ID,
        expect.stringContaining('调研这个问题'),
        'post',
      );
      expect(forkSession).toHaveBeenCalledWith(
        'sess-001',
        CHAT_ID,
        'card-msg-id',
        'group',
        'thread',
        expect.objectContaining({
          forkTaskText: task,
          larkThreadId: 'omt_child',
          turnId: 'msg_001',
        }),
      );
      const options = vi.mocked(forkSession).mock.calls[0][5]!;
      expect(options).toMatchObject({
        senderOpenId: 'ou_sender',
        senderIsBot: false,
      });
      expect(options.buildInitialPrompt?.('child-sess-1')).toEqual({
        content: expect.stringContaining(task),
      });
      const initialPromptCall = vi.mocked(buildNewTopicCliInput).mock.calls.at(-1)!;
      expect(initialPromptCall[10]).toEqual({ openId: 'ou_sender', type: 'user' });
      const actualSessionManager = await vi.importActual<typeof import('../src/core/session-manager.js')>(
        '../src/core/session-manager.js',
      );
      expect(actualSessionManager.renderSenderTag(initialPromptCall[10])).toContain('open_id="ou_sender"');
      expect(ds.session.forkChildSessionIds).toEqual(['child-sess-1']);
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('omt_child'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('topic group keeps the single top-level seed and never posts an extra in-thread message', async () => {
      // 话题群里顶层消息本身就是话题：不能为「显式开话题」再往分身话题里多发一条。
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }), deps, LARK_APP_ID);

      expect(forkSession).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      // No message of any kind is replied onto the new anchor (the only
      // replyMessage traffic left is the parent's fork panel in the parent topic).
      expect(vi.mocked(replyMessage).mock.calls.filter(([, target]) => target === 'card-msg-id')).toEqual([]);
      expect(vi.mocked(replyMessage).mock.calls.some(([, , content]) => String(content).includes('继承上下文'))).toBe(false);
      // The thread id comes straight from the top-level anchor, as before.
      expect(vi.mocked(getMessageThreadId).mock.calls.map(([, id]) => id)).toEqual(['card-msg-id']);
      expect(vi.mocked(forkSession).mock.calls[0][5]).toMatchObject({ larkThreadId: 'omt_child' });
    });

    it('keeps a regular-group top-level chat session out of the topic fork path', async () => {
      vi.mocked(getChatModeStrict).mockResolvedValue('group');
      const ds = makeDaemonSession({
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({
          ownerOpenId: 'ou_sender',
          cliSessionId: 'cli-parent-1',
          scope: 'chat',
          rootMessageId: CHAT_ID,
        }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork 继续排查'), deps, LARK_APP_ID);

      expect(sendMessage).not.toHaveBeenCalled();
      expect(forkSession).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('已有独立会话的话题'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    describe('regular group native topic', () => {
      const regularParent = (ownerOpenId = 'ou_sender') => makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId, cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });

      beforeEach(() => {
        vi.mocked(getChatModeStrict).mockResolvedValue('group');
        vi.mocked(replyMessage).mockResolvedValue('om_topic_reply');
        // Only the in-thread reply carries the new topic id; a regular-group
        // top-level message stays top-level and has none.
        vi.mocked(getMessageThreadId).mockImplementation(async (_appId, messageId) =>
          messageId === 'om_topic_reply' ? 'omt_child' : null);
      });

      it('opens a native topic under the top-level seed via reply_in_thread before forking into it', async () => {
        const ds = regularParent();
        const deps = makeDeps(ds);
        const task = '调研这个问题\n补齐失败清理';

        await handleCommand('/fork', ROOT_ID, makeLarkMessage(`/fork ${task}`, { threadId: 'omt_parent' }), deps, LARK_APP_ID);

        // The regular group is no longer refused by chat mode.
        expect(getChatModeStrict).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
        expect(sendMessage).toHaveBeenCalledTimes(1);
        expect(sendMessage).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, expect.stringContaining('调研这个问题'), 'post');
        expect(replyMessage).toHaveBeenNthCalledWith(
          1, LARK_APP_ID, 'card-msg-id', expect.stringContaining('继承上下文'), 'text', true,
        );
        // Thread id resolved from the in-thread reply, never from the top-level anchor.
        expect(vi.mocked(getMessageThreadId).mock.calls.map(([, id]) => id)).toEqual(['om_topic_reply']);
        expect(vi.mocked(replyMessage).mock.invocationCallOrder[0])
          .toBeLessThan(vi.mocked(forkSession).mock.invocationCallOrder[0]);
        expect(forkSession).toHaveBeenCalledWith(
          'sess-001', CHAT_ID, 'card-msg-id', 'group', 'thread',
          expect.objectContaining({ forkTaskText: task, larkThreadId: 'omt_child', turnId: 'msg_001' }),
        );
        expect(ds.session.forkChildSessionIds).toEqual(['child-sess-1']);
        expect(deleteMessage).not.toHaveBeenCalled();
        expect(deps.sessionReply).toHaveBeenCalledWith(
          ROOT_ID, expect.stringContaining('omt_child'), undefined, LARK_APP_ID, 'msg_001',
        );
      });

      it.each([
        ['no thread id at all', null],
        ['a non-topic id', 'om_not_a_thread'],
      ] as const)('fails closed and recalls the seed and topic reply when the reply returns %s', async (_label, threadId) => {
        vi.mocked(getMessageThreadId).mockResolvedValue(threadId);

        const result = await startForkSubtopicSession(
          '继续排查', regularParent(), makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }), LARK_APP_ID,
        );

        expect(result).toEqual({ ok: false, error: 'topic_creation_failed', orphanTopic: false });
        expect(vi.mocked(deleteMessage).mock.calls).toEqual([
          [LARK_APP_ID, 'om_topic_reply'],
          [LARK_APP_ID, 'card-msg-id'],
        ]);
        expect(forkSession).not.toHaveBeenCalled();
      });

      it('surfaces the fail-closed topic creation to the user instead of a degraded group link', async () => {
        vi.mocked(getMessageThreadId).mockResolvedValue(null);
        const ds = regularParent();
        const deps = makeDeps(ds);

        await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }), deps, LARK_APP_ID);

        const replies = vi.mocked(deps.sessionReply).mock.calls.map(([, text]) => String(text));
        expect(replies).toEqual([expect.stringContaining('topic_creation_failed')]);
        expect(forkSession).not.toHaveBeenCalled();
        expect(ds.session.forkChildSessionIds).toBeUndefined();
      });

      it('reports an orphan topic when the fail-closed recall itself fails', async () => {
        vi.mocked(getMessageThreadId).mockResolvedValue(null);
        vi.mocked(deleteMessage).mockImplementation(async (_appId, id) => id !== 'card-msg-id');

        const result = await startForkSubtopicSession(
          '继续排查', regularParent(), makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }), LARK_APP_ID,
        );

        expect(result).toEqual({ ok: false, error: 'topic_creation_failed', orphanTopic: true });
        expect(vi.mocked(deleteMessage).mock.calls.map(([, id]) => id)).toEqual(['om_topic_reply', 'card-msg-id']);
      });

      it('classifies a throw while opening the topic as topic creation failure and recalls the seed', async () => {
        vi.mocked(replyMessage).mockRejectedValueOnce(new Error('reply_in_thread unavailable'));

        const result = await startForkSubtopicSession(
          '继续排查', regularParent(), makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }), LARK_APP_ID,
        );

        expect(result).toEqual({ ok: false, error: 'topic_creation_failed', orphanTopic: false });
        expect(vi.mocked(deleteMessage).mock.calls).toEqual([[LARK_APP_ID, 'card-msg-id']]);
        expect(forkSession).not.toHaveBeenCalled();
      });

      it('recalls both the topic reply and the seed when forkSession fails after the topic was opened', async () => {
        vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'worker_busy' });

        const result = await startForkSubtopicSession(
          '继续排查', regularParent(), makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }), LARK_APP_ID,
        );

        expect(result).toEqual({ ok: false, error: 'worker_busy', orphanTopic: false });
        expect(vi.mocked(deleteMessage).mock.calls.map(([, id]) => id)).toEqual(['om_topic_reply', 'card-msg-id']);
      });

      it('treats an unconfirmed chat mode as a regular group and still requires a real topic', async () => {
        vi.mocked(getChatModeStrict).mockResolvedValue('unknown');

        const result = await startForkSubtopicSession(
          '继续排查', regularParent(), makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }), LARK_APP_ID,
        );

        expect(result).toMatchObject({ ok: true, link: expect.stringContaining('omt_child') });
        expect(replyMessage).toHaveBeenNthCalledWith(
          1, LARK_APP_ID, 'card-msg-id', expect.stringContaining('继承上下文'), 'text', true,
        );
      });

      it('admin forking another user\'s regular-group topic session still hands the child to the admin', async () => {
        const ds = regularParent('ou_other_user');
        const deps = makeDeps(ds);

        await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork 接手排查', { threadId: 'omt_parent' }), deps, LARK_APP_ID);

        expect(vi.mocked(forkSession).mock.calls[0][5]).toMatchObject({
          childOwnerOpenId: 'ou_sender',
          larkThreadId: 'omt_child',
        });
      });
    });
    it('reports an orphan topic when fork creation and message recall both fail', async () => {
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'worker_busy' });
      vi.mocked(deleteMessage).mockResolvedValueOnce(false);
      const ds = makeDaemonSession({
        scope: 'thread',
        session: makeSession({ cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });

      const result = await startForkSubtopicSession(
        '继续排查',
        ds,
        makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }),
        LARK_APP_ID,
      );

      expect(result).toEqual({ ok: false, error: 'worker_busy', orphanTopic: true });
      expect(deleteMessage).toHaveBeenCalledWith(LARK_APP_ID, 'card-msg-id');
    });

    it('turns a topic creation exception into a user-visible failure', async () => {
      vi.mocked(sendMessage).mockRejectedValueOnce(new Error('lark unavailable'));
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });
      const deps = makeDeps(ds);

      await handleCommand(
        '/fork',
        ROOT_ID,
        makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }),
        deps,
        LARK_APP_ID,
      );

      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('topic_creation_failed'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
      expect(deleteMessage).not.toHaveBeenCalled();
    });

    it('recalls the created topic when forkSession throws unexpectedly', async () => {
      vi.mocked(forkSession).mockRejectedValueOnce(new Error('spawn exploded'));
      const ds = makeDaemonSession({
        scope: 'thread',
        session: makeSession({ cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });

      const result = await startForkSubtopicSession(
        '继续排查',
        ds,
        makeLarkMessage('/fork 继续排查', { threadId: 'omt_parent' }),
        LARK_APP_ID,
      );

      expect(result).toEqual({ ok: false, error: 'fork_subtopic_failed', orphanTopic: false });
      expect(deleteMessage).toHaveBeenCalledWith(LARK_APP_ID, 'card-msg-id');
    });

    it.each([CHAT_ID, 'om_dm_first_message'])('flat DM (p2p chat mode) with root %s: /fork <task> forks in place without the chat_mode API', async rootMessageId => {
      const ds = makeDaemonSession({
        chatType: 'p2p',
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({
          chatType: 'p2p',
          scope: 'chat',
          rootMessageId,
          ownerOpenId: 'ou_sender',
          cliSessionId: 'cli-parent-1',
        }),
      });
      // Flat DM sessions are keyed by chatId, not by a topic root.
      const deps = makeDeps();
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      // The fork panel lists the child it reads back from the store.
      vi.mocked(sessionStore.getSession).mockImplementation(id => id === 'child-sess-1'
        ? makeSession({ sessionId: 'child-sess-1', chatType: 'p2p', scope: 'thread', larkThreadId: 'omt_child' }) : undefined);
      const task = '私聊里原地分身';

      await handleCommand(
        '/fork',
        CHAT_ID,
        // Genuine DM top-level command: no root_id / thread_id.
        makeLarkMessage(`/fork ${task}`, { rootId: '' }),
        deps,
        LARK_APP_ID,
      );

      // DM has no chat_mode concept — the topic-group gate API must never fire.
      expect(getChatModeStrict).not.toHaveBeenCalled();
      // (b): the user's command message IS the topic root; the seed is posted
      // via reply_in_thread into it. No new top-level post is sent (the flat
      // /forklist panel later goes out as an interactive flat send).
      expect(vi.mocked(sendMessage).mock.calls.filter(([, , , msgType]) => msgType === 'post'))
        .toHaveLength(0);
      const seedReplies = vi.mocked(replyMessage).mock.calls.filter(([, , , msgType]) => msgType === 'post');
      expect(seedReplies.map(([, target, , msgType]) => [target, msgType])).toEqual([
        ['msg_001', 'post'],
      ]);
      expect(seedReplies[0][2]).toEqual(expect.stringContaining(task));
      expect(seedReplies[0][4]).toBe(true);
      // The fork panel goes out flat in the DM, never as a reply into a topic.
      expect(vi.mocked(replyMessage).mock.calls.filter(([, , , msgType]) => msgType === 'interactive')).toEqual([]);
      expect(vi.mocked(sendMessage).mock.calls.filter(([, , , msgType]) => msgType === 'interactive')
        .map(([, chatId]) => chatId)).toEqual([CHAT_ID]);
      expect(forkSession).toHaveBeenCalledWith(
        'sess-001',
        CHAT_ID,
        'msg_001',
        'p2p',
        'thread',
        expect.any(Object),
      );
      // Marker is recorded on the command message id AFTER the seed reply
      // returned (a marker without a materialized topic opens an ownerless
      // window). Assert ordering, not just the args.
      expect(recordP2pForceTopicRoot).toHaveBeenCalledWith(LARK_APP_ID, 'msg_001', CHAT_ID);
      const seedCallOrder = vi.mocked(replyMessage).mock.invocationCallOrder.at(-1)!;
      const recordCallOrder = vi.mocked(recordP2pForceTopicRoot).mock.invocationCallOrder.at(-1)!;
      expect(seedCallOrder).toBeLessThan(recordCallOrder);
      // The flat parent's chatId anchor is not a message id and must not be
      // handed to getMessageDetail; only the anchor itself is resolved.
      expect(vi.mocked(getMessageThreadId).mock.calls.map(([, id]) => id))
        .toEqual(rootMessageId === CHAT_ID ? ['msg_001'] : [rootMessageId, 'msg_001']);
      expect(deps.sessionReply).toHaveBeenCalledWith(
        CHAT_ID,
        expect.stringContaining('omt_child'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('flat DM fork failure deletes only the seed reply and drops the marker (never the user message)', async () => {
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'worker_busy' });
      const ds = makeDaemonSession({
        chatType: 'p2p',
        scope: 'chat',
        session: makeSession({
          chatType: 'p2p',
          scope: 'chat',
          rootMessageId: CHAT_ID,
          cliSessionId: 'cli-parent-1',
        }),
      });

      const result = await startForkSubtopicSession(
        '失败也要清理',
        ds,
        makeLarkMessage('/fork 失败也要清理', { rootId: '' }),
        LARK_APP_ID,
      );

      expect(result).toMatchObject({ ok: false, error: 'worker_busy' });
      // Seed reply is ours and gets deleted; the user's command message must
      // never be touched by recall.
      expect(deleteMessage).toHaveBeenCalledWith(LARK_APP_ID, 'picker-card-msg-id');
      expect(deleteMessage).not.toHaveBeenCalledWith(LARK_APP_ID, 'msg_001');
      expect(removeP2pForceTopicRoot).toHaveBeenCalledWith(LARK_APP_ID, 'msg_001', CHAT_ID);
    });

    it('DM /fork issued inside an existing /t topic opens a NEW top-level anchor (topics cannot nest)', async () => {
      const ds = makeDaemonSession({
        chatType: 'p2p',
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({
          chatType: 'p2p',
          scope: 'thread',
          rootMessageId: 'om_topic_root',
          ownerOpenId: 'ou_sender',
          cliSessionId: 'cli-parent-1',
        }),
      });

      const result = await startForkSubtopicSession(
        '话题里再分身',
        ds,
        makeLarkMessage('/fork 话题里再分身', {
          rootId: 'om_topic_root',
          threadId: 'omt_existing',
        }),
        LARK_APP_ID,
      );

      expect(result.ok).toBe(true);
      // (a): a fresh top-level post becomes the owned anchor...
      expect(sendMessage).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, expect.any(String), 'post');
      // ...and the seed opens the new topic by replying into that anchor,
      // NOT into the command message (which would land in the parent topic).
      // The fork panel later replies an interactive card to the command
      // message in the parent topic — that is expected; scope this to posts.
      const seedReplies = vi.mocked(replyMessage).mock.calls.filter(([, , , msgType]) => msgType === 'post');
      expect(seedReplies.map(([, target, , msgType, inThread]) => [target, msgType, inThread])).toEqual([
        ['card-msg-id', 'post', true],
      ]);
      expect(seedReplies[0][2]).toEqual(expect.stringContaining('话题里再分身'));
      // Anchor AND marker must both be the new top-level id: pinning only the
      // fork root lets a marker-on-command-id regression pass green while
      // promotion silently misses.
      expect(vi.mocked(forkSession).mock.calls.at(-1)?.slice(0, 5)).toEqual([
        'sess-001', CHAT_ID, 'card-msg-id', 'p2p', 'thread',
      ]);
      expect(recordP2pForceTopicRoot).toHaveBeenCalledWith(LARK_APP_ID, 'card-msg-id', CHAT_ID);
      expect(recordP2pForceTopicRoot).not.toHaveBeenCalledWith(LARK_APP_ID, 'msg_001', expect.anything());
    });

    it('DM top-level /fork carrying a quote bubble also uses a new top-level anchor (quote-as-root is unverified)', async () => {
      const ds = makeDaemonSession({
        chatType: 'p2p',
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({
          chatType: 'p2p',
          scope: 'chat',
          rootMessageId: CHAT_ID,
          ownerOpenId: 'ou_sender',
          cliSessionId: 'cli-parent-1',
        }),
      });

      // root_id present WITHOUT thread_id = a quote bubble, treated as
      // top-level by routing but deliberately NOT trusted as a topic root.
      const result = await startForkSubtopicSession(
        '引用着消息分身',
        ds,
        makeLarkMessage('/fork 引用着消息分身', { rootId: 'om_quoted_msg' }),
        LARK_APP_ID,
      );

      expect(result.ok).toBe(true);
      // Paired pin: the fork root and the marker are the new owned top-level id.
      expect(vi.mocked(forkSession).mock.calls.at(-1)?.slice(0, 5)).toEqual([
        'sess-001', CHAT_ID, 'card-msg-id', 'p2p', 'thread',
      ]);
      expect(recordP2pForceTopicRoot).toHaveBeenCalledWith(LARK_APP_ID, 'card-msg-id', CHAT_ID);
      expect(recordP2pForceTopicRoot).not.toHaveBeenCalledWith(LARK_APP_ID, 'msg_001', expect.anything());
      expect(replyMessage).toHaveBeenCalledWith(
        LARK_APP_ID, 'card-msg-id', expect.any(String), 'post', true,
      );
    });

    it('DM fallback-(a) fork failure deletes the owned anchor and seed and drops the marker', async () => {
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'worker_busy' });
      const ds = makeDaemonSession({
        chatType: 'p2p',
        scope: 'thread',
        session: makeSession({
          chatType: 'p2p',
          scope: 'thread',
          rootMessageId: 'om_topic_root',
          cliSessionId: 'cli-parent-1',
        }),
      });

      const result = await startForkSubtopicSession(
        '失败也要撤干净',
        ds,
        makeLarkMessage('/fork 失败也要撤干净', {
          rootId: 'om_topic_root',
          threadId: 'omt_existing',
        }),
        LARK_APP_ID,
      );

      expect(result).toMatchObject({ ok: false, error: 'worker_busy' });
      // Both bot-owned messages are recalled; the user's command is untouched.
      expect(deleteMessage).toHaveBeenCalledWith(LARK_APP_ID, 'picker-card-msg-id');
      expect(deleteMessage).toHaveBeenCalledWith(LARK_APP_ID, 'card-msg-id');
      expect(deleteMessage).not.toHaveBeenCalledWith(LARK_APP_ID, 'msg_001');
      expect(removeP2pForceTopicRoot).toHaveBeenCalledWith(LARK_APP_ID, 'card-msg-id', CHAT_ID);
    });

    it('group fork keeps using the group chat type and does not touch the DM marker store', async () => {
      const ds = makeDaemonSession({
        scope: 'thread',
        session: makeSession({ cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });

      const result = await startForkSubtopicSession(
        '群话题分身',
        ds,
        makeLarkMessage('/fork 群话题分身', { threadId: 'omt_parent' }),
        LARK_APP_ID,
      );

      expect(result.ok).toBe(true);
      expect(vi.mocked(forkSession).mock.calls.at(-1)?.slice(0, 5)).toEqual([
        'sess-001', CHAT_ID, 'card-msg-id', 'group', 'thread',
      ]);
      // Group path posts the seed top-level; never opens a topic via reply seed.
      expect(vi.mocked(replyMessage).mock.calls.filter(([, , , msgType]) => msgType === 'post'))
        .toHaveLength(0);
      expect(recordP2pForceTopicRoot).not.toHaveBeenCalled();
      expect(removeP2pForceTopicRoot).not.toHaveBeenCalled();
    });
  });

  // 会话发起人闸放宽：bot 管理员（canOperate）能 fork 本 bot 的任意会话。
  // 理由是权限单调性——管理员本来就能 /close /restart 掉这个会话，"能销毁却不能
  // 拷贝一份"没有安全意义；fork 又是非破坏性的（源会话不动）。非管理员不受影响。
  describe('/fork 发起人闸 — 管理员例外', () => {
    afterEach(() => {
      vi.mocked(canOperate).mockReturnValue(true);
      vi.mocked(isKnownPeerBot).mockReturnValue(false);
    });

    it('非发起人且非管理员（canOperate=false）→ 拒，不建话题', async () => {
      vi.mocked(canOperate).mockReturnValue(false);
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_other_user', cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork 接手排查', { threadId: 'omt_parent' }), deps, LARK_APP_ID);

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('发起人');
      expect(sendMessage).not.toHaveBeenCalled();
      expect(forkSession).not.toHaveBeenCalled();
    });

    it('非发起人但是管理员（canOperate=true）→ 放行，子会话归 fork 发起的管理员', async () => {
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_other_user', cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork 接手排查', { threadId: 'omt_parent' }), deps, LARK_APP_ID);

      expect(forkSession).toHaveBeenCalled();
      // 关键：子会话 owner 改记成 ou_sender（发 fork 的管理员），不继承 ou_other_user。
      // 否则 --create 建的新群里只有管理员自己，owner-only 回复会指向一个不在群里的人。
      expect(vi.mocked(forkSession).mock.calls[0][5]).toMatchObject({ childOwnerOpenId: 'ou_sender' });
    });

    it('发起人自己 fork → childOwnerOpenId 不下发（继承源 owner，保持现状）', async () => {
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork 接手排查', { threadId: 'omt_parent' }), deps, LARK_APP_ID);

      expect(forkSession).toHaveBeenCalled();
      expect(vi.mocked(forkSession).mock.calls[0][5]?.childOwnerOpenId).toBeUndefined();
    });

    it('bot 发送方即使 canOperate=true（开放模式）也不被盖成 owner（bot 绝不当 ownerOpenId）', async () => {
      // 回归：canOperate 的开放模式腿对 peer bot 也放行；闸只判 canOperate 时，bot 会被
      // 盖成子会话 owner，违反「ownerOpenId 必须是真人」的不变量（owner-only 回复每次
      // 都 @ 醒它 ⟹ 自触发/重入循环）。闸仍放行（开放模式管理员例外），只是不改 owner。
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_human_owner', cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });
      const deps = makeDeps(ds);

      await handleCommand(
        '/fork', ROOT_ID,
        makeLarkMessage('/fork 接手排查', { threadId: 'omt_parent', senderId: 'ou_peer_bot', senderType: 'app' }),
        deps, LARK_APP_ID,
      );

      expect(forkSession).toHaveBeenCalled();
      // bot 过闸但不能被盖成 owner：childOwnerOpenId 缺省 ⟹ 子会话退回继承源真人 owner。
      expect(vi.mocked(forkSession).mock.calls[0][5]?.childOwnerOpenId).toBeUndefined();
    });

    it('事件没盖 app/bot 但 open_id 在 peer cross-ref 里的 bot 也不被盖成 owner（兜底腿）', async () => {
      // daemon isForeignBotSender 是 senderType OR isKnownPeerBot 两条腿；这类消息仍被当
      // bot 路由进 /fork。只判 senderType 会漏掉它，再把 bot 盖成 owner。
      vi.mocked(isKnownPeerBot).mockReturnValue(true);
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_human_owner', cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });
      const deps = makeDeps(ds);

      await handleCommand(
        '/fork', ROOT_ID,
        // senderType 留默认 'user'（模拟飞书没盖 app/bot 的边角），仅靠 cross-ref 认出 bot。
        makeLarkMessage('/fork 接手排查', { threadId: 'omt_parent', senderId: 'ou_peer_bot' }),
        deps, LARK_APP_ID,
      );

      expect(forkSession).toHaveBeenCalled();
      // 行为判据（不是「函数被调用」）：缺 senderType 戳记时仍靠 cross-ref 认出 bot，
      // childOwnerOpenId 必须缺省 ⟹ 子会话退回继承源真人 owner，而不是盖成 ou_peer_bot。
      expect(vi.mocked(forkSession).mock.calls[0][5]?.childOwnerOpenId).toBeUndefined();
    });

    it('真人（非 cross-ref bot、senderType=user）管理员 fork 别人会话仍正常改记 owner', async () => {
      // 反例守卫：加固不能把真人管理员也误判成 bot。isKnownPeerBot 默认 false。
      const ds = makeDaemonSession({
        scope: 'thread',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_other_user', cliSessionId: 'cli-parent-1', scope: 'thread' }),
      });
      const deps = makeDeps(ds);

      await handleCommand(
        '/fork', ROOT_ID,
        makeLarkMessage('/fork 接手排查', { threadId: 'omt_parent' }),
        deps, LARK_APP_ID,
      );

      expect(vi.mocked(forkSession).mock.calls[0][5]).toMatchObject({ childOwnerOpenId: 'ou_sender' });
    });
  });

  describe('/fork --create lineage durability', () => {
    it('persists parent lineage even when the created-notice reply fails (expired root → 400)', async () => {
      // Regression for the ordering blocker: the "created" notice is a reply to
      // the parent session's root message — the same message whose expiry this
      // PR's other fix addresses. If that notice throws, control must NOT skip
      // the lineage write, or /forklist stays empty in the exact "root expired"
      // scenario the PR targets. We assert lineage is durable BEFORE the notice.
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: true, childSessionId: 'child-create-1' });
      const ds = makeDaemonSession({
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat', cliId: 'codex' }),
      });
      const deps = makeDeps(ds);
      // First sessionReply (the created notice) rejects like a 400 on the
      // expired root; later calls (if any) resolve.
      let replyCall = 0;
      (deps.sessionReply as any).mockImplementation(async () => {
        replyCall += 1;
        if (replyCall === 1) throw new Error('Request failed with status code 400');
        return 'reply-msg-id';
      });

      await handleCommand(
        '/fork',
        ROOT_ID,
        makeLarkMessage('/fork --create 直播开发备份'),
        deps,
        LARK_APP_ID,
      );

      // forkSession ran for the new group and carried the group name as task text.
      expect(forkSession).toHaveBeenCalledWith(
        'sess-001',
        expect.any(String),
        expect.any(String),
        'group',
        'chat',
        expect.objectContaining({ forkTaskText: '直播开发备份' }),
      );
      // The load-bearing assertion: lineage persisted despite the notice throwing.
      expect(ds.session.forkChildSessionIds).toEqual(['child-create-1']);
      expect(sessionStore.updateSession).toHaveBeenCalledWith(
        expect.objectContaining({ forkChildSessionIds: ['child-create-1'] }),
      );
    });

    it('管理员（非发起人）走 --create：childOwnerOpenId 也必须传给新群那条 fork', async () => {
      // 反变异守卫：--create 路径与子话题路径是两条独立的 forkSession 调用。若 --create
      // 漏传 childOwnerOpenId，新群里只有管理员自己，子会话却继承了不在群里的源 owner。
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: true, childSessionId: 'child-create-admin' });
      const ds = makeDaemonSession({
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_other_user', scope: 'chat', cliId: 'codex' }),
      });
      const deps = makeDeps(ds);

      await handleCommand(
        '/fork',
        ROOT_ID,
        makeLarkMessage('/fork --create 接手群'),
        deps,
        LARK_APP_ID,
      );

      expect(forkSession).toHaveBeenCalledWith(
        'sess-001',
        expect.any(String),
        expect.any(String),
        'group',
        'chat',
        expect.objectContaining({ forkTaskText: '接手群', childOwnerOpenId: 'ou_sender' }),
      );
    });
  });

  describe('/fork --create 新群的回复模式', () => {
    // 分身登记在新群 chatId（chat-scope）上。路由只看 resolveRegularGroupMode：
    // new-topic 下顶层消息走 thread/messageId，其余三种走 chat/chatId。
    // 这里用真实 store + 临时 bots.json，读回的是生效值和落盘结果。
    const NEW_CHAT = 'oc_new_group';
    let dir: string | undefined;
    let configPath: string;
    let previousDataDir: string;

    function useBotDefault(mode: ChatReplyMode): void {
      dir = mkdtempSync(join(tmpdir(), 'botmux-fork-create-reply-mode-'));
      config.session.dataDir = dir;
      configPath = join(dir, 'bots.json');
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: LARK_APP_ID,
        larkAppSecret: 'secret-1',
        cliId: 'claude-code',
        regularGroupReplyMode: mode,
      }]));
      const base = defaultGetBot(LARK_APP_ID);
      vi.mocked(getBot).mockReturnValue({ ...base, config: { ...base.config, regularGroupReplyMode: mode } } as any);
    }

    function storedOverrides(): Record<string, ChatReplyMode> | undefined {
      return JSON.parse(readFileSync(configPath, 'utf-8'))[0].chatReplyModes;
    }

    function proveGroupRetained(groups: typeof import('../src/services/groups-store.js')): () => void {
      const gone = vi.spyOn(groups, 'probeChatGone').mockResolvedValue(undefined);
      const retainedProbe = vi.spyOn(groups, 'probeChatRetained').mockResolvedValue(true);
      return () => { gone.mockRestore(); retainedProbe.mockRestore(); };
    }

    async function forkCreate(): Promise<DaemonSession> {
      const ds = makeDaemonSession({
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }),
      });
      await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 分身群'), makeDeps(ds), LARK_APP_ID);
      return ds;
    }

    beforeEach(async () => {
      previousDataDir = config.session.dataDir;
      // 外层 beforeEach 把 existsSync 钉成恒 true；临时配置目录里的旁路文件必须按真实存在判断，
      // 否则配置写入会去 lstat 一个不存在的文件。删除 fence 也在这个真实临时目录里创建。
      const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      vi.mocked(existsSync).mockImplementation((p: any) =>
        dir && typeof p === 'string' && p.startsWith(dir + '/') ? realFs.existsSync(p) : true);
      vi.mocked(mkdirSync).mockImplementation(((p: any, options: any) =>
        dir && typeof p === 'string' && p.startsWith(dir + '/')
          ? realFs.mkdirSync(p, options)
          : undefined) as any);
    });

    afterEach(() => {
      config.session.dataDir = previousDataDir;
      vi.mocked(mkdirSync).mockImplementation(() => undefined);
      delete process.env.BOTS_CONFIG;
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
      vi.mocked(getBot).mockImplementation(defaultGetBot as any);
    });

    it('Bot 默认 new-topic：分身登记前新群已按群覆盖为 chat-topic，Bot 默认不变', async () => {
      useBotDefault('new-topic');
      let modeAtFork: ChatReplyMode | undefined;
      vi.mocked(forkSession).mockImplementationOnce(async (_sessionId: string, chatId: string) => {
        modeAtFork = resolveRegularGroupMode(LARK_APP_ID, chatId);
        return { ok: true, childSessionId: 'child-pinned' };
      });

      const ds = await forkCreate();

      expect(forkSession).toHaveBeenCalledWith('sess-001', NEW_CHAT, NEW_CHAT, 'group', 'chat', expect.anything());
      expect(modeAtFork).toBe('chat-topic');
      expect(getChatReplyModeState(LARK_APP_ID, NEW_CHAT)).toEqual({
        override: 'chat-topic', default: 'new-topic', effective: 'chat-topic', inherited: false,
      });
      expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].regularGroupReplyMode).toBe('new-topic');
      expect(ds.session.forkChildSessionIds).toEqual(['child-pinned']);
    });

    it('renders the localized fork-source notice when the shared source read fails in the --create path', async () => {
      useBotDefault('chat');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: false, error: 'new owner' });
      const restoreRetention = proveGroupRetained(groups);
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'fork_source_unavailable' } as any);
      const ds = makeDaemonSession({
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }),
      });
      const deps = makeDeps(ds);
      try {
        await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 分身群'), deps, LARK_APP_ID);
        const texts = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1] ?? ''));
        expect(texts).toContain(t('cmd.fork.fork_source_unavailable', undefined, 'zh'));
        expect(texts.some(text => text.includes('fork_source_unavailable'))).toBe(false);
      } finally { restoreRetention(); disband.mockRestore(); }
    });

    it('renders retry guidance for a server-only inProgress fork in the --create path without queueing', async () => {
      useBotDefault('chat');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: false, error: 'new owner' });
      const restoreRetention = proveGroupRetained(groups);
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'fork_source_turn_in_progress' } as any);
      const ds = makeDaemonSession({
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }),
      });
      const deps = makeDeps(ds);
      try {
        await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 服务器忙'), deps, LARK_APP_ID);
        const texts = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1] ?? ''));
        expect(texts).toContain(t('cmd.fork.server_turn_in_progress', undefined, 'zh'));
        expect(texts.some(text => text.includes('fork_source_turn_in_progress'))).toBe(false);
        expect(isPendingForkTopic(ds, ROOT_ID)).toBe(false);
      } finally { restoreRetention(); disband.mockRestore(); }
    });

    it('maps a scratch refusal in the --create path to the scratch notice and cleans the new group', async () => {
      useBotDefault('chat');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: true });
      const restoreRetention = proveGroupRetained(groups);
      vi.mocked(forkSession).mockResolvedValueOnce({ ok: false, error: 'fork_scratch_unsupported' } as any);
      const ds = makeDaemonSession({
        scope: 'chat',
        lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }),
      });
      const deps = makeDeps(ds);
      try {
        await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 分身群'), deps, LARK_APP_ID);
        const texts = vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1] ?? ''));
        expect(texts).toContain(t('cmd.fork.scratch_unsupported', undefined, 'zh'));
        expect(texts.some(text => text.includes('fork_scratch_unsupported'))).toBe(false);
        // The half-created group is torn down on fork failure.
        expect(disband).toHaveBeenCalledWith(LARK_APP_ID, NEW_CHAT);
      } finally { restoreRetention(); disband.mockRestore(); }
    });

    it.each(['chat', 'chat-topic', 'shared'] as const)('Bot 默认 %s：顶层本来就落在 chatId，不写群级覆盖', async (mode) => {
      useBotDefault(mode);

      await forkCreate();

      expect(forkSession).toHaveBeenCalledWith('sess-001', NEW_CHAT, NEW_CHAT, 'group', 'chat', expect.anything());
      expect(getChatReplyModeState(LARK_APP_ID, NEW_CHAT)).toEqual({
        override: null, default: mode, effective: mode, inherited: true,
      });
      expect(storedOverrides()).toBeUndefined();
    });

    it('Bot 默认 new-topic 但分身失败：确认解散成功才撤掉刚写的群级覆盖', async () => {
      useBotDefault('new-topic');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: true });
      let modeAtFork: ChatReplyMode | undefined;
      vi.mocked(forkSession).mockImplementationOnce(async (_sessionId: string, chatId: string) => {
        modeAtFork = resolveRegularGroupMode(LARK_APP_ID, chatId);
        return { ok: false, error: 'worker_busy' };
      });

      try {
        const ds = await forkCreate();

        expect(disband).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, NEW_CHAT);
        expect(modeAtFork).toBe('chat-topic');
        expect(getChatReplyModeState(LARK_APP_ID, NEW_CHAT)).toEqual({
          override: null, default: 'new-topic', effective: 'new-topic', inherited: true,
        });
        expect(storedOverrides()).toBeUndefined();
        expect(ds.session.forkChildSessionIds).toBeUndefined();
      } finally { disband.mockRestore(); }
    });

    it.each(['empty', 'persisted', 'live', 'unreadable'] as const)(
      'handles a rejected group fork with %s destination inventory', async inventory => {
        useBotDefault('new-topic');
        const groups = await import('../src/services/groups-store.js');
        const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: true });
        const ds = makeDaemonSession({ scope: 'chat', lastScreenStatus: 'idle',
          session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }) });
        const deps = makeDeps(ds);
        if (inventory === 'unreadable') {
          vi.mocked(sessionStore.findActiveSessionsByChatStrict).mockImplementationOnce(() => { throw new Error('unreadable'); });
        }
        vi.mocked(forkSession).mockImplementationOnce(async () => {
          if (inventory === 'persisted') {
            vi.mocked(sessionStore.findActiveSessionsByChatStrict).mockReturnValueOnce([makeSession({ chatId: NEW_CHAT })]);
          }
          if (inventory === 'live') {
            deps.activeSessions.set('other-thread', makeDaemonSession({ chatId: NEW_CHAT }));
          }
          throw new Error('fork interrupted');
        });
        try {
          await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 分身群'), deps, LARK_APP_ID);
          if (inventory === 'empty') {
            expect(disband).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, NEW_CHAT);
            expect(storedOverrides()).toBeUndefined();
            expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('重试');
          } else {
            expect(disband).not.toHaveBeenCalled();
            expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
            expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('/sessions');
          }
          expect(ds.session.forkChildSessionIds).toBeUndefined();
        } finally { disband.mockRestore(); }
      });

    it.each([true, false])('handles partial group creation with a known chat ID: %s', async knownId => {
      useBotDefault('new-topic');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: true });
      vi.mocked(createGroupWithBots).mockImplementationOnce(async opts => {
        if (knownId) await opts.onChatCreated?.(NEW_CHAT);
        throw new Error('create failed');
      });
      try {
        await forkCreate();
        if (knownId) expect(disband).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, NEW_CHAT);
        else expect(disband).not.toHaveBeenCalled();
        expect(forkSession).not.toHaveBeenCalled();
        expect(storedOverrides()).toBeUndefined();
      } finally { disband.mockRestore(); }
    });

    it('waits for a concurrent admission before checking the destination', async () => {
      useBotDefault('new-topic');
      const { withBotTurnAdmission } = await import('../src/core/bot-turn-mutation-gate.js');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: true });
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const admission = withBotTurnAdmission(LARK_APP_ID, async () => {
        await resume.promise;
        vi.mocked(sessionStore.findActiveSessionsByChatStrict).mockReturnValueOnce([makeSession({ chatId: NEW_CHAT })]);
      });
      vi.mocked(forkSession).mockImplementationOnce(async () => {
        started.resolve();
        throw new Error('fork interrupted');
      });
      try {
        const command = forkCreate();
        await started.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(sessionStore.findActiveSessionsByChatStrict).not.toHaveBeenCalled();
        resume.resolve();
        await Promise.all([admission, command]);
        expect(disband).not.toHaveBeenCalled();
        expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
      } finally {
        resume.resolve();
        disband.mockRestore();
      }
    });

    it('times out a stuck admission without deleting the group or its override', async () => {
      useBotDefault('new-topic');
      const { withBotTurnAdmission } = await import('../src/core/bot-turn-mutation-gate.js');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: true });
      const stuck = Promise.withResolvers<void>();
      const admission = withBotTurnAdmission(LARK_APP_ID, () => stuck.promise);
      const ds = makeDaemonSession({ scope: 'chat', lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }) });
      const deps = makeDeps(ds);
      vi.mocked(forkSession).mockRejectedValueOnce(new Error('fork interrupted'));
      vi.useFakeTimers();
      const command = handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 分身群'), deps, LARK_APP_ID);
      try {
        await vi.waitFor(() => expect(forkSession).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersToNextTimerAsync();
        await command;
        expect(disband).not.toHaveBeenCalled();
        expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
        expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('/sessions');
      } finally {
        vi.useRealTimers();
        stuck.resolve();
        await Promise.all([admission, command]);
        disband.mockRestore();
      }
    });

    it('returns unverified when a competing mutation owns the admission gate', async () => {
      useBotDefault('new-topic');
      const { withBotTurnAdmission, withBotTurnMutation } = await import('../src/core/bot-turn-mutation-gate.js');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: true });
      const forkStarted = Promise.withResolvers<void>();
      const releaseFork = Promise.withResolvers<void>();
      const releaseMutation = Promise.withResolvers<void>();
      const mutationEntered = Promise.withResolvers<void>();
      const ds = makeDaemonSession({ scope: 'chat', lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }) });
      const deps = makeDeps(ds);
      vi.mocked(forkSession).mockImplementationOnce(async () => {
        forkStarted.resolve();
        await releaseFork.promise;
        throw new Error('fork interrupted');
      });
      const command = withBotTurnAdmission(LARK_APP_ID, () =>
        handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 分身群'), deps, LARK_APP_ID));
      let competing: Promise<void> | undefined;
      try {
        await forkStarted.promise;
        competing = withBotTurnMutation(LARK_APP_ID, async () => {
          mutationEntered.resolve();
          await releaseMutation.promise;
        });
        releaseFork.resolve();
        await command;
        expect(disband).not.toHaveBeenCalled();
        expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
        expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('/sessions');
        await mutationEntered.promise;
      } finally {
        releaseFork.resolve();
        releaseMutation.resolve();
        await Promise.all([command, competing]);
        disband.mockRestore();
      }
    });

    it('preserves a concurrently changed group override after disband fails', async () => {
      useBotDefault('new-topic');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockImplementationOnce(async () => {
        const { setChatReplyMode } = await import('../src/services/chat-reply-mode-store.js');
        await setChatReplyMode(LARK_APP_ID, NEW_CHAT, 'shared');
        return { ok: false, error: 'new owner' };
      });
      const restoreRetention = proveGroupRetained(groups);
      vi.mocked(forkSession).mockRejectedValueOnce(new Error('fork interrupted'));
      try {
        await forkCreate();
        expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'shared' });
      } finally { restoreRetention(); disband.mockRestore(); }
    });

    it('fences peer creation during disband and leaves a tombstone after success', async () => {
      useBotDefault('new-topic');
      const { withChatSessionCreationFenceSync, ChatDeletionInProgressError } =
        await import('../src/services/chat-deletion-guard.js');
      const groups = await import('../src/services/groups-store.js');
      let peerCreated = false;
      const disband = vi.spyOn(groups, 'disbandChat').mockImplementationOnce(async () => {
        expect(() => withChatSessionCreationFenceSync(config.session.dataDir, NEW_CHAT, false, () => {
          peerCreated = true;
        })).toThrow(ChatDeletionInProgressError);
        return { ok: true };
      });
      vi.mocked(forkSession).mockRejectedValueOnce(new Error('fork interrupted'));
      try {
        await forkCreate();
        expect(disband).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, NEW_CHAT);
        expect(peerCreated).toBe(false);
        expect(() => withChatSessionCreationFenceSync(config.session.dataDir, NEW_CHAT, false, () => {
          peerCreated = true;
        })).toThrow(ChatDeletionInProgressError);
        expect(peerCreated).toBe(false);
      } finally { disband.mockRestore(); }
    });

    it('reopens peer creation only after a definite disband failure', async () => {
      useBotDefault('new-topic');
      const { withChatSessionCreationFenceSync, ChatDeletionInProgressError } =
        await import('../src/services/chat-deletion-guard.js');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockImplementationOnce(async () => {
        expect(() => withChatSessionCreationFenceSync(config.session.dataDir, NEW_CHAT, false, () => undefined))
          .toThrow(ChatDeletionInProgressError);
        return { ok: false, error: 'new owner' };
      });
      const restoreRetention = proveGroupRetained(groups);
      vi.mocked(forkSession).mockRejectedValueOnce(new Error('fork interrupted'));
      try {
        await forkCreate();
        expect(disband).toHaveBeenCalledOnce();
        expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
        expect(() => withChatSessionCreationFenceSync(config.session.dataDir, NEW_CHAT, false, () => undefined))
          .not.toThrow();
      } finally { restoreRetention(); disband.mockRestore(); }
    });

    it('finishes the tombstone when read-back proves deletion after a lost ACK', async () => {
      useBotDefault('new-topic');
      const { withChatSessionCreationFenceSync, ChatDeletionInProgressError } =
        await import('../src/services/chat-deletion-guard.js');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockRejectedValueOnce(new Error('timeout after server commit'));
      const gone = vi.spyOn(groups, 'probeChatGone').mockResolvedValue('disbanded');
      const retainedProbe = vi.spyOn(groups, 'probeChatRetained').mockResolvedValue(undefined);
      vi.mocked(forkSession).mockRejectedValueOnce(new Error('fork interrupted'));
      try {
        await forkCreate();
        expect(disband).toHaveBeenCalledOnce();
        expect(gone).toHaveBeenCalledOnce();
        expect(retainedProbe).not.toHaveBeenCalled();
        expect(storedOverrides()).toBeUndefined();
        expect(() => withChatSessionCreationFenceSync(config.session.dataDir, NEW_CHAT, false, () => undefined))
          .toThrow(ChatDeletionInProgressError);
      } finally { gone.mockRestore(); retainedProbe.mockRestore(); disband.mockRestore(); }
    });

    it('does not treat membership alone as retention proof when read-back is inconclusive', async () => {
      useBotDefault('new-topic');
      const { withChatSessionCreationFenceSync, ChatDeletionInProgressError } =
        await import('../src/services/chat-deletion-guard.js');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockRejectedValueOnce(new Error('network timeout'));
      const gone = vi.spyOn(groups, 'probeChatGone').mockResolvedValue(undefined);
      const retainedProbe = vi.spyOn(groups, 'probeChatRetained').mockResolvedValue(undefined);
      const inChat = vi.spyOn(groups, 'botInChat').mockResolvedValue(true);
      const ds = makeDaemonSession({ scope: 'chat', lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }) });
      const deps = makeDeps(ds);
      vi.mocked(forkSession).mockRejectedValueOnce(new Error('fork interrupted'));
      try {
        await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 分身群'), deps, LARK_APP_ID);
        expect(disband).toHaveBeenCalledOnce();
        expect(retainedProbe).toHaveBeenCalledOnce();
        expect(inChat).not.toHaveBeenCalled();
        expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
        expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('/sessions');
        expect(() => withChatSessionCreationFenceSync(config.session.dataDir, NEW_CHAT, false, () => undefined))
          .toThrow(ChatDeletionInProgressError);
      } finally { gone.mockRestore(); retainedProbe.mockRestore(); inChat.mockRestore(); disband.mockRestore(); }
    });

    it('refuses automatic disband when durable primary is outside the local fence', async () => {
      useBotDefault('new-topic');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockResolvedValue({ ok: true });
      vi.mocked(forkSession).mockImplementationOnce(async () => {
        process.env.BOTMUX_COORDINATION_MODE = 'primary';
        throw new Error('fork interrupted');
      });
      const ds = makeDaemonSession({ scope: 'chat', lastScreenStatus: 'idle',
        session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }) });
      const deps = makeDeps(ds);
      try {
        await handleCommand('/fork', ROOT_ID, makeLarkMessage('/fork --create 分身群'), deps, LARK_APP_ID);
        expect(disband).not.toHaveBeenCalled();
        expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
        expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('/sessions');
      } finally {
        delete process.env.BOTMUX_COORDINATION_MODE;
        disband.mockRestore();
      }
    });

    it('preserves an administrator ABA rewrite when disband fails', async () => {
      useBotDefault('new-topic');
      const groups = await import('../src/services/groups-store.js');
      const disband = vi.spyOn(groups, 'disbandChat').mockImplementationOnce(async () => {
        const { setChatReplyMode } = await import('../src/services/chat-reply-mode-store.js');
        await setChatReplyMode(LARK_APP_ID, NEW_CHAT, 'shared');
        await setChatReplyMode(LARK_APP_ID, NEW_CHAT, 'chat-topic');
        return { ok: false, error: 'new owner' };
      });
      const restoreRetention = proveGroupRetained(groups);
      vi.mocked(forkSession).mockRejectedValueOnce(new Error('fork interrupted'));
      try {
        await forkCreate();
        expect(storedOverrides()).toEqual({ [NEW_CHAT]: 'chat-topic' });
        expect(resolveRegularGroupMode(LARK_APP_ID, NEW_CHAT)).toBe('chat-topic');
      } finally { restoreRetention(); disband.mockRestore(); }
    });

    it('写群级覆盖抛错时仍照常完成分身', async () => {
      useBotDefault('new-topic');
      // 配置路径丢失 ⟹ rmwBotEntry 拒绝。
      delete process.env.BOTS_CONFIG;

      const ds = await forkCreate();

      expect(forkSession).toHaveBeenCalledWith('sess-001', NEW_CHAT, NEW_CHAT, 'group', 'chat', expect.anything());
      expect(ds.session.forkChildSessionIds).toEqual(['child-sess-1']);
    });
  });

  describe('doc comment commands', () => {
    it('/subscribe-lark-doc keeps the original doc-scoped OAuth requirement', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand(
        '/subscribe-lark-doc',
        ROOT_ID,
        makeLarkMessage('/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234'),
        deps,
        LARK_APP_ID,
      );

      // 第五参 = 下这条订阅命令的人：订阅是他建立的，之后的评论读写按他的权限走。
      expect(generateAuthUrl).toHaveBeenCalledWith(
        LARK_APP_ID,
        'secret-1',
        'feishu',
        DOC_COMMENT_OAUTH_SCOPES,
        'ou_sender',
        undefined,
      );
      expect(subscribeDocFile).not.toHaveBeenCalled();
      expect(putDocSubscription).not.toHaveBeenCalled();
    });

    it('/subscribe-lark-doc still calls the per-file API after doc OAuth', async () => {
      vi.mocked(resolveUserToken).mockResolvedValue('uat-doc');
      const ds = makeDaemonSession({ scope: 'thread' });
      const deps = makeDeps(ds);

      await handleCommand(
        '/subscribe-lark-doc',
        ROOT_ID,
        makeLarkMessage('/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234'),
        deps,
        LARK_APP_ID,
      );

      expect(subscribeDocFile).toHaveBeenCalledWith(LARK_APP_ID, {
        fileToken: 'doc_token_12345678901234567890',
        fileType: 'docx',
      });
      expect(putDocSubscription).toHaveBeenCalledWith(
        expect.any(String),
        LARK_APP_ID,
        expect.objectContaining({ managedBy: 'subscribe-lark-doc' }),
      );
    });

    it.each([
      ['user', '当前用户身份'],
      ['tenant', '机器人应用身份'],
      ['both', '当前用户身份和机器人应用身份'],
      ['unknown', '调用身份'],
    ] as const)(
      '/subscribe-lark-doc reports the actual 1069603 identity source: %s',
      async (source, expectedIdentity) => {
        vi.mocked(resolveUserToken).mockResolvedValue('uat-doc');
        vi.mocked(subscribeDocFile).mockRejectedValueOnce(
          new DocSubscriptionPermissionError({ source }),
        );
        const deps = makeDeps(makeDaemonSession());

        await handleCommand(
          '/subscribe-lark-doc',
          ROOT_ID,
          makeLarkMessage('/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234'),
          deps,
          LARK_APP_ID,
        );

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain(expectedIdentity);
        expect(replyContent).toContain('文档访问记录功能');
        expect(replyContent).toContain('1069603');
        expect(generateAuthUrl).not.toHaveBeenCalled();
      },
    );

    it('/subscribe-lark-doc still prompts document OAuth for a runtime-expired user token', async () => {
      vi.mocked(resolveUserToken).mockResolvedValue('uat-doc');
      vi.mocked(subscribeDocFile).mockRejectedValueOnce(new UserTokenMissingError('User Token 已失效'));
      const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));

      await handleCommand(
        '/subscribe-lark-doc',
        ROOT_ID,
        makeLarkMessage('/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234'),
        deps,
        LARK_APP_ID,
      );

      const replyCall = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0];
      const replyContent = replyCall[1] as string;
      expect(replyCall[2]).toBe('interactive');
      expect(replyCall[5]?.beforeWrite).toEqual(expect.any(Function));
      expect(replyContent).toContain('文档权限');
      const tracked = vi.mocked(trackAuthorizationCodeRequest).mock.calls.at(-1)?.[0];
      expect(tracked).toMatchObject({
        appId: LARK_APP_ID,
        openId: 'ou_sender',
        state: 'a'.repeat(64),
        expiresAt: expect.any(Number),
      });
      expectAuthorizationButtonCard(replyContent, tracked!.authUrl);
      // 第五参 = 下这条订阅命令的人：订阅是他建立的，之后的评论读写按他的权限走。
      expect(generateAuthUrl).toHaveBeenCalledWith(
        LARK_APP_ID,
        'secret-1',
        'feishu',
        DOC_COMMENT_OAUTH_SCOPES,
        'ou_sender',
        undefined,
      );
    });

    it('/subscribe-lark-doc success asks for the original command instead of auto-subscribing', async () => {
      vi.useFakeTimers();
      onTestFinished(() => vi.useRealTimers());
      const poll = vi.fn(async () => ({ status: 'ready' as const, token: 'uat-doc' }));
      vi.mocked(trackAuthorizationCodeRequest).mockImplementationOnce(({ authUrl, state }) => ({
        authUrl, state, flow: 'authorization_code' as const,
        scopes: DOC_COMMENT_OAUTH_SCOPES, expiresIn: 300, poll,
      }));
      const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
      await handleCommand(
        '/subscribe-lark-doc', ROOT_ID,
        makeLarkMessage('/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234'),
        deps, LARK_APP_ID,
      );
      expect(subscribeDocFile).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(poll).toHaveBeenCalled();
      const update = vi.mocked(updateMessage).mock.calls.at(-1);
      expect(update?.[0]).toBe(LARK_APP_ID);
      expect(update?.[1]).toBe('reply-msg-id');
      expect(update?.[2]).toContain(t('cmd.subdoc.auth_success', undefined, 'zh'));
      expect(subscribeDocFile).not.toHaveBeenCalled();
      expect(putDocSubscription).not.toHaveBeenCalled();
    });

    it('/subscribe-lark-doc privately delivers a recoverable interactive card in a group', async () => {
      const actualFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      vi.mocked(mkdirSync).mockImplementation((...args: any[]) => (actualFs.mkdirSync as any)(...args));
      const previousDataDir = config.session.dataDir;
      const recoveryDir = mkdtempSync(join(tmpdir(), 'botmux-doc-oauth-recovery-'));
      config.session.dataDir = recoveryDir;
      onTestFinished(() => {
        config.session.dataDir = previousDataDir;
        vi.mocked(mkdirSync).mockImplementation(() => undefined);
        rmSync(recoveryDir, { recursive: true, force: true });
      });
      vi.mocked(resolveUserToken).mockResolvedValue(null);
      vi.mocked(sendUserMessage).mockClear();
      const ds = makeDaemonSession({ chatType: 'group' });
      const deps = makeDeps(ds);
      const command = '/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234';
      await handleCommand('/subscribe-lark-doc', ROOT_ID, makeLarkMessage(command), deps, LARK_APP_ID);

      expect(sendUserMessage).toHaveBeenCalledTimes(1);
      const [, recipient, dmCard, msgType] = vi.mocked(sendUserMessage).mock.calls[0]!;
      expect(recipient).toBe('ou_sender');
      expect(msgType).toBe('interactive');
      const tracked = vi.mocked(trackAuthorizationCodeRequest).mock.calls.at(-1)![0];
      const parsed = expectAuthorizationButtonCard(dmCard, tracked.authUrl);
      expect(parsed.body.elements.map((element: any) => String(element.content ?? '')).join('\n'))
        .toContain(t('cmd.subdoc.need_login_card', undefined, 'zh'));
      const posted = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1] as string).join('\n');
      expect(posted).toBe(t('auth_link.card_sent_privately', undefined, 'zh'));
      expect(posted).not.toContain('https://');

      const cardId = /"card_id":"([a-f0-9]{64})"/.exec(dmCard)?.[1];
      expect(cardId).toBeDefined();
      expect(readUserAuthorizationCardRecovery(cardId!)).toMatchObject({
        appId: LARK_APP_ID,
        openId: 'ou_sender',
        chatId: ds.chatId,
        delivery: 'dm',
        notice: t('cmd.subdoc.need_login_card', undefined, 'zh'),
        recovery: {
          kind: 'local-login-v1',
          payload: { requested: DOC_COMMENT_OAUTH_SCOPES, governed: false, source: 'auto', chatType: 'group' },
        },
      });

      vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
      vi.mocked(sendEphemeralCard).mockClear();
      const fallback = makeDeps(makeDaemonSession({ chatType: 'group' }));
      await handleCommand('/subscribe-lark-doc', ROOT_ID, makeLarkMessage(command), fallback, LARK_APP_ID);
      expect(sendEphemeralCard).toHaveBeenCalledTimes(1);
      const [, chatId, openId, ephemeralCard] = vi.mocked(sendEphemeralCard).mock.calls[0]!;
      expect(chatId).toBe(ds.chatId);
      expect(openId).toBe('ou_sender');
      expectAuthorizationButtonCard(ephemeralCard, tracked.authUrl);
      const fallbackNotice = (fallback.sessionReply as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1]).join('\n');
      expect(fallbackNotice).toBe(t('auth_link.card_sent_ephemeral', undefined, 'zh'));
      expect(fallbackNotice).not.toContain('https://');

      vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
      vi.mocked(sendEphemeralCard).mockRejectedValueOnce(new Error('18053 chat can not be thread'));
      const undelivered = makeDeps(makeDaemonSession({ chatType: 'group' }));
      await handleCommand('/subscribe-lark-doc', ROOT_ID, makeLarkMessage(command), undelivered, LARK_APP_ID);
      const failure = (undelivered.sessionReply as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1]).join('\n');
      expect(failure).toBe(t('auth_link.dm_failed', { command: '/subscribe-lark-doc' }, 'zh'));
      expect(failure).not.toContain('https://');
    });

    it('/subscribe-lark-doc without a verified sender keeps the legacy text fallback', async () => {
      const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
      await handleCommand(
        '/subscribe-lark-doc', ROOT_ID,
        makeLarkMessage('/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234', { senderId: 'bad id' }),
        deps, LARK_APP_ID,
      );

      const call = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(call[2]).toBeUndefined();
      expect(call[1]).toContain(t('cmd.subdoc.need_login', undefined, 'zh'));
      expect(call[1]).toContain('https://open.feishu.cn/auth/v1/test');
      expect(trackAuthorizationCodeRequest).not.toHaveBeenCalled();
      expect(sendUserMessage).not.toHaveBeenCalled();
    });

    it('/subscribe-lark-doc invalidates its OAuth tracker when the credential route changes', async () => {
      governBot({ enabled: true, tools: ['lark-cli'], credentialSource: 'local' });
      const previous = vi.mocked(getBot).getMockImplementation()!;
      const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
      try {
        await handleCommand(
          '/subscribe-lark-doc', ROOT_ID,
          makeLarkMessage('/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234'),
          deps, LARK_APP_ID,
        );
        const current = vi.mocked(trackAuthorizationCodeRequest).mock.calls.at(-1)![0].isCurrent!;
        expect(current()).toBe(true);
        const bot = getBot(LARK_APP_ID);
        vi.mocked(getBot).mockReturnValue({
          ...bot,
          config: {
            ...bot.config,
            triggerUserAuth: parseTriggerUserAuthConfig({
              enabled: true, tools: ['lark-cli'], credentialSource: 'platform',
            }),
          },
        } as any);
        expect(current()).toBe(false);
      } finally {
        vi.mocked(getBot).mockImplementation(previous);
      }
    });

    it('hides the session project in the /watch-comment group receipt without changing the stored binding', async () => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      const deps = makeDeps(makeDaemonSession({ scope: 'thread', workingDir: receiptDir }));

      await handleCommand('/watch-comment', ROOT_ID,
        makeLarkMessage('/watch-comment https://example.feishu.cn/docx/AbCdEf12345678901234 --all', { senderId: 'ou_owner' }),
        deps, LARK_APP_ID);

      expectReceiptPath(vi.mocked(deps.sessionReply).mock.calls[0]![1], true);
      expect(putDocSubscription).toHaveBeenCalledWith(expect.any(String), LARK_APP_ID,
        expect.objectContaining({ workingDir: receiptDir }), expect.anything());
    });

    it('/watch-comment works without a User Token and records the comment watch', async () => {
      const ds = makeDaemonSession({
        scope: 'thread',
        workingDir: '/work/current-session',
        session: makeSession({ workingDir: '/work/current-session' }),
      });
      const deps = makeDeps(ds);

      await handleCommand(
        '/watch-comment',
        ROOT_ID,
        makeLarkMessage('/watch-comment https://example.feishu.cn/docx/AbCdEf12345678901234 --all', { senderId: 'ou_owner' }),
        deps,
        LARK_APP_ID,
      );

      expect(generateAuthUrl).not.toHaveBeenCalled();
      expect(resolveUserToken).not.toHaveBeenCalled();
      expect(subscribeDocFile).not.toHaveBeenCalled();
      expect(deps.prewarmDocCommentSession).toHaveBeenCalledWith(
        ds,
        expect.objectContaining({ fileToken: 'doc_token_12345678901234567890', commentTriggerMode: 'all' }),
      );
      expect(putDocSubscription).toHaveBeenCalledWith(
        expect.any(String),
        LARK_APP_ID,
        expect.objectContaining({
          fileToken: 'doc_token_12345678901234567890',
          sessionAnchor: ROOT_ID,
          sessionId: 'sess-001',
          scope: 'thread',
          commentTriggerMode: 'all',
          workingDir: '/work/current-session',
          managedBy: 'watch-comment',
        }),
        // 重新登记延续运行态诊断；溯源三字段刻意不传（owner 接管，不再是 auto-sub）。
        { inheritRuntime: true },
      );
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('正在启动并预热 AI 会话'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('工作目录：/work/current-session'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('/watch-comment without a bound project asks whether to bind one and defaults to document-only', async () => {
      const ds = makeDaemonSession({ scope: 'chat', session: makeSession({ scope: 'chat' }) });
      const deps = makeDeps(ds);
      vi.mocked(getDocSubscription).mockReturnValueOnce({
        fileToken: 'doc_token_12345678901234567890',
        fileType: 'docx',
        sessionAnchor: 'old-anchor',
        scope: 'chat',
        chatId: 'old-chat',
        commentTriggerMode: 'all',
        managedBy: 'watch-comment',
        workingDir: '/work/old-binding',
        pollBaselineReady: true,
        pollCursorAt: 1,
        pollCursorReplyId: 'reply-1',
        createdAt: 1,
      } as any);

      await handleCommand(
        '/watch-comment',
        ROOT_ID,
        makeLarkMessage('/watch-comment https://example.feishu.cn/docx/AbCdEf12345678901234 --all', { senderId: 'ou_owner' }),
        deps,
        LARK_APP_ID,
      );

      expect(putDocSubscription).toHaveBeenCalledWith(
        expect.any(String),
        LARK_APP_ID,
        expect.objectContaining({ workingDir: undefined }),
        // watch-comment 重登记走 inheritRuntime。
        { inheritRuntime: true },
      );
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('不操作则默认仅根据文档内容回答'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it.each([false, true])('/watch-comment without a session only defaults new watches (existing=%s)', async existing => {
      const bot = getBot(LARK_APP_ID);
      vi.mocked(getBot).mockReturnValue({ ...bot, config: { ...bot.config, docCommentDefaultChatId: 'oc_default' } });
      onTestFinished(() => { vi.mocked(getBot).mockImplementation(defaultGetBot as any); });
      const manual = { sessionAnchor: 'om_manual', chatId: 'oc_prior', scope: 'thread' as const, sessionId: 's1' };
      if (existing) vi.mocked(getDocSubscription).mockReturnValueOnce({
        fileToken: 'doc_token_12345678901234567890', fileType: 'docx', ...manual,
        managedBy: 'watch-comment', createdAt: 1, commentTriggerMode: 'mention-only',
      });
      const deps = makeDeps();
      await handleCommand(
        '/watch-comment', ROOT_ID,
        makeLarkMessage('/watch-comment https://example.feishu.cn/docx/AbCdEf12345678901234', { senderId: 'ou_owner' }),
        deps, LARK_APP_ID,
      );
      expect(putDocSubscription).toHaveBeenCalledWith(expect.any(String), LARK_APP_ID,
        expect.objectContaining(existing ? manual : { routeKind: 'default-chat', sessionAnchor: 'oc_default', scope: 'chat', chatId: 'oc_default', sessionId: undefined }),
        { inheritRuntime: true });
      expect(forkWorker).not.toHaveBeenCalled();
    });

    it('/watch-comment without a session stores a doc-native lazy binding only', async () => {
      const deps = makeDeps();

      await handleCommand(
        '/watch-comment',
        ROOT_ID,
        makeLarkMessage('/watch-comment https://example.feishu.cn/docx/AbCdEf12345678901234 --dir /work/repo', { senderId: 'ou_owner' }),
        deps,
        LARK_APP_ID,
      );

      expect(forkWorker).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(resolveUserToken).not.toHaveBeenCalled();
      expect(subscribeDocFile).not.toHaveBeenCalled();
      expect(putDocSubscription).toHaveBeenCalledWith(
        expect.any(String),
        LARK_APP_ID,
        expect.objectContaining({
          fileToken: 'doc_token_12345678901234567890',
          sessionAnchor: 'doc:doc_token_12345678901234567890:watch',
          sessionId: undefined,
          scope: 'chat',
          chatId: 'doc:doc_token_12345678901234567890:watch',
          workingDir: '/work/repo',
          managedBy: 'watch-comment',
        }),
        { inheritRuntime: true },
      );
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('首条符合条件的评论到来时自动创建文档会话'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it.each([false, true])('formats directories in the /watch-comment group list with path privacy %s', async enabled => {
      onTestFinished(setHideLocalAddressesResolver(() => enabled));
      vi.mocked(listAllDocSubscriptions).mockReturnValueOnce([{
        fileToken: 'doc-list', fileType: 'docx', sessionAnchor: 'doc:doc-list', scope: 'chat', chatId: 'doc:doc-list',
        docTitle: 'User title /srv/keep-title', workingDir: receiptDir,
        commentTriggerMode: 'mention-only', managedBy: 'watch-comment', ownerOpenId: 'ou_owner', createdAt: 1,
      }]);
      const deps = makeDeps();
      await handleCommand('/watch-comment', ROOT_ID, makeLarkMessage('/watch-comment list', { senderId: 'ou_owner', chatType: 'group' }), deps, LARK_APP_ID);
      const reply = vi.mocked(deps.sessionReply).mock.calls[0]![1];
      expectReceiptPath(reply, enabled);
      expect(reply).toContain('User title /srv/keep-title');
    });

    it.each([false, true])('formats the /watch-comment group directory validation error with path privacy %s', async enabled => {
      onTestFinished(setHideLocalAddressesResolver(() => enabled));
      vi.mocked(homedir).mockReturnValueOnce(receiptDir);
      vi.mocked(existsSync).mockReturnValueOnce(false);
      const deps = makeDeps();
      await handleCommand('/watch-comment', ROOT_ID, makeLarkMessage('/watch-comment doc-token --dir ~', { senderId: 'ou_owner', chatType: 'group' }), deps, LARK_APP_ID);
      expectReceiptPath(vi.mocked(deps.sessionReply).mock.calls[0]![1], enabled);
      expect(putDocSubscription).not.toHaveBeenCalled();
    });

    it('/watch-comment list without a session lists all doc-native watches (owner-only command)', async () => {
      vi.mocked(listAllDocSubscriptions).mockReturnValue([
        {
          fileToken: 'doc-owned', fileType: 'docx', sessionAnchor: 'doc:doc-owned', scope: 'chat',
          chatId: 'doc:doc-owned', commentTriggerMode: 'mention-only', managedBy: 'watch-comment',
          ownerOpenId: 'ou_owner', createdAt: 1,
        },
        {
          fileToken: 'doc-other', fileType: 'docx', sessionAnchor: 'doc:doc-other', scope: 'chat',
          chatId: 'doc:doc-other', commentTriggerMode: 'mention-only', managedBy: 'watch-comment',
          ownerOpenId: 'ou_other', createdAt: 1,
        },
      ]);
      const deps = makeDeps();

      await handleCommand('/watch-comment', ROOT_ID, makeLarkMessage('/watch-comment list', { senderId: 'ou_owner' }), deps, LARK_APP_ID);

      // 命令已收归 owner-only，owner 应看到全部订阅（含非 owner 触发的 auto-sub）
      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] ?? '';
      expect(reply).toContain('doc-owned');
      expect(reply).toContain('doc-other');
    });

    it('/watch-comment off all without a session removes all watch records (owner-only command)', async () => {
      vi.mocked(listAllDocSubscriptions).mockReturnValue([
        {
          fileToken: 'doc-owned', fileType: 'docx', sessionAnchor: 'doc:doc-owned', scope: 'chat',
          chatId: 'doc:doc-owned', commentTriggerMode: 'mention-only', managedBy: 'watch-comment',
          ownerOpenId: 'ou_owner', createdAt: 1,
        },
        {
          fileToken: 'doc-other-user', fileType: 'docx', sessionAnchor: 'doc:doc-other-user', scope: 'chat',
          chatId: 'doc:doc-other-user', commentTriggerMode: 'mention-only', managedBy: 'watch-comment',
          ownerOpenId: 'ou_other', createdAt: 1,
        },
      ]);
      const deps = makeDeps();

      await handleCommand('/watch-comment', ROOT_ID, makeLarkMessage('/watch-comment off all', { senderId: 'ou_owner' }), deps, LARK_APP_ID);

      // owner off-all 应清除全部 watch 订阅（不再按 ownerOpenId 过滤）
      expect(removeDocSubscription).toHaveBeenCalledWith(expect.any(String), LARK_APP_ID, 'doc-owned');
      expect(removeDocSubscription).toHaveBeenCalledWith(expect.any(String), LARK_APP_ID, 'doc-other-user');
      expect(unsubscribeDocFile).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('2 个'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });
  });

  // ─── /close ─────────────────────────────────────────────────────────────

  describe('/lane', () => {
    function mockShadowLane() {
      const laneSession = makeSession({
        sessionId: 'lane-session-b',
        workingDir: '/home/testuser/project-wt-principal',
        principalLane: {
          version: 1,
          laneId: 'lane-b',
          sourceSessionId: 'sess-001',
          principalKey: 'user:union:on_b',
          principal: { senderType: 'user', kind: 'union', unionId: 'on_b' },
          routingAnchor: 'principal-lane:lane-b',
          displayTarget: { scope: 'chat', larkAppId: LARK_APP_ID, chatId: CHAT_ID },
          workspaceEpoch: 1,
          phase: 'active',
          revision: 1,
          createdAt: '2026-09-22T00:00:00.000Z',
          updatedAt: '2026-09-22T00:00:00.000Z',
        },
      });
      const worktree = {
        version: 1,
        materializationId: 'materialization-b',
        sourceSessionId: 'sess-001',
        laneId: 'lane-b',
        sessionId: laneSession.sessionId,
        principalKey: 'user:union:on_b',
        workspaceEpoch: 1,
        sourceCanonicalCwd: '/home/testuser/project',
        sourceRepoRoot: '/home/testuser/project',
        sourceGitCommonDir: '/home/testuser/project/.git',
        sourceRelativeCwd: '',
        worktreeRoot: '/home/testuser/project-wt-principal',
        worktreeGitCommonDir: '/home/testuser/project/.git',
        workingDir: '/home/testuser/project-wt-principal',
        branch: 'wt/principal-lane-b',
        baseRef: 'HEAD',
        phase: 'ready',
        revision: 1,
        createdAt: '2026-09-22T00:00:00.000Z',
        updatedAt: '2026-09-22T00:00:00.000Z',
      };
      vi.mocked(sessionStore.resolvePrincipalLaneForIngress).mockReturnValueOnce({
        status: 'ready', laneId: 'lane-b', routingAnchor: 'principal-lane:lane-b',
      } as never);
      vi.mocked(sessionStore.hydratePrincipalLaneForIngress).mockResolvedValueOnce({
        status: 'ready',
        source: {},
        lane: laneSession.principalLane,
        session: laneSession,
        runtimeRoutingAnchor: 'principal-lane:lane-b',
        worktree,
      } as never);
      return { laneSession, worktree };
    }

    it('reports the caller lane branch, worktree and publication state', async () => {
      mockShadowLane();
      vi.mocked(worktreeSafetyStatus).mockResolvedValueOnce({
        dirty: false, dirtyCount: 0, dirtyFiles: [], ahead: 2,
        uncommittedCount: 0, uncommittedFiles: [], ignoredCount: 0, ignoredFiles: [],
        unpushedCommits: ['abc change'], fingerprint: 'lane-clean',
      });
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/lane', ROOT_ID, makeLarkMessage('/lane status'), deps, LARK_APP_ID);

      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain('wt/principal-lane-b');
      expect(reply).toContain('/home/testuser/project-wt-principal');
      expect(reply).toContain('未推送提交：2');
    });

    it('refuses close before confirmation when the lane has uncommitted files', async () => {
      mockShadowLane();
      vi.mocked(worktreeSafetyStatus).mockResolvedValueOnce({
        dirty: true, dirtyCount: 1, dirtyFiles: ['src/dirty.ts'], ahead: 0,
        uncommittedCount: 1, uncommittedFiles: ['src/dirty.ts'], ignoredCount: 0, ignoredFiles: [],
        unpushedCommits: [], fingerprint: 'lane-dirty',
      });
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/lane', ROOT_ID, makeLarkMessage('/lane close'), deps, LARK_APP_ID);

      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain('拒绝关闭');
      expect(reply).toContain('src/dirty.ts');
      expect(pushWorktreeBranch).not.toHaveBeenCalled();
      expect(closeWorkerPoolSession).not.toHaveBeenCalled();
    });

    it('publishes committed work, retires routing, then reclaims the worktree', async () => {
      const { laneSession } = mockShadowLane();
      const beforePush = {
        dirty: false, dirtyCount: 0, dirtyFiles: [], ahead: 1,
        uncommittedCount: 0, uncommittedFiles: [], ignoredCount: 0, ignoredFiles: [],
        unpushedCommits: ['abc change'], fingerprint: 'lane-before-push',
      };
      const published = {
        dirty: false, dirtyCount: 0, dirtyFiles: [], ahead: 0,
        uncommittedCount: 0, uncommittedFiles: [], ignoredCount: 0, ignoredFiles: [],
        unpushedCommits: [], fingerprint: 'lane-published',
      };
      vi.mocked(worktreeSafetyStatus)
        .mockResolvedValueOnce(beforePush)
        .mockResolvedValueOnce(beforePush)
        .mockResolvedValueOnce(published)
        .mockResolvedValueOnce(published)
        .mockResolvedValueOnce(published);
      vi.mocked(sessionStore.retirePrincipalLane)
        .mockReturnValueOnce({ status: 'ready' } as never)
        .mockReturnValueOnce({ status: 'retired' } as never);
      const deps = makeDeps(makeDaemonSession());
      deps.activeSessions.set('lane-runtime', makeDaemonSession({ session: laneSession }));

      await handleCommand(
        '/lane',
        ROOT_ID,
        makeLarkMessage(`/lane close --yes --state=${laneCloseState('lane-before-push')}`),
        deps,
        LARK_APP_ID,
      );

      expect(pushWorktreeBranch).toHaveBeenCalledWith(
        '/home/testuser/project-wt-principal',
        'wt/principal-lane-b',
      );
      expect(closeWorkerPoolSession).toHaveBeenCalledWith('lane-session-b', expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      expect(sessionStore.retirePrincipalLane).toHaveBeenNthCalledWith(1, expect.objectContaining({ dryRun: true }));
      expect(sessionStore.retirePrincipalLane).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ dryRun: true }));
      expect(removeRepoWorktree).toHaveBeenCalledWith(
        '/home/testuser/project',
        '/home/testuser/project-wt-principal',
      );
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('已关闭'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('preserves routing and worktree when worker close leaves a residual', async () => {
      const { laneSession } = mockShadowLane();
      const clean = {
        dirty: false, dirtyCount: 0, dirtyFiles: [], ahead: 0,
        uncommittedCount: 0, uncommittedFiles: [], ignoredCount: 0, ignoredFiles: [],
        unpushedCommits: [], fingerprint: 'lane-clean',
      };
      vi.mocked(worktreeSafetyStatus)
        .mockResolvedValueOnce(clean)
        .mockResolvedValueOnce(clean);
      vi.mocked(sessionStore.retirePrincipalLane).mockReturnValueOnce({ status: 'ready' } as never);
      vi.mocked(closeWorkerPoolSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'local_subtree_boundary_unproven' },
        alreadyClosed: false,
        known: true,
      } as never);
      const deps = makeDeps(makeDaemonSession());
      deps.activeSessions.set('lane-runtime', makeDaemonSession({ session: laneSession }));

      await handleCommand(
        '/lane',
        ROOT_ID,
        makeLarkMessage(`/lane close --yes --state=${laneCloseState()}`),
        deps,
        LARK_APP_ID,
      );

      expect(sessionStore.retirePrincipalLane).toHaveBeenCalledTimes(1);
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('运行时残留');
    });

    it('preserves routing and worktree when a clean commit appears while close waits', async () => {
      const { laneSession } = mockShadowLane();
      const beforePush = {
        dirty: false, dirtyCount: 0, dirtyFiles: [], ahead: 1,
        uncommittedCount: 0, uncommittedFiles: [], ignoredCount: 0, ignoredFiles: [],
        unpushedCommits: ['abc change'], fingerprint: 'lane-before-push',
      };
      const published = {
        dirty: false, dirtyCount: 0, dirtyFiles: [], ahead: 0,
        uncommittedCount: 0, uncommittedFiles: [], ignoredCount: 0, ignoredFiles: [],
        unpushedCommits: [], fingerprint: 'lane-published',
      };
      const committedDuringClose = {
        dirty: false, dirtyCount: 0, dirtyFiles: [], ahead: 1,
        uncommittedCount: 0, uncommittedFiles: [], ignoredCount: 0, ignoredFiles: [],
        unpushedCommits: ['def late change'], fingerprint: 'lane-late-commit',
      };
      vi.mocked(worktreeSafetyStatus)
        .mockResolvedValueOnce(beforePush)
        .mockResolvedValueOnce(beforePush)
        .mockResolvedValueOnce(published)
        .mockResolvedValueOnce(committedDuringClose);
      vi.mocked(sessionStore.retirePrincipalLane).mockReturnValueOnce({ status: 'ready' } as never);
      const deps = makeDeps(makeDaemonSession());
      deps.activeSessions.set('lane-runtime', makeDaemonSession({ session: laneSession }));

      await handleCommand(
        '/lane',
        ROOT_ID,
        makeLarkMessage(`/lane close --yes --state=${laneCloseState('lane-before-push')}`),
        deps,
        LARK_APP_ID,
      );

      expect(pushWorktreeBranch).toHaveBeenCalledTimes(1);
      expect(closeWorkerPoolSession).toHaveBeenCalledWith('lane-session-b', expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      expect(sessionStore.retirePrincipalLane).toHaveBeenCalledTimes(1);
      expect(sessionStore.retirePrincipalLane).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true }));
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('关闭期间');
      expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('路由与 worktree 均已保留');
    });
  });

  describe('/dismiss', () => {
    it('fails closed in durable primary before invoking local group deletion', async () => {
      process.env.BOTMUX_COORDINATION_MODE = 'primary';
      try {
        const deps = makeDeps();
        await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), deps, LARK_APP_ID);
        expect(dismissSessionGroup).not.toHaveBeenCalled();
        expect(deps.sessionReply).toHaveBeenCalledWith(
          CHAT_ID,
          expect.stringContaining('未删除任何会话'),
          undefined,
          LARK_APP_ID,
          'msg_001',
        );
      } finally {
        delete process.env.BOTMUX_COORDINATION_MODE;
      }
    });

    it('registers as sessionless and routes confirmation without spawning a session', async () => {
      const deps = makeDeps();
      expect(SESSIONLESS_DAEMON_COMMANDS.has('/dismiss')).toBe(true);
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), deps, LARK_APP_ID);
      expect(dismissSessionGroup).toHaveBeenCalledWith(expect.objectContaining({
        chatId: CHAT_ID, rootId: CHAT_ID, confirmedState: undefined, disbandChat: true,
      }));
      expect(deps.sessionReply).toHaveBeenCalledWith(CHAT_ID, expect.stringContaining('dismiss_confirm'), 'interactive', LARK_APP_ID, 'msg_001');
      expect(tagClosedSessionGroup).not.toHaveBeenCalled();
    });
    it.each([
      ['/dismiss --keep-chat', undefined],
      [`/dismiss --keep-chat --confirm=${'a'.repeat(64)}`, 'a'.repeat(64)],
      [`/dismiss --confirm=${'a'.repeat(64)} --keep-chat`, 'a'.repeat(64)],
    ])('routes the opt-in keep-chat form without changing permission gates: %s', async (content, confirmedState) => {
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(content, { chatId: CHAT_ID }), deps, LARK_APP_ID);
      expect(dismissSessionGroup).toHaveBeenCalledWith(expect.objectContaining({
        chatId: CHAT_ID, senderId: 'ou_sender', disbandChat: false, confirmedState,
      }));
    });
    it('confirms on a card listing every session it will close, bound to the invoker', async () => {
      const row = (sessionId: string, larkAppId: string, title: string) =>
        ({ sessionId, chatId: CHAT_ID, rootMessageId: CHAT_ID, scope: 'chat', status: 'active', createdAt: '2026-10-20T00:00:00Z', title, larkAppId }) as any;
      vi.mocked(dismissSessionGroup).mockResolvedValue({
        status: 'confirm', state: 'c'.repeat(64), disbandState: 'c'.repeat(64), keepChatState: 'e'.repeat(64),
        sessions: [
        { larkAppId: LARK_APP_ID, session: row('s1', LARK_APP_ID, '主会话'), resident: true },
        { larkAppId: 'cli_peer_bot', session: row('s2', 'cli_peer_bot', '旁路任务'), resident: false },
      ] });
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), deps, LARK_APP_ID);
      const card = JSON.parse(vi.mocked(deps.sessionReply).mock.calls[0]![1]);
      const text = JSON.stringify(card);
      expect(text).toContain('全部 2 个会话');
      expect(text).toContain('主会话'); expect(text).toContain('旁路任务');
      const button = card.body.elements.find((e: any) => e.tag === 'button');
      expect(button.behaviors[0].value).toEqual({
        action: 'dismiss_confirm', chat_id: CHAT_ID, invoker_open_id: 'ou_sender', confirmation_state: 'c'.repeat(64),
      });
    });
    it('names offline peer bots instead of disbanding', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'peer_offline', larkAppIds: ['cli_offline_bot'] });
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), deps, LARK_APP_ID);
      // Shown by display name (the mocked registry names every bot "Claude").
      expect(deps.sessionReply).toHaveBeenCalledWith(CHAT_ID, expect.stringMatching(/不在线.*Claude/), undefined, LARK_APP_ID, 'msg_001');
      expect(sendUserMessage).not.toHaveBeenCalled();
    });
    it('rejects bot callers and non-operators before destructive handling', async () => {
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID, senderType: 'app' }), makeDeps(), LARK_APP_ID);
      vi.mocked(canOperate).mockReturnValueOnce(false);
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), makeDeps(), LARK_APP_ID);
      expect(dismissSessionGroup).not.toHaveBeenCalled();
    });
    it('tells a non-operator the rule of the group they are in', async () => {
      const replyFor = async (sessionGroup: boolean) => {
        vi.mocked(isSessionGroup).mockReturnValue(sessionGroup);
        vi.mocked(canOperate).mockReturnValueOnce(false);
        const deps = makeDeps();
        await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), deps, LARK_APP_ID);
        return vi.mocked(deps.sessionReply).mock.calls[0]![1];
      };
      try {
        expect(await replyFor(true)).toContain('建群用户本人');
        expect(await replyFor(false)).toContain('只有具备 Bot 操作权限的用户');
      } finally {
        vi.mocked(isSessionGroup).mockReturnValue(false);
      }
      expect(dismissSessionGroup).not.toHaveBeenCalled();
    });
    it('passes the chat type so a DM is never treated as a group', async () => {
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID, chatType: 'p2p' }), makeDeps(), LARK_APP_ID);
      expect(dismissSessionGroup).toHaveBeenCalledWith(expect.objectContaining({ chatId: CHAT_ID, chatType: 'p2p' }));
    });
    it('confirms an ordinary group on a card that disbands the whole group', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({
        status: 'confirm', state: 'd'.repeat(64), disbandState: 'd'.repeat(64), keepChatState: 'e'.repeat(64),
        sessions: [], ordinaryGroup: true,
      });
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), deps, LARK_APP_ID);
      const card = JSON.parse(vi.mocked(deps.sessionReply).mock.calls[0]![1]);
      expect(card.header.title.content).toContain('解散本群');
      expect(JSON.stringify(card)).not.toContain('会话群登记');
      const button = card.body.elements.find((e: any) => e.tag === 'button');
      expect(button.behaviors[0].value).toEqual({
        action: 'dismiss_confirm', chat_id: CHAT_ID, invoker_open_id: 'ou_sender', confirmation_state: 'd'.repeat(64), ordinary_group: true,
      });
    });
    it('reports the ownership refusal without sending a private receipt', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'no_permission' });
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), deps, LARK_APP_ID);
      const reply = vi.mocked(deps.sessionReply).mock.calls[0]![1];
      expect(reply).toBe(t('cmd.dismiss.no_permission', undefined, 'zh'));
      expect(sendUserMessage).not.toHaveBeenCalled();
    });
    it('reports successful deletion privately rather than to the deleted group', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'dismissed', workingDirs: ['/home/testuser/project'], closedSessionCount: 1 });
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss --confirm=' + 'a'.repeat(64), { chatId: CHAT_ID }), deps, LARK_APP_ID);
      expect(sendUserMessage).toHaveBeenCalledWith(LARK_APP_ID, 'ou_sender', expect.stringContaining('已解散'), 'interactive');
      // A main checkout is never offered for deletion.
      expect(vi.mocked(sendUserMessage).mock.calls[0]![2]).not.toContain('dismiss_cleanup_wt');
      expect(putWorktreeCleanupJob).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
    });
    it('never sends a retained receipt when retention could not be verified', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({
        status: 'retention_failed', error: 'chat_retention_unconfirmed', workingDirs: [], closedSessionCount: 1,
      });
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(`/dismiss --keep-chat --confirm=${'a'.repeat(64)}`, { chatId: CHAT_ID }), deps, LARK_APP_ID);
      expect(deps.sessionReply).toHaveBeenCalledWith(CHAT_ID, t('cmd.dismiss.retention_failed', undefined, 'zh'), undefined, LARK_APP_ID, 'msg_001');
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(putWorktreeCleanupJob).not.toHaveBeenCalled();
    });
    it('posts a retained-chat receipt with worktree cleanup into the group', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({
        status: 'closed', workingDirs: ['/home/testuser/project-wt-task'], closedSessionCount: 1,
      });
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(`/dismiss --keep-chat --confirm=${'a'.repeat(64)}`, { chatId: CHAT_ID }), deps, LARK_APP_ID);
      const [target, body, msgType] = vi.mocked(deps.sessionReply).mock.calls[0]!;
      expect([target, msgType]).toEqual([CHAT_ID, 'interactive']);
      const card = JSON.parse(body);
      expect(card.header.template).toBe('green');
      const button = card.body.elements.find((element: any) => element.tag === 'button');
      expect(button.behaviors[0].value).toEqual({
        action: 'dismiss_cleanup_wt', job_ids: 'cleanup-123', invoker_open_id: 'ou_sender',
      });
      expect(sendUserMessage).not.toHaveBeenCalled();
    });
    it('redacts group receipt paths while preserving the cleanup callback when local addresses are hidden', async () => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      const privatePath = '/home/testuser/project-wt-private';
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'closed', workingDirs: [privatePath], closedSessionCount: 1 });
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(`/dismiss --keep-chat --confirm=${'a'.repeat(64)}`, { chatId: CHAT_ID }), deps, LARK_APP_ID);
      const body = vi.mocked(deps.sessionReply).mock.calls[0]![1];
      expect(body).not.toContain(privatePath);
      expect(body).not.toContain('project-wt-private');
      expect(body).toContain('内部文件');
      const card = JSON.parse(body);
      const button = card.body.elements.find((element: any) => element.tag === 'button');
      expect(button.behaviors[0].value).toEqual({
        action: 'dismiss_cleanup_wt', job_ids: 'cleanup-123', invoker_open_id: 'ou_sender',
      });
      expect(sendUserMessage).not.toHaveBeenCalled();
    });
    it('falls back to a private retained-chat receipt only after group delivery fails', async () => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      const privatePath = '/home/testuser/project-wt-private-fallback';
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'closed', workingDirs: [privatePath], closedSessionCount: 0 });
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      const deps = makeDeps();
      vi.mocked(deps.sessionReply).mockRejectedValueOnce(new Error('group write failed'));
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(`/dismiss --confirm=${'a'.repeat(64)} --keep-chat`, { chatId: CHAT_ID }), deps, LARK_APP_ID);
      expect(vi.mocked(deps.sessionReply).mock.calls[0]![1]).not.toContain(privatePath);
      expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(
        LARK_APP_ID, 'ou_sender', expect.any(String), 'interactive',
      );
      // The private invoker keeps the original diagnostic path.
      expect(vi.mocked(sendUserMessage).mock.calls[0]![2]).toContain(privatePath);
    });
    it('does not privately claim retention when the fallback read-back is unconfirmed', async () => {
      const privatePath = '/home/testuser/project-wt-unconfirmed';
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'closed', workingDirs: [privatePath], closedSessionCount: 1 });
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(proveChatRetention).mockResolvedValue('unconfirmed');
      const deps = makeDeps();
      vi.mocked(deps.sessionReply).mockRejectedValueOnce(new Error('group disappeared before reply'));
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(`/dismiss --keep-chat --confirm=${'a'.repeat(64)}`, { chatId: CHAT_ID }), deps, LARK_APP_ID);
      expect(proveChatRetention).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
      expect(sendUserMessage).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, 'ou_sender', expect.any(String), 'text');
      const warning = vi.mocked(sendUserMessage).mock.calls[0]![2];
      expect(warning).not.toContain(privatePath);
      expect(warning).not.toContain('dismiss_cleanup_wt');
      expect(() => JSON.parse(warning)).toThrow();
    });
    it('titles the private receipt for an ordinary group', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'dismissed', workingDirs: [], closedSessionCount: 0, ordinaryGroup: true });
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss --confirm=' + 'a'.repeat(64), { chatId: CHAT_ID }), makeDeps(), LARK_APP_ID);
      const card = JSON.parse(vi.mocked(sendUserMessage).mock.calls[0]![2] as string);
      expect(card.header.title.content).toBe('✅ 群已解散');
    });
    it('offers one-click cleanup of the linked worktrees the closed sessions used', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'dismissed', workingDirs: ['/home/testuser/project-wt-task'], closedSessionCount: 1 });
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss --confirm=' + 'a'.repeat(64), { chatId: CHAT_ID }), makeDeps(), LARK_APP_ID);
      expect(putWorktreeCleanupJob).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        larkAppId: LARK_APP_ID, worktreeMain: '/home/testuser/project',
        worktreeDir: '/home/testuser/project-wt-task', safetyFingerprint: 'clean-state',
      }));
      const card = JSON.parse(vi.mocked(sendUserMessage).mock.calls[0]![2] as string);
      const button = card.body.elements.find((e: any) => e.tag === 'button');
      expect(button.behaviors[0].value).toEqual({ action: 'dismiss_cleanup_wt', job_ids: 'cleanup-123', invoker_open_id: 'ou_sender' });
      expect(JSON.stringify(card)).toContain('/home/testuser/project-wt-task');
      expect(removeRepoWorktree).not.toHaveBeenCalled();
    });
    it('creates cleanup offers from the merged working dirs after a disband retry', async () => {
      vi.mocked(dismissSessionGroup)
        .mockResolvedValueOnce({
          status: 'disband_failed', workingDirs: ['/home/testuser/project-wt-retry'], closedSessionCount: 1,
        })
        .mockResolvedValueOnce({
          status: 'dismissed', workingDirs: ['/home/testuser/project-wt-retry'], closedSessionCount: 1,
        });
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      const deps = makeDeps();
      const command = '/dismiss --confirm=' + 'a'.repeat(64);
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(command, { chatId: CHAT_ID }), deps, LARK_APP_ID);
      expect(sendUserMessage).not.toHaveBeenCalled();
      expect(putWorktreeCleanupJob).not.toHaveBeenCalled();

      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(command, { chatId: CHAT_ID, messageId: 'msg_dismiss_retry_2' }), deps, LARK_APP_ID);
      expect(putWorktreeCleanupJob).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        worktreeDir: '/home/testuser/project-wt-retry',
      }));
      expect(sendUserMessage).toHaveBeenCalledOnce();
    });
    it.each(['/dismiss --yes', '/dismiss --keep-chat --keep-chat', `/dismiss --confirm=${'a'.repeat(64)} --confirm=${'b'.repeat(64)}`])(
      'rejects unsupported arguments without executing: %s', async content => {
        await handleCommand('/dismiss', CHAT_ID, makeLarkMessage(content, { chatId: CHAT_ID }), makeDeps(), LARK_APP_ID);
        expect(dismissSessionGroup).not.toHaveBeenCalled();
      },
    );
    it('surfaces residual details without reporting deletion success', async () => {
      vi.mocked(dismissSessionGroup).mockResolvedValue({ status: 'residual', detail: 'remote-survivor' });
      const deps = makeDeps();
      await handleCommand('/dismiss', CHAT_ID, makeLarkMessage('/dismiss', { chatId: CHAT_ID }), deps, LARK_APP_ID);
      expect(deps.sessionReply).toHaveBeenCalledWith(CHAT_ID, expect.stringContaining('remote-survivor'), undefined, LARK_APP_ID, 'msg_001');
      expect(sendUserMessage).not.toHaveBeenCalled();
    });
  });

  describe('/connections', () => {
    const share = (sessionId: string, overrides: Partial<Session> = {}) => makeSession({
      sessionId, cliId: 'codex', larkAppId: LARK_APP_ID, existingAppServerEndpoint: 'unix:///test.sock',
      title: 'Codex App ' + sessionId, scope: 'thread', chatType: 'group', larkThreadId: 'omt_' + sessionId,
      rootMessageId: 'om_' + sessionId, ...overrides,
    });
    const invoke = (deps: CommandHandlerDeps, overrides: Partial<LarkMessage> = {}) =>
      handleCommand('/connections', ROOT_ID, makeLarkMessage('/connections', {
        senderId: 'ou_owner', chatType: 'p2p', ...overrides,
      }), deps, LARK_APP_ID);

    it('lists only this bot’s shared connections in an unbound owner DM, linking to the exact scheduled topic', async () => {
      const deps = makeDeps();
      const live = share('live', { larkThreadId: 'omt_old' });
      vi.mocked(getMessageThreadId).mockImplementationOnce(async (_app, root) => root === 'om_live' ? 'omt_live' : null)
        .mockImplementationOnce(async (_app, root) => root === 'om_live' ? 'omt_live' : null);
      deps.activeSessions.set('group', makeDaemonSession({ session: live }));
      deps.activeSessions.set('normal', makeDaemonSession({ session: makeSession({ sessionId: 'normal' }) }));
      deps.activeSessions.set('another', makeDaemonSession({ larkAppId: 'other', session: share('foreign') }));
      vi.mocked(sessionStore.listSessionsStrict).mockReturnValueOnce([
        live, share('disk-only'), share('closed', { status: 'closed' }), share('other', { larkAppId: 'other' }),
        share('normal'), makeSession({ sessionId: 'local', larkAppId: LARK_APP_ID }),
      ]);
      vi.mocked(scheduler.getRuntimeTasksStrict).mockReturnValueOnce([
        { enabled: true, chatId: CHAT_ID, rootMessageId: 'om_live', executionPosition: 'topic' },
        { enabled: false, chatId: CHAT_ID, rootMessageId: 'om_disk-only', executionPosition: 'topic' },
        { enabled: true, chatId: CHAT_ID, rootMessageId: 'om_disk-only', executionPosition: 'new-topic' },
      ] as any);
      vi.mocked(getChatNameAndMode)
        .mockResolvedValueOnce({ name: 'Dining', mode: 'group' })
        .mockResolvedValueOnce({ name: 'Dining', mode: 'group' });
      await invoke(deps);
      expect(deps.sessionReply).toHaveBeenCalledTimes(1);
      const [root, body, kind] = vi.mocked(deps.sessionReply).mock.calls[0];
      expect([root, kind]).toEqual([ROOT_ID, 'interactive']);
      const card = JSON.parse(body);
      expect(card.config.enable_forward).toBe(false);
      const rows = card.elements.filter((r: any) => r.extra);
      expect(rows).toHaveLength(2);
      const active = rows.find((r: any) => r.text.content.includes('Codex App live'));
      const persisted = rows.find((r: any) => r.text.content.includes('Codex App disk-only'));
      expect(active.text.content).toContain('Dining');
      expect(active.text.content).not.toContain(t('cmd.connections.unrestored', undefined, 'zh'));
      expect(persisted.text.content).toContain(t('cmd.connections.unrestored', undefined, 'zh'));
      expect(card.elements.at(-1).elements[0].content).toBe(t('cmd.connections.hint', undefined, 'zh'));
      expect(active.text.content).toContain(t('cmd.connections.scheduled', undefined, 'zh'));
      expect(persisted.text.content).not.toContain(t('cmd.connections.scheduled', undefined, 'zh'));
      expect(new URL(active.extra.multi_url.url).searchParams.get('open_thread_id')).toBe('omt_live');
      expect(active.extra.value).toBeUndefined();
      expect(body).not.toContain('/test.sock');
      expect(getMessageThreadId).toHaveBeenCalledWith(LARK_APP_ID, 'om_live');
      expect(body).not.toContain('omt_old');
      expect(closeSession).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(deps.activeSessions.size).toBe(3);
    });

    it.each([{ senderId: 'ou_admin' }, { senderType: 'app' as const }, { chatType: 'group' as const }])(
      'keeps cross-chat results private for %j', async overrides => {
        const deps = makeDeps();
        await invoke(deps, overrides);
        expect(sessionStore.listSessionsStrict).not.toHaveBeenCalled();
        expect(deps.sessionReply).toHaveBeenCalledTimes(1);
      },
    );

    it('denies unresolved owners and bot peers even when the sender looks like a user', async () => {
      vi.mocked(getStrictOwnerOpenId).mockReturnValueOnce(undefined);
      await invoke(makeDeps());
      vi.mocked(isKnownPeerBot).mockReturnValueOnce(true);
      await invoke(makeDeps());
      expect(sessionStore.listSessionsStrict).not.toHaveBeenCalled();
    });

    it('checks owner first and rejects primary without reading replica-local sessions or tasks', async () => {
      const deps = makeDeps();
      vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
      try {
        await invoke(deps, { senderId: 'ou_admin' });
        await invoke(deps);
        const replies = vi.mocked(deps.sessionReply).mock.calls;
        expect(replies.map(([, text]) => text)).toEqual([
          t('cmd.connections.denied', undefined, 'zh'),
          t('cmd.connections.primary_unsupported', undefined, 'zh'),
        ]);
        expect(sessionStore.listSessionsStrict).not.toHaveBeenCalled();
        expect(scheduler.getRuntimeTasksStrict).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('shows legacy records in the bot store as read-only, never a foreign record or a detach hint', async () => {
      const deps = makeDeps();
      vi.mocked(sessionStore.listSessionsStrict).mockReturnValueOnce([
        share('legacy', { larkAppId: undefined, rootMessageId: undefined, larkThreadId: undefined }),
        share('foreign', { larkAppId: 'other' }),
      ]);
      await invoke(deps);
      const card = JSON.parse(vi.mocked(deps.sessionReply).mock.calls[0][1]);
      expect(card.elements).toHaveLength(2);
      const [row, note] = card.elements;
      expect(row.text.content).toContain('Codex App legacy');
      expect(row.text.content).toContain(t('cmd.connections.unrestored', undefined, 'zh'));
      expect(note.elements[0].content).toBe(t('cmd.connections.read_only', undefined, 'zh'));
      expect(JSON.stringify(card)).not.toContain('/detach');
      expect(getMessageThreadId).not.toHaveBeenCalled();
      expect(closeSession).not.toHaveBeenCalled();
    });

    it.each(['rejected', 'empty', 'invalid'])('never uses the old topic after a relay if lookup is %s', async failure => {
      const deps = makeDeps();
      deps.activeSessions.set('moved', makeDaemonSession({
        session: share('moved', { rootMessageId: 'om_new', larkThreadId: 'omt_old' }),
      }));
      if (failure === 'rejected') vi.mocked(getMessageThreadId).mockRejectedValueOnce(new Error('offline'));
      else vi.mocked(getMessageThreadId).mockResolvedValueOnce(failure === 'empty' ? null : 'om_invalid');
      await invoke(deps);
      expect(getMessageThreadId).toHaveBeenCalledWith(LARK_APP_ID, 'om_new');
      const body = vi.mocked(deps.sessionReply).mock.calls[0][1];
      expect(body).not.toContain('omt_old');
      const link = new URL(JSON.parse(body).elements[0].extra.multi_url.url);
      expect(link.pathname).toBe('/client/chat/open');
      expect(link.searchParams.get('openChatId')).toBe(CHAT_ID);
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
    });

    it('warns on every page and keeps connection links when the schedule inventory is unreadable', async () => {
      const deps = makeDeps();
      vi.mocked(sessionStore.listSessionsStrict).mockReturnValueOnce(
        Array.from({ length: 9 }, (_, i) => share('row' + i, { scope: 'chat', chatType: 'p2p' })),
      );
      vi.mocked(scheduler.getRuntimeTasksStrict).mockImplementationOnce(() => { throw new Error('private-path'); });
      await invoke(deps);
      const cards = vi.mocked(deps.sessionReply).mock.calls.map(([, body]) => body);
      expect(cards).toHaveLength(2);
      for (const card of cards) {
        expect(card).toContain(t('cmd.connections.schedule_unknown', undefined, 'zh'));
        expect(card).toContain(t('cmd.connections.unrestored', undefined, 'zh'));
        expect(card).toContain('/client/chat/open');
        expect(card).not.toContain('private-path');
      }
      expect(closeSession).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
    });

    it('distinguishes an empty list from a failed inventory read', async () => {
      const deps = makeDeps();
      await invoke(deps);
      vi.mocked(sessionStore.listSessionsStrict).mockImplementationOnce(() => { throw new Error('db'); });
      await invoke(deps);
      expect(vi.mocked(deps.sessionReply).mock.calls[0][1]).toBe(t('cmd.connections.empty', undefined, 'zh'));
      expect(vi.mocked(deps.sessionReply).mock.calls[1][1]).toBe(t('cmd.connections.unavailable', undefined, 'zh'));
    });

    it('keeps a manual /detach scoped to the original selected topic', async () => {
      const chosen = share('chosen');
      const dm = makeDeps();
      dm.activeSessions.set('chosen', makeDaemonSession({ session: chosen, worker: null }));
      await invoke(dm);
      const card = JSON.parse(vi.mocked(dm.sessionReply).mock.calls[0][1]);
      expect(card.elements[0].text.content).not.toContain(t('cmd.connections.unrestored', undefined, 'zh'));
      expect(card.elements[1].elements[0].content).toBe(t('cmd.connections.hint', undefined, 'zh'));
      expect(closeSession).not.toHaveBeenCalled();
      const deps = makeDeps(makeDaemonSession({ session: chosen, worker: null }));
      const other = makeDaemonSession({ session: share('other-topic') });
      deps.activeSessions.set('other-topic', other);
      await handleCommand('/detach', ROOT_ID, makeLarkMessage('/detach'), deps, LARK_APP_ID);
      expect(closeSession).toHaveBeenCalledTimes(1);
      expect(closeSession).toHaveBeenCalledWith('chosen');
      expect(deps.activeSessions.get('other-topic')).toBe(other);
    });

    it('uses chat links for flat DMs and missing thread IDs, and splits long lists without dropping rows', async () => {
      const deps = makeDeps();
      vi.mocked(sessionStore.listSessionsStrict).mockReturnValueOnce([
        share('unknown', { larkThreadId: 'om_not_a_thread' }),
        ...Array.from({ length: 8 }, (_, n) => share('dm' + n, { chatType: 'p2p', scope: 'chat' })),
      ]);
      vi.mocked(getChatNameAndMode).mockRejectedValueOnce(new Error('unavailable'));
      vi.mocked(getMessageThreadId).mockRejectedValueOnce(new Error('unavailable'));
      await invoke(deps);
      const cards = vi.mocked(deps.sessionReply).mock.calls.map(([, body]) => JSON.parse(body));
      expect(cards).toHaveLength(2);
      const rows = cards.flatMap(card => card.elements.filter((r: any) => r.extra));
      expect(rows).toHaveLength(9);
      expect(rows.every(row => new URL(row.extra.multi_url.url).pathname === '/client/chat/open')).toBe(true);
      expect(getMessageThreadId).toHaveBeenCalledTimes(1);
      expect(closeSession).not.toHaveBeenCalled();
    });
  });

  describe('/close', () => {
    it.each([
      { outcome: 'removed', enabled: true },
      { outcome: 'removed', enabled: false },
      { outcome: 'removal failed', enabled: true },
      { outcome: 'sibling refused', enabled: true },
    ])('formats the /close wt $outcome receipt with path privacy $enabled', async ({ outcome, enabled }) => {
      onTestFinished(setHideLocalAddressesResolver(() => enabled));
      const ds = makeDaemonSession({ scope: 'thread', workingDir: receiptDir });
      const deps = makeDeps(ds);
      const siblingIds = outcome === 'sibling refused' ? ['sibling-privacy'] : [];
      const mainDir = '/srv/work/Main ErrorSuffix';
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce(mainDir);
      if (siblingIds.length > 0) {
        vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict).mockReturnValueOnce([
          makeSession({ sessionId: siblingIds[0], larkAppId: LARK_APP_ID, workingDir: receiptDir }),
        ]);
        vi.mocked(closeSession)
          .mockResolvedValueOnce({ ok: true, outcome: 'closed', alreadyClosed: false, known: true })
          .mockResolvedValueOnce({ ok: false, alreadyClosed: false, error: 'remote_close_failed', retryable: true });
      } else if (outcome === 'removal failed') {
        vi.mocked(removeRepoWorktree).mockRejectedValueOnce(new Error(`EBUSY while removing from ${mainDir}`));
      }
      const state = closeWorktreeState(ds.session.sessionId, siblingIds, 'clean-state', 'ou_sender', receiptDir);

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${state}`), deps, LARK_APP_ID);

      const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)![1];
      expectReceiptPath(reply, enabled);
      if (outcome === 'removal failed') {
        expect(reply).toContain('EBUSY');
        expect(reply).not.toContain('ErrorSuffix');
        expect(putWorktreeCleanupJob).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
          worktreeDir: receiptDir, error: expect.stringContaining(mainDir),
        }));
      }
    });

    it.each([
      ['same thread, old card frozen', 'thread', ROOT_ID, true, 'text'],
      ['same thread, old card withdrawn', 'thread', ROOT_ID, false, 'interactive'],
      ['the old card lives in another thread', 'thread', 'om_other', true, 'interactive'],
      ['old card predates routing keys', 'thread', undefined, true, 'interactive'],
      ['continuous group session', 'chat', ROOT_ID, true, 'interactive'],
    ] as const)('confirms at the command location: %s', async (_case, scope, oldRoot, delivered, type) => {
      const ds = makeDaemonSession({ scope, streamCardId: 'om_old',
        streamCardReplyTargetKey: oldRoot ? `thread:${oldRoot}` : undefined });
      const deps = makeDeps(ds);
      vi.mocked(closeSession).mockImplementationOnce(async (_id, options) => {
        options?.onClosedCardQueued?.(Promise.resolve(delivered), ds.streamCardReplyTargetKey);
        return { ok: true, outcome: 'closed', alreadyClosed: false, known: true };
      });
      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);
      if (type === 'text') {
        expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, '🛑 会话已关闭', 'text', LARK_APP_ID, 'msg_001');
        expect(deliverEphemeralOrReply).not.toHaveBeenCalled();
      } else {
        expect(deliverEphemeralOrReply).toHaveBeenCalledOnce();
      }
    });

    it('keeps resume available at the command if the old card is still unconfirmed at the deadline', async () => {
      vi.useFakeTimers();
      try {
        const ds = makeDaemonSession({ scope: 'thread', streamCardId: 'om_old', streamCardReplyTargetKey: `thread:${ROOT_ID}` });
        const deps = makeDeps(ds);
        let confirm!: (success: boolean) => void;
        vi.mocked(closeSession).mockImplementationOnce(async (_id, options) => {
          options?.onClosedCardQueued?.(new Promise(resolve => { confirm = resolve; }), ds.streamCardReplyTargetKey);
          return { ok: true, outcome: 'closed', alreadyClosed: false, known: true };
        });
        const closing = handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);
        await vi.advanceTimersByTimeAsync(0);
        expect(deps.sessionReply).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_500);
        await closing;
        expect(deliverEphemeralOrReply).toHaveBeenCalledOnce();
        confirm(true);
        await vi.advanceTimersByTimeAsync(0);
        expect(deps.sessionReply).toHaveBeenCalledTimes(1);
      } finally { vi.useRealTimers(); }
    });

    it.each(['/close', '/close wt', '/close wt --yes --state=unsafe'])('%s fails closed in durable primary before local close or worktree cleanup', async content => {
      process.env.BOTMUX_COORDINATION_MODE = 'primary';
      try {
        const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
        ds.session.workingDir = '/home/testuser/project-wt-task';
        const deps = makeDeps(ds);

        await handleCommand('/close', ROOT_ID, makeLarkMessage(content), deps, LARK_APP_ID);

        expect(closeWorkerPoolSession).not.toHaveBeenCalled();
        expect(removeRepoWorktree).not.toHaveBeenCalled();
        expect(teardownAuthoritativePersistentBackingBeforeClose).not.toHaveBeenCalled();
        expect(deps.sessionReply).toHaveBeenCalledWith(
          ROOT_ID,
          expect.stringContaining('已拒绝本地关闭'),
          undefined,
          LARK_APP_ID,
          'msg_001',
        );
      } finally {
        delete process.env.BOTMUX_COORDINATION_MODE;
      }
    });

    it('updates the group tag only after clean close and does not wait to deliver the close card', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      let release!: (value: Awaited<ReturnType<typeof tagClosedSessionGroup>>) => void;
      vi.mocked(tagClosedSessionGroup).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);
      expect(tagClosedSessionGroup).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, ds.session.sessionId);
      expect(vi.mocked(closeSession).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(tagClosedSessionGroup).mock.invocationCallOrder[0]);
      expect(deliverEphemeralOrReply).toHaveBeenCalled();
      release({ status: 'failed' });
      await vi.waitFor(() => expect(vi.mocked(deps.sessionReply).mock.calls.some(call =>
        typeof call[1] === 'string' && call[1].includes('标签切换未完成'))).toBe(true));
      expect(deps.activeSessions.size).toBe(0);
    });

    it('does not migrate tags when close fails or leaves a residual', async () => {
      vi.mocked(closeSession).mockResolvedValueOnce({ ok: false, error: 'unproven' } as never);
      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), makeDeps(makeDaemonSession()), LARK_APP_ID);
      expect(tagClosedSessionGroup).not.toHaveBeenCalled();
      vi.mocked(closeSession).mockResolvedValueOnce({
        ok: true, outcome: 'closed_with_residual', alreadyClosed: false, known: true,
        residual: { reason: 'local_subtree_boundary_unproven' },
      } as never);
      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), makeDeps(makeDaemonSession()), LARK_APP_ID);
      expect(tagClosedSessionGroup).not.toHaveBeenCalled();
    });

    it('treats an existing App Server adopt as a BotMux-only disconnect', async () => {
      const ds = makeDaemonSession({
        session: makeSession({
          cliId: 'codex' as any,
          cliSessionId: '019e-existing-app-server-thread',
          existingAppServerEndpoint: 'unix:///home/testuser/.codex/app-server-control/app-server-control.sock',
        }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith('sess-001');
      expect(killWorker).not.toHaveBeenCalled();
      expect(sessionStore.closeSession).not.toHaveBeenCalled();
      expect(deliverEphemeralOrReply).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('App Server 和 Codex App 会话仍在运行'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('does not report a shared App Server disconnect as complete when close leaves a residual', async () => {
      const ds = makeDaemonSession({
        session: makeSession({
          cliId: 'codex' as any,
          cliSessionId: '019e-existing-app-server-thread',
          existingAppServerEndpoint: 'unix:///home/testuser/.codex/app-server-control/app-server-control.sock',
        }),
      });
      const deps = makeDeps(ds);
      vi.mocked(closeSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'local_subtree_boundary_unproven' },
        alreadyClosed: false,
        known: true,
      } as never);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith('sess-001');
      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain('未能确认完全断开');
      expect(reply).not.toContain('App Server 和 Codex App 会话仍在运行');
    });

    it.each([
      {
        command: '/detach',
        close: {
          ok: true,
          outcome: 'closed',
          alreadyClosed: false,
          known: true,
        },
        expected: 'App Server 和 Codex App 会话仍在运行',
      },
      {
        command: '/detach',
        close: {
          ok: false,
          alreadyClosed: false,
          error: 'remote_close_unproven',
          retryable: true,
        },
        expected: '未能安全断开',
      },
      {
        command: '/disconnect',
        close: {
          ok: true,
          outcome: 'closed_with_residual',
          residual: { reason: 'local_subtree_boundary_unproven' },
          alreadyClosed: false,
          known: true,
        },
        expected: '未能确认完全断开',
      },
    ])('maps shared $command close outcomes without claiming an unverified detach', async ({ command, close, expected }) => {
      const ds = makeDaemonSession({
        session: makeSession({
          cliId: 'codex' as any,
          cliSessionId: '019e-existing-app-server-thread',
          existingAppServerEndpoint: 'unix:///home/testuser/.codex/app-server-control/app-server-control.sock',
        }),
      });
      const deps = makeDeps(ds);
      vi.mocked(closeSession).mockResolvedValueOnce(close as never);

      await handleCommand(command, ROOT_ID, makeLarkMessage(command), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith('sess-001');
      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain(expected);
      if ((close as { outcome?: string }).outcome !== 'closed') {
        expect(reply).not.toContain('App Server 和 Codex App 会话仍在运行');
      }
    });

    it.each(['/detach', '/disconnect'])('%s fails closed in durable primary before closing an adopted worker', async command => {
      process.env.BOTMUX_COORDINATION_MODE = 'primary';
      try {
        const ds = makeDaemonSession({
          session: makeSession({
            cliId: 'codex' as any,
            cliSessionId: '019e-existing-app-server-thread',
            existingAppServerEndpoint: 'unix:///home/testuser/.codex/app-server-control/app-server-control.sock',
          }),
        });
        const deps = makeDeps(ds);

        await handleCommand(command, ROOT_ID, makeLarkMessage(command), deps, LARK_APP_ID);

        expect(closeWorkerPoolSession).not.toHaveBeenCalled();
        expect(deps.sessionReply).toHaveBeenCalledWith(
          ROOT_ID,
          expect.stringContaining('本次未修改会话状态'),
          undefined,
          LARK_APP_ID,
          'msg_001',
        );
      } finally {
        delete process.env.BOTMUX_COORDINATION_MODE;
      }
    });

    it('closes through the authoritative worker-pool lifecycle and removes the session', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      const events: DashboardEvent[] = [];
      const unsubscribe = dashboardEventBus.subscribe(event => events.push(event));

      try {
        await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);
      } finally {
        unsubscribe();
      }

      expect(closeSession).toHaveBeenCalledWith('sess-001', expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      // The command must not bypass closeSession's verified ZMX teardown by
      // mutating worker/store state directly.
      expect(killWorker).not.toHaveBeenCalled();
      expect(sessionStore.closeSession).not.toHaveBeenCalled();
      expect(deps.activeSessions.has(sessionKey(ROOT_ID, LARK_APP_ID))).toBe(false);
      expect(events).toContainEqual({
        type: 'session.update',
        body: {
          sessionId: 'sess-001',
          patch: expect.objectContaining({
            status: 'closed',
            previewUserText: null,
            previewBotText: null,
            previewUserFullText: null,
            previewBotFullText: null,
            previewUserAt: null,
            previewBotAt: null,
            previewBotState: null,
          }),
        },
      });
      // The「会话已关闭」card is delivered「仅自己可见」-first: it routes through
      // deliverEphemeralOrReply targeting the user who ran /close (message.senderId),
      // so plain groups get an ephemeral (visible-to-you) card and topic groups
      // (ephemeral unsupported → 18053) fall back to the normal visible reply.
      expect(deliverEphemeralOrReply).toHaveBeenCalledWith(
        ds,
        'ou_sender',
        expect.stringContaining('会话已关闭'),
        'interactive',
        expect.any(Function),
        undefined,
      );
      // /close now replies with an interactive card carrying a Resume button
      // and a copyable `botmux resume <id>` command — assert on the card shape
      // rather than the legacy plain text. (Here via the visible-reply fallback.)
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('会话已关闭'),
        'interactive',
        LARK_APP_ID,
        'msg_001',
      );
      const replyArgs = (deps.sessionReply as any).mock.calls[0];
      const cardJson = replyArgs[1] as string;
      expect(cardJson).toContain('botmux resume');
      expect(cardJson).toContain('"action":"resume"');
    });



    it('continues sibling and worktree cleanup when the closed-session card delivery fails', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(deliverEphemeralOrReply).mockRejectedValueOnce(new Error('card delivery unavailable'));

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId)}`), deps, LARK_APP_ID);

      expect(removeRepoWorktree).toHaveBeenCalledWith('/home/testuser/project', '/home/testuser/project-wt-task');
    });

    it('persists a retry job when final worktree removal fails', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(removeRepoWorktree).mockRejectedValueOnce(new Error('worktree busy'));

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId)}`), deps, LARK_APP_ID);

      expect(withWorktreeTargetLock).toHaveBeenCalledWith('/home/testuser/project-wt-task', expect.any(Function));
      expect(putWorktreeCleanupJob).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        larkAppId: LARK_APP_ID,
        worktreeMain: '/home/testuser/project',
        worktreeDir: '/home/testuser/project-wt-task',
        error: 'worktree busy',
      }));
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('/cleanup-wt cleanup-123');
    });

    it('does not persist a cleanup job when removal succeeded but its success reply fails', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(deps.sessionReply).mockImplementation(async (_root, content) => {
        if (String(content).includes('额外关闭 0 个同 worktree 会话')) throw new Error('reply unavailable');
      });

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId)}`), deps, LARK_APP_ID);

      expect(removeRepoWorktree).toHaveBeenCalledWith('/home/testuser/project', '/home/testuser/project-wt-task');
      expect(putWorktreeCleanupJob).not.toHaveBeenCalled();
    });

    it('does not report a retained retry job when cleanup succeeded but its success reply fails', async () => {
      const deps = makeDeps(undefined);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(getWorktreeCleanupJob).mockReturnValueOnce({
        id: 'cleanup-123', larkAppId: LARK_APP_ID,
        worktreeMain: '/home/testuser/project', worktreeDir: '/home/testuser/project-wt-task',
        safetyFingerprint: 'clean-state', error: 'busy', createdAt: 1, updatedAt: 1,
      });
      vi.mocked(deps.sessionReply).mockImplementation(async (_root, content) => {
        if (String(content).includes('已重试并移除 worktree')) throw new Error('reply unavailable');
      });

      await handleCommand('/cleanup-wt', ROOT_ID, makeLarkMessage('/cleanup-wt cleanup-123'), deps, LARK_APP_ID);

      expect(removeRepoWorktree).toHaveBeenCalled();
      expect(deleteWorktreeCleanupJob).toHaveBeenCalled();
      expect(vi.mocked(deps.sessionReply).mock.calls.map(call => String(call[1])).join('\n'))
        .not.toContain('任务已保留');
    });

    it.each([false, true])('formats /cleanup-wt host diagnostics with path privacy %s', async enabled => {
      onTestFinished(setHideLocalAddressesResolver(() => enabled));
      const previousDataDir = config.session.dataDir;
      config.session.dataDir = '/srv/jobs/Store StoreSuffix';
      onTestFinished(() => { config.session.dataDir = previousDataDir; });
      const storeLock = `${config.session.dataDir}/worktree-cleanup-jobs.json.lock`;
      const main = '/srv/work/Main MainSuffix';
      const attached = '/srv/extra/Attachment ErrSuffix';
      const errorPaths = [main, receiptDir, attached, storeLock];
      vi.mocked(getWorktreeCleanupJob)
        .mockImplementationOnce(() => { throw new Error(`EACCES at ${storeLock}`); })
        .mockReturnValueOnce({ id: 'cleanup-123', larkAppId: LARK_APP_ID, worktreeMain: main, worktreeDir: receiptDir,
          safetyFingerprint: 'clean-state', error: 'busy', createdAt: 1, updatedAt: 1 });
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce(main);
      vi.mocked(removeRepoWorktree).mockRejectedValueOnce(Object.assign(
        new Error(`EBUSY at ${errorPaths.join(' and ')}`), { worktreePaths: [attached] },
      ));
      const message = makeLarkMessage('/cleanup-wt cleanup-123', { chatType: 'group' });
      const deps = makeDeps();
      await handleCommand('/cleanup-wt', ROOT_ID, message, deps, LARK_APP_ID);
      await handleCommand('/cleanup-wt', ROOT_ID, message, deps, LARK_APP_ID);
      for (const [index, paths] of [[0, [storeLock]], [1, errorPaths]] as const) {
        const reply = vi.mocked(deps.sessionReply).mock.calls[index]![1];
        expect(reply).toContain(index === 0 ? 'EACCES' : 'EBUSY');
        for (const path of paths) {
          if (enabled) {
            expect(reply).not.toContain(path);
            expect(reply).not.toContain(path.split(' ')[1]);
          } else expect(reply).toContain(path);
        }
        if (enabled) expect(reply).toContain(t('card.local_address.internal_file', undefined, 'zh'));
      }
    });

    it('hides the /cleanup-wt path when the job store is unreadable', async () => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      const file = '/srv/cleanup/worktree-cleanup-jobs.json';
      vi.mocked(getWorktreeCleanupJob).mockImplementationOnce(() => { throw new Error(`EACCES at ${file}`); });
      const deps = makeDeps();

      await handleCommand('/cleanup-wt', ROOT_ID, makeLarkMessage('/cleanup-wt cleanup-123', { chatType: 'group' }), deps, LARK_APP_ID);

      const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)![1];
      expect(reply).toContain('EACCES');
      expect(reply).not.toContain(file);
      expect(reply).toContain(t('card.local_address.internal_file', undefined, 'zh'));
      expect(removeRepoWorktree).not.toHaveBeenCalled();
    });

    it.each(['removed', 'failed'] as const)('hides the /cleanup-wt %s receipt path without an active session', async outcome => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      const deps = makeDeps();
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      const mainDir = '/srv/work/Main ErrorSuffix';
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce(mainDir);
      vi.mocked(getWorktreeCleanupJob).mockReturnValueOnce({
        id: 'cleanup-123', larkAppId: LARK_APP_ID, worktreeMain: mainDir, worktreeDir: receiptDir,
        safetyFingerprint: 'clean-state', error: 'busy', createdAt: 1, updatedAt: 1,
      });
      if (outcome === 'failed') vi.mocked(removeRepoWorktree).mockRejectedValueOnce(new Error(`EBUSY at ${receiptDir}`));

      await handleCommand('/cleanup-wt', ROOT_ID, makeLarkMessage('/cleanup-wt cleanup-123', { chatType: 'group' }), deps, LARK_APP_ID);

      expectReceiptPath(vi.mocked(deps.sessionReply).mock.calls.at(-1)![1], true);
      expect(removeRepoWorktree).toHaveBeenCalledWith(mainDir, receiptDir);
    });

    it('retries a durable cleanup job without an active session', async () => {
      const deps = makeDeps(undefined);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(getWorktreeCleanupJob).mockReturnValueOnce({
        id: 'cleanup-123', larkAppId: LARK_APP_ID,
        worktreeMain: '/home/testuser/project', worktreeDir: '/home/testuser/project-wt-task',
        safetyFingerprint: 'clean-state', error: 'busy', createdAt: 1, updatedAt: 1,
      });

      await handleCommand('/cleanup-wt', ROOT_ID, makeLarkMessage('/cleanup-wt cleanup-123'), deps, LARK_APP_ID);

      expect(withWorktreeTargetLock).toHaveBeenCalledWith('/home/testuser/project-wt-task', expect.any(Function));
      expect(removeRepoWorktree).toHaveBeenCalledWith('/home/testuser/project', '/home/testuser/project-wt-task');
      expect(deleteWorktreeCleanupJob).toHaveBeenCalledWith(expect.any(String), 'cleanup-123');
    });

    it('`/close wt` closes the session and removes a linked worktree', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId)}`), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith(ds.session.sessionId, expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      expect(removeRepoWorktree).toHaveBeenCalledWith('/home/testuser/project', '/home/testuser/project-wt-task');
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('额外关闭 0 个同 worktree 会话');
    });



    it('`/close wt` fails closed when the cross-store inventory is unavailable', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict)
        .mockImplementationOnce(() => { throw new Error('inventory unavailable'); });

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt --yes'), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('inventory unavailable');
    });

    it('binds worktree confirmation state to the requesting operator', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValue(true);
      vi.mocked(mainWorktreeFor).mockResolvedValue('/home/testuser/project');
      const state = closeWorktreeState(ds.session.sessionId, [], 'clean-state', 'ou_requester');

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${state}`, {
        senderId: 'ou_other_operator',
      }), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      expect(vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n'))
        .toContain('状态在确认卡生成后发生变化');
    });

    it.each([false, true])('formats the /close wt confirmation card with path privacy %s without changing the callback', async enabled => {
      onTestFinished(setHideLocalAddressesResolver(() => enabled));
      const ds = makeDaemonSession({ scope: 'thread', workingDir: receiptDir });
      // The task column shows what the user typed; it is user content, not a host receipt value.
      ds.session.lastUserPrompt = 'review /srv/notes/user-notes.md';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt'), deps, LARK_APP_ID);
      const [, body, type] = vi.mocked(deps.sessionReply).mock.calls[0]!;
      expect(type).toBe('interactive');
      expectReceiptPath(body, enabled);
      expect(body).toContain('/srv/notes/user-notes.md');
      const values: Array<Record<string, unknown>> = [];
      JSON.parse(body, (key, v) => { if (key === 'value' && v?.action === 'close_worktree_confirm') values.push(v); return v; });
      expect(values).toHaveLength(1);
      expect(values[0]).toEqual({
        action: 'close_worktree_confirm', root_id: ROOT_ID, session_id: ds.session.sessionId,
        invoker_open_id: 'ou_sender', confirmation_state: closeWorktreeState(ds.session.sessionId, [], 'clean-state', 'ou_sender', receiptDir),
      });
      expect(removeRepoWorktree).not.toHaveBeenCalled();
    });

    it('redacts the /close wt inventory-read failure reason in a group', async () => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      const dbPath = '/srv/db/session-store/sessions.sqlite';
      const ds = makeDaemonSession({ scope: 'thread', workingDir: receiptDir });
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict)
        .mockImplementationOnce(() => { throw new Error(`load failure at ${dbPath}`); });
      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt'), deps, LARK_APP_ID);
      const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)![1] as string;
      expect(reply).toContain('无法完整读取');
      expect(reply).toContain('load failure');
      expect(reply).not.toContain(dbPath);
      expect(reply).not.toContain('/srv/db/session-store');
      expect(reply).toContain(t('card.local_address.internal_file', undefined, 'zh'));
    });

    it('`/close wt` asks for confirmation when other sessions share the worktree', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict).mockReturnValueOnce([
        ds.session,
        { ...makeSession({ sessionId: 'sibling-1', larkAppId: LARK_APP_ID }), workingDir: '/home/testuser/project-wt-task' } as any,
      ]);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt'), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('确认关闭话题并删除 worktree'),
        'interactive',
        LARK_APP_ID,
        'msg_001',
      );
      const confirmCard = vi.mocked(deps.sessionReply).mock.calls
        .map(c => c[1])
        .find((content): content is string => typeof content === 'string' && content.includes('"tag":"table"'));
      expect(confirmCard).toBeTruthy();
      const parsedConfirmCard = JSON.parse(confirmCard as string);
      expect(parsedConfirmCard.schema).toBe('2.0');
      expect(parsedConfirmCard.body.elements.some((e: any) => e.tag === 'action')).toBe(false);
      const confirmButton = parsedConfirmCard.body.elements
        .find((e: any) => e.tag === 'column_set')?.columns?.[0]?.elements?.[0];
      expect(confirmButton).toMatchObject({
        tag: 'button',
        type: 'danger',
        behaviors: [{
          type: 'callback',
          value: {
            action: 'close_worktree_confirm',
            root_id: ROOT_ID,
            session_id: ds.session.sessionId,
            invoker_open_id: 'ou_sender',
          },
        }],
      });
      expect(confirmButton.behaviors[0].value.confirmation_state).toMatch(/^[a-f0-9]{64}$/);
      const confirmTable = parsedConfirmCard.body.elements
        .find((e: any) => e.tag === 'table');
      expect(confirmTable.row_height).toBe('auto');
      expect(confirmTable.row_max_height).toBe('300px');
    });

    it('`/close wt --yes` without a confirmation state never deletes even a clean worktree', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt --yes'), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('confirmation_state'),
        'interactive',
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('`/close wt --yes` refuses to close a cross-bot sibling outside the trusted team', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict).mockReturnValueOnce([
        ds.session,
        { ...makeSession({ sessionId: 'sibling-remote', larkAppId: 'app-2' }), workingDir: '/home/testuser/project-wt-task' } as any,
      ]);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt --yes'), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('不属于可信团队');
    });

    it('`/close wt --yes` allows a trusted-team cross-bot sibling', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict).mockReturnValueOnce([
        ds.session,
        { ...makeSession({ sessionId: 'sibling-remote', larkAppId: 'app-2' }), workingDir: '/home/testuser/project-wt-task' } as any,
      ]);
      vi.mocked(getBotUnionId).mockReturnValueOnce('on_team_bot');
      vi.mocked(isTeamBot).mockReturnValueOnce(true);
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReturnValueOnce({ larkAppId: 'app-2', ipcPort: 9999 });
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, outcome: 'closed' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })));

      try {
        await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId, ['sibling-remote'])}`), deps, LARK_APP_ID);
      } finally {
        vi.unstubAllGlobals();
      }

      expect(isPlatformTeamBotTrustedForReceiver).not.toHaveBeenCalled();
      expect(removeRepoWorktree).toHaveBeenCalledWith('/home/testuser/project', '/home/testuser/project-wt-task');
    });

    it('`/close wt --yes` judges a platform-roster sibling against THIS bot (same team / same machine)', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict).mockReturnValueOnce([
        ds.session,
        { ...makeSession({ sessionId: 'sibling-remote', larkAppId: 'app-2' }), workingDir: '/home/testuser/project-wt-task' } as any,
      ]);
      vi.mocked(getBotUnionId).mockReturnValueOnce('on_platform_bot');
      vi.mocked(isPlatformTeamBotTrustedForReceiver).mockReturnValueOnce(false);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt --yes'), deps, LARK_APP_ID);

      expect(isPlatformTeamBotTrustedForReceiver).toHaveBeenCalledWith(expect.any(String), ds.larkAppId, 'on_platform_bot');
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('不属于可信团队');
    });

    it('`/close wt --yes` closes sibling sessions before removing the shared worktree', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict).mockReturnValueOnce([
        ds.session,
        { ...makeSession({ sessionId: 'sibling-1', larkAppId: LARK_APP_ID }), workingDir: '/home/testuser/project-wt-task' } as any,
      ]);

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId, ['sibling-1'])}`), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith(ds.session.sessionId, expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      expect(closeSession).toHaveBeenCalledWith('sibling-1', expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      expect(removeRepoWorktree).toHaveBeenCalledWith('/home/testuser/project', '/home/testuser/project-wt-task');
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('额外关闭 1 个同 worktree 会话');
    });

    it('rejects a stale worktree confirmation card and returns a fresh card', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(worktreeSafetyStatus).mockResolvedValueOnce({
        dirty: true,
        dirtyCount: 1,
        dirtyFiles: ['src/new-change.ts'],
        uncommittedCount: 1,
        uncommittedFiles: ['src/new-change.ts'],
        ignoredCount: 0,
        ignoredFiles: [],
        ahead: 0,
        unpushedCommits: [],
        fingerprint: 'new-state',
      });

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt --yes --state=stale-state'), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('状态在确认卡生成后发生变化');
      expect(replies).toContain('confirmation_state');
      expect(replies).toContain('src/new-change.ts');
    });

    it('rechecks worktree content after closing writers and refuses changed state', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(worktreeSafetyStatus)
        .mockResolvedValueOnce({
          dirty: false, dirtyCount: 0, dirtyFiles: [],
          uncommittedCount: 0, uncommittedFiles: [], ignoredCount: 0, ignoredFiles: [],
          ahead: 0, unpushedCommits: [], fingerprint: 'clean-state',
        })
        .mockResolvedValueOnce({
          dirty: true, dirtyCount: 1, dirtyFiles: ['src/late.ts'],
          uncommittedCount: 1, uncommittedFiles: ['src/late.ts'], ignoredCount: 0, ignoredFiles: [],
          ahead: 0, unpushedCommits: [], fingerprint: 'changed-state',
        });

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId, [], 'clean-state')}`), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith(ds.session.sessionId, expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      expect(putWorktreeCleanupJob).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        worktreeDir: '/home/testuser/project-wt-task',
        safetyFingerprint: 'changed-state',
      }));
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('关闭会话后 worktree 内容发生变化');
      expect(replies).toContain('/cleanup-wt cleanup-123');
    });

    it('`/close wt --yes` preserves the worktree when a sibling close is refused', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict).mockReturnValueOnce([
        ds.session,
        { ...makeSession({ sessionId: 'sibling-1', larkAppId: LARK_APP_ID }), workingDir: '/home/testuser/project-wt-task' } as any,
      ]);
      vi.mocked(closeSession)
        .mockResolvedValueOnce({ ok: true, outcome: 'closed', alreadyClosed: false, known: true })
        .mockResolvedValueOnce({ ok: false, alreadyClosed: false, error: 'remote_close_failed', retryable: true });

      await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId, ['sibling-1'])}`), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith('sibling-1', expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('其他 1 个会话未能关闭');
      expect(replies).toContain('worktree 未删除');
    });

    it('`/close wt --yes` preserves the worktree when a cross-daemon sibling leaves a residual', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(sessionStore.findActiveSessionsByWorkingDirStrict).mockReturnValueOnce([
        ds.session,
        { ...makeSession({ sessionId: 'sibling-remote', larkAppId: 'app-2' }), workingDir: '/home/testuser/project-wt-task' } as any,
      ]);
      vi.mocked(getBotUnionId).mockReturnValueOnce('on_team_bot');
      vi.mocked(isTeamBot).mockReturnValueOnce(true);
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReturnValueOnce({ larkAppId: 'app-2', ipcPort: 9999 });
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'remote_cancel_unverified', taskId: 'remote-task-1' },
      }), { status: 200, headers: { 'content-type': 'application/json' } })));

      try {
        await handleCommand('/close', ROOT_ID, makeLarkMessage(`/close wt --yes --state=${closeWorktreeState(ds.session.sessionId, ['sibling-remote'])}`), deps, LARK_APP_ID);
      } finally {
        vi.unstubAllGlobals();
      }

      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('其他 1 个会话未能关闭');
      expect(replies).toContain('worktree 未删除');
    });





    it('`/close wt` displays uncommitted and ignored content separately', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project-wt-task' });
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(true);
      vi.mocked(mainWorktreeFor).mockResolvedValueOnce('/home/testuser/project');
      vi.mocked(worktreeSafetyStatus).mockResolvedValueOnce({
        dirty: true,
        dirtyCount: 3,
        dirtyFiles: ['src/a.ts', 'dist/', 'node_modules'],
        uncommittedCount: 1,
        uncommittedFiles: ['src/a.ts'],
        ignoredCount: 2,
        ignoredFiles: ['dist/', 'node_modules'],
        ahead: 2,
        unpushedCommits: ['abc123 fix close wt', 'def456 add tests'],
        fingerprint: 'risky-state',
      });

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt'), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('⚠️ 未提交改动：1 项'),
        'interactive',
        LARK_APP_ID,
        'msg_001',
      );
      expect(replies).toContain('⚠️ Git 已忽略的本地内容：2 项');
      expect(replies).toContain('⚠️ 未 push 提交：2 个');
      expect(replies).toContain('src/a.ts');
      expect(replies).toContain('dist/');
      expect(replies).toContain('node_modules');
      expect(replies).toContain('abc123 fix close wt');
      expect(replies).toContain('未提交改动和 Git 已忽略的本地内容会丢失');
    });

    it('`/close wt` refuses in a top-level chat-scope session', async () => {
      const ds = makeDaemonSession({ scope: 'chat', workingDir: '/home/testuser/project-wt-task' });
      ds.session.scope = 'chat';
      ds.session.workingDir = '/home/testuser/project-wt-task';
      const deps = makeDeps(ds);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt'), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('只用于 `/tw` 创建的子话题');
    });

    it('`/close wt` refuses to delete a normal checkout', async () => {
      const ds = makeDaemonSession({ scope: 'thread', workingDir: '/home/testuser/project' });
      ds.session.workingDir = '/home/testuser/project';
      const deps = makeDeps(ds);
      vi.mocked(isLinkedWorktree).mockResolvedValueOnce(false);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close wt'), deps, LARK_APP_ID);

      expect(closeSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
      expect(replies).toContain('不是 linked worktree');
    });

    it('keeps the active session and reports a visible failure when teardown is refused', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      vi.mocked(closeSession).mockRejectedValueOnce(new Error('ZMX ownership probe unavailable'));

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith('sess-001', expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      expect(deps.activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID))).toBe(ds);
      expect(killWorker).not.toHaveBeenCalled();
      expect(sessionStore.closeSession).not.toHaveBeenCalled();
      expect(deliverEphemeralOrReply).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('会话关闭失败'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
      expect(vi.mocked(deps.sessionReply).mock.calls[0]?.[1]).toContain('ZMX ownership probe unavailable');
    });

    it('reports a refused close instead of claiming the session was closed', async () => {
      // A remote backend that cannot prove its remote session was cancelled
      // RETURNS {ok:false} rather than throwing, and leaves the row active. This
      // path used to only inspect thrown errors, so it announced "已关闭" and sent
      // the closed-session card while the remote session was still running and
      // still holding the injected credential — the exact lie the daemon-side fix
      // exists to remove.
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      vi.mocked(closeSession).mockResolvedValueOnce({
        ok: false,
        alreadyClosed: false,
        error: 'mojo_cancel_failed',
        retryable: true,
        taskId: 'mojo-sid-123',
      } as never);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      expect(closeSession).toHaveBeenCalledWith('sess-001', expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) }));
      // Active record kept so the close is retryable.
      expect(deps.activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID))).toBe(ds);
      // The "session closed" card must NOT be delivered.
      expect(deliverEphemeralOrReply).not.toHaveBeenCalled();
      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain('会话关闭失败');
      expect(reply).toContain('mojo_cancel_failed');
      expect(reply).toContain('mojo-sid-123');
    });

    it('reports a residual instead of a plain closed card', async () => {
      // The row DID close, so this is not a failure — but a remote session was
      // deliberately left running, and the ordinary closed card would say
      // everything is gone.
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      vi.mocked(closeSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'mojo_lineage_quarantined', taskId: 'mojo-parked-9' },
        alreadyClosed: false,
        known: true,
      } as never);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      // No ordinary "closed" card.
      expect(deliverEphemeralOrReply).not.toHaveBeenCalled();
      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain('mojo-parked-9');
      expect(reply).toContain('未被取消');
    });

    it('delivers a legacy close warning through owner DM when the topic reply is suppressed', async () => {
      const ds = makeDaemonSession();
      ds.session.ownerOpenId = 'ou_session_owner';
      const deps = makeDeps(ds);
      deps.sessionReply.mockResolvedValueOnce('');
      vi.mocked(closeSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456' },
        alreadyClosed: false,
        known: true,
      } as never);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      expect(sendUserMessage).toHaveBeenCalledWith(LARK_APP_ID, 'ou_session_owner', expect.any(String), 'text');
      expect(sessionStore.clearLegacyTMatesRetirementNotice).toHaveBeenCalledWith('sess-001', { remoteTaskIds: ['123456'] });
    });

    it('does not turn a legacy close acknowledgement write failure into a command failure', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      deps.sessionReply.mockResolvedValueOnce('om_warning');
      vi.mocked(closeSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456' },
        alreadyClosed: false,
        known: true,
      } as never);
      vi.mocked(sessionStore.clearLegacyTMatesRetirementNotice).mockImplementationOnce(() => {
        throw new Error('store busy');
      });

      await expect(handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID)).resolves.toBeUndefined();
      expect(sessionStore.clearLegacyTMatesRetirementNotice).toHaveBeenCalledWith('sess-001', { remoteTaskIds: ['123456'] });
      expect(sendUserMessage).not.toHaveBeenCalled();
    });

    it('a LOCAL-subtree residual on /close points at the host process, not a phantom remote (round-11 P1-2)', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      vi.mocked(closeSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'local_subtree_boundary_unproven' },
        alreadyClosed: false,
        known: true,
      } as never);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain('本机');       // points at the host subtree
      expect(reply).not.toContain('undefined');
      expect(reply).not.toMatch(/远端会话.*未.*取消/);
    });

    it('does not delete a replacement session that wins the anchor while close awaits cleanup', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      let releaseClose!: (value: CloseSessionResult) => void;
      vi.mocked(closeSession).mockImplementationOnce(() => new Promise(resolve => {
        releaseClose = resolve;
      }));

      const closing = handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);
      await vi.waitFor(() => expect(closeSession).toHaveBeenCalledWith('sess-001', expect.objectContaining({ explicitClose: true, onArchiveError: expect.any(Function) })));

      const replacement = makeDaemonSession();
      replacement.session = {
        ...replacement.session,
        sessionId: 'sess-replacement',
        title: 'replacement',
      };
      deps.activeSessions.set(sessionKey(ROOT_ID, LARK_APP_ID), replacement);
      releaseClose({ ok: true, outcome: 'closed', alreadyClosed: false, known: true });
      await closing;

      expect(deps.activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID))).toBe(replacement);
    });

    it('keeps ttadk non-interactive flags in the closed-card resume command', async () => {
      // A ttadk × Claude bot: the manual resume command on the closed card must
      // carry `-m <model> --skip-check`, else copy-pasting it hits ttadk's model
      // picker. Verifies the /close construction passes { ttadkModel: bot.model }
      // (not just the decorateResumeForWrapper helper in isolation).
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
        botName: 'Claude',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'claude-code' as const,
          wrapperCli: 'ttadk claude',
          model: 'glm-5.1',
          workingDir: '~/projects',
          workingDirs: ['~/projects'],
        },
      })) as any);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      // 6th positional arg to buildSessionClosedCard is the cliResumeCommand.
      const resumeArg = vi.mocked(buildSessionClosedCard).mock.calls[0]?.[5];
      expect(resumeArg).toBe('ttadk claude -m glm-5.1 --skip-check --resume sess-001');
    });

    it('should reply with no-session message when session does not exist', async () => {
      const deps = makeDeps(); // no session

      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      expect(killWorker).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('没有活跃的会话'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });
  });

  // ─── /restart ───────────────────────────────────────────────────────────

  describe('/restart', () => {
    it.each([
      { cliId: 'codex', existingAppServerEndpoint: 'unix:///tmp/codex.sock' },
      { cliId: 'antigravity', sharedServer: { transport: 'agy-connect', serverFile: '/tmp/server', home: '/tmp' } },
    ])('restarts the owned $cliId client', async binding => {
      const ds = makeDaemonSession();
      Object.assign(ds.session, binding, { cliSessionId: 'native-id' });
      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), makeDeps(ds), LARK_APP_ID);
      expect(requestSessionRestart).toHaveBeenCalledWith(ds, expect.objectContaining({ source: 'slash' }), expect.anything());
    });

    it('rejects restart for adopted sessions without creating an attempt', async () => {
      const ds = makeDaemonSession({
        adoptedFrom: { source: 'tmux', target: 'shared-pane' } as any,
      });
      const deps = makeDeps(ds);

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      expect(requestSessionRestart).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('adopt'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('should reject Riff sessions with close-and-recreate guidance', async () => {
      const workerSend = vi.fn();
      const ds = makeDaemonSession({
        worker: { killed: false, send: workerSend } as any,
      });
      ds.session.cliId = 'riff';
      ds.session.backendType = 'riff';
      const deps = makeDeps(ds);

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      expect(workerSend).not.toHaveBeenCalled();
      expect(killWorker).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringMatching(/Riff.*不支持重启.*\/close/),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('should reject Mojo restarts with the same remote guard (round-4 gate)', async () => {
      // Unlike riff (whose worker refuses the IPC), a mojo worker EXECUTES
      // restart — its teardown cancels the remote session and cold-boots a
      // context-less replacement. The riff-only guard made /restart a real
      // remote-destruction entry point for mojo.
      const workerSend = vi.fn();
      const ds = makeDaemonSession({
        worker: { killed: false, send: workerSend } as any,
      });
      ds.session.cliId = 'mojo';
      ds.session.backendType = 'mojo';
      const deps = makeDeps(ds);

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      expect(requestSessionRestart).not.toHaveBeenCalled();
      expect(workerSend).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringMatching(/Mojo.*不支持重启.*\/close/),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('should send restart IPC when worker is alive', async () => {
      const workerSend = vi.fn();
      const ds = makeDaemonSession({
        worker: { killed: false, send: workerSend } as any,
      });
      const deps = makeDeps(ds);

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      expect(requestSessionRestart).toHaveBeenCalledWith(
        ds,
        expect.objectContaining({ source: 'slash' }),
        { allowUnconfirmedActivationReplay: true },
      );
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('正在重启'),
        'interactive',
        LARK_APP_ID,
        'msg_001',
      );
    });

    // A live CLI in a deleted directory (a merged PR's worktree removed): the
    // restart would kill it and then be refused. Keep it running and bring up
    // the recovery card instead.
    it('does not restart a live CLI whose working directory is gone; the recovery card comes up instead', async () => {
      const workerSend = vi.fn();
      const ds = makeDaemonSession({
        worker: { killed: false, send: workerSend } as any,
        workingDir: '/gone/merged-worktree',
      });
      // The module mock's default dir is '/home/testuser/projects'; put it back
      // (clearAllMocks in beforeEach keeps return values).
      vi.mocked(getSessionWorkingDir).mockReturnValue('/gone/merged-worktree');
      vi.mocked(existsSync).mockImplementation(p => String(p) !== '/gone/merged-worktree');
      const deps = makeDeps(ds);

      try {
        await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);
      } finally {
        vi.mocked(getSessionWorkingDir).mockReturnValue('/home/testuser/projects');
      }

      expect(requestSessionRestart).not.toHaveBeenCalled();
      expect(workerSend).not.toHaveBeenCalled();
      const replies = vi.mocked(deps.sessionReply).mock.calls;
      expect(replies.filter(c => c[2] === 'interactive')).toHaveLength(1);
      expect(vi.mocked(buildRepoSelectCard).mock.calls.at(-1)?.[5]).toMatchObject({ missingPath: '/gone/merged-worktree' });
      expect(replies.map(c => String(c[1])).join()).not.toContain('正在重启');
      expect(ds.workingDirRecovery?.path).toBe('/gone/merged-worktree');
    });

    it('uses the frozen configured runtime name in restart feedback', async () => {
      const ds = makeDaemonSession({
        session: makeSession({
          cliId: 'codex',
          agentFrozen: true,
          cliRuntime: {
            id: 'vendor-codex', displayName: 'Vendor Codex', executable: 'vendor-codex',
            source: 'configured', update: { provider: 'none' },
          },
        }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('Vendor Codex');
      expect(reply).not.toContain('Claude');
    });

    it('should kill dead worker and reply recovery message when worker is already killed', async () => {
      const ds = makeDaemonSession({
        worker: { killed: true, send: vi.fn() } as any,
      });
      const deps = makeDeps(ds);

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      expect(requestSessionRestart).toHaveBeenCalledWith(
        ds,
        expect.objectContaining({ source: 'slash' }),
        { allowUnconfirmedActivationReplay: true },
      );
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('正在重启'),
        'interactive',
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('should kill null worker and reply recovery message when no worker', async () => {
      const ds = makeDaemonSession({ worker: null });
      const deps = makeDeps(ds);

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      expect(requestSessionRestart).toHaveBeenCalledWith(
        ds,
        expect.objectContaining({ source: 'slash' }),
        { allowUnconfirmedActivationReplay: true },
      );
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('正在重启'),
        'interactive',
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('should reply no-session message when session does not exist', async () => {
      const deps = makeDeps();

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('没有活跃的会话'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });
  });

  // ─── /stop ──────────────────────────────────────────────────────────────

  describe('/stop', () => {
    it.each(['claude-code', 'codex-app'] as const)('invalidates pending source replies when stopping %s', async cliId => {
      const ds = makeDaemonSession({
        worker: { killed: false, send: vi.fn() } as any,
        session: makeSession({ cliId, quoteTargetId: 'om_request', reportReplyInputId: 'om_request' }),
      });
      await handleCommand('/stop', ROOT_ID, makeLarkMessage('/stop'), makeDeps(ds), LARK_APP_ID);
      expect(ds.session.reportReplyInputId).toBe('msg_001');
      expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
      expect(ds.session.quoteTargetId).toBe('om_request');
    });
    it('does not claim a stop was sent while an Antigravity fork is pending', async () => {
      const ds = makeDaemonSession({ worker: { killed: false, send: vi.fn() } as any });
      ds.session.cliId = 'antigravity';
      ds.session.pendingForkSession = true;
      const deps = makeDeps(ds);
      await handleCommand('/stop', ROOT_ID, makeLarkMessage('/stop'), deps, LARK_APP_ID);
      expect(sendWorkerSessionInput).not.toHaveBeenCalled();
      expect(closeSession).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, expect.stringContaining('/close'), undefined, LARK_APP_ID, 'msg_001');
    });
    it('sends ctrl-c through the session input channel and keeps the session alive', async () => {
      const ds = makeDaemonSession({
        worker: { killed: false, send: vi.fn() } as any,
      });
      const deps = makeDeps(ds);

      await handleCommand('/stop', ROOT_ID, makeLarkMessage('/stop'), deps, LARK_APP_ID);

      expect(sendWorkerSessionInput).toHaveBeenCalledWith(ds, { type: 'term_action', key: 'ctrlc' });
      expect(closeSession).not.toHaveBeenCalled();
      expect(requestSessionRestart).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('已发送停止信号'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('does not treat /stop without a session as a normal prompt', async () => {
      const deps = makeDeps();

      await handleCommand('/stop', ROOT_ID, makeLarkMessage('/stop'), deps, LARK_APP_ID);

      expect(sendWorkerSessionInput).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('没有活跃的会话'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('interrupts Codex App through its runner and leaves the session open', async () => {
      const { interruptCodexAppTurn } = await import('../src/core/worker-pool.js');
      const ds = makeDaemonSession({
        worker: { killed: false, send: vi.fn() } as any,
        session: makeSession({ cliId: 'codex-app' as any }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/stop', ROOT_ID, makeLarkMessage('/stop'), deps, LARK_APP_ID);

      expect(interruptCodexAppTurn).toHaveBeenCalledWith(ds);
      expect(sendWorkerSessionInput).not.toHaveBeenCalled();
      expect(closeSession).not.toHaveBeenCalled();
      expect(requestSessionRestart).not.toHaveBeenCalled();
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('会话保留'),
        undefined,
        LARK_APP_ID,
        'msg_001',
      );
    });
  });

  // ─── /status ────────────────────────────────────────────────────────────

  describe('/status', () => {
    it('reads the exact active Codex App turn and worker queue without sending input', async () => {
      const { recordWorkerQueueState } = await import('../src/core/session-queue-state.js');
      const now = Date.now();
      const ds = makeDaemonSession({
        worker: { killed: false, send: vi.fn() } as any, workerGeneration: 2, lastScreenStatus: 'working',
        currentTurnId: 'om_live', captureIdentity: { turnId: 'om_live', workerGeneration: 2, revision: 1 },
        replyExecutionStarts: new Map([[JSON.stringify(['om_live', null]), {
          startedAtMs: now - 8000, lastProgressAtMs: now - 1000, workerGeneration: 2, stage: 'tool_started',
        }]]),
      });
      ds.session.cliId = 'codex-app';
      recordWorkerQueueState(ds.worker!, { pendingCount: 2, oldestEnqueuedAt: now });
      const deps = makeDeps(ds);
      const query = async () => {
        await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), deps, LARK_APP_ID);
        return vi.mocked(deps.sessionReply).mock.calls.at(-1)![1];
      };
      expect(await query()).toMatch(/工具执行中.*本轮已运行.*最近执行活动.*排队 2 条/);
      recordWorkerQueueState(ds.worker!, { pendingCount: 0, oldestEnqueuedAt: null });
      const drained = await query();
      expect(drained).toContain(t('card.status.tool_running', undefined, 'zh'));
      expect(drained).not.toContain(t('card.status.queued_messages', { count: 0 }, 'zh'));
      ds.currentTurnId = 'om_successor';
      expect(await query()).not.toContain('工具执行中');
      expect(ds.worker!.send).not.toHaveBeenCalled();
    });

    it('should return session info when session exists with running worker', async () => {
      setTerminalProxyPort(8800);
      const ds = makeDaemonSession({
        worker: { killed: false } as any,
        workerPort: 8080,
      });
      const deps = makeDeps(ds);

      await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), deps, LARK_APP_ID);

      const replyCall = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0];
      const replyContent = replyCall[1] as string;
      expect(replyContent).toContain('sess-001');
      expect(replyContent).toContain('运行中');
      // Terminal link now goes through the per-daemon reverse proxy (sub-path by sessionId).
      expect(replyContent).toContain(':8800/s/sess-001');
      expect(replyContent).toContain('Uptime:');
      expect(replyContent).toContain('Active sessions:');
    });

    it('should show "等待中" when worker is null', async () => {
      const ds = makeDaemonSession({ worker: null, workerPort: null });
      const deps = makeDeps(ds);

      await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('等待中');
      expect(replyContent).not.toContain('Uptime:');
    });

    it('should show fallback status when no session exists', async () => {
      const deps = makeDeps();

      await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('没有活跃的会话');
      expect(replyContent).toContain('v1.0.42');
    });

    it('shows configured runtime identity but keeps legacy path copy as Codex', async () => {
      const configured = makeDaemonSession({
        session: makeSession({
          cliId: 'codex', agentFrozen: true,
          cliRuntime: {
            id: 'vendor-codex', displayName: 'Vendor Codex', executable: 'vendor-codex',
            source: 'configured', update: { provider: 'none' },
          },
        }),
      });
      const configuredDeps = makeDeps(configured);
      await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), configuredDeps, LARK_APP_ID);
      expect((configuredDeps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('Vendor Codex:');

      const legacy = makeDaemonSession({
        session: makeSession({
          cliId: 'codex', agentFrozen: true, cliPathOverride: '/opt/legacy/vendor-codex',
        }),
      });
      const legacyDeps = makeDeps(legacy);
      await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), legacyDeps, LARK_APP_ID);
      const legacyReply = (legacyDeps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      // This suite's getCliDisplayName mock returns the raw id for Codex; the
      // compatibility invariant is that legacy uses that adapter copy rather
      // than its executable basename.
      expect(legacyReply).toContain('codex:');
      expect(legacyReply).not.toContain('vendor-codex:');
    });

    // Per tool, because the answer really does differ between them: /login
    // grants Lark only, while bytedcli authenticates against ByteCloud SSO. One
    // combined verdict claimed "you are authorized" for a tool the token has no
    // bearing on, and the reader found out only when a command failed.
    describe('trigger-user auth lines', () => {
      function statusWith(triggerUserAuth: unknown, authorized: boolean) {
        vi.mocked(listAuthorizedUsers).mockReturnValue(
          authorized ? [{ openId: 'ou_sender', userName: '孙晓雪', expiresAt: '', refreshExpiresAt: '' }] : [],
        );
        vi.mocked(getBot).mockImplementation((() => ({
          botName: 'Claude',
          config: {
            larkAppId: 'app-1', larkAppSecret: 'secret-1', cliId: 'claude-code' as const,
            workingDir: '~/projects', workingDirs: ['~/projects'],
            triggerUserAuth: parseTriggerUserAuthConfig(triggerUserAuth) ?? undefined,
          },
        })) as any);
        return makeDeps(makeDaemonSession({ worker: { killed: false } as any, workerPort: 8080 }));
      }

      async function statusText(deps: any) {
        await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), deps, LARK_APP_ID);
        return (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      }

      it('says nothing at all when the policy is off', async () => {
        const text = await statusText(statusWith({ enabled: false }, true));
        expect(text).not.toContain('Trigger-user auth');
      });

      it('names the authorized person for lark-cli', async () => {
        const text = await statusText(statusWith({ enabled: true, tools: ['lark-cli'] }, true));
        expect(text).toContain('lark-user: 以「孙晓雪」的身份调用');
      });

      // F-C: a person who authorized through the per-person device-code HOME
      // (no legacy user-token row) must still read as authorized in /status.
      it('counts a per-person lark-cli HOME as authorized even with no legacy token', async () => {
        vi.mocked(hasLarkCliHome).mockReturnValue(true);
        try {
          vi.mocked(listAuthorizedUsers).mockReturnValue([]);
          const text = await statusText(statusWith({ enabled: true, tools: ['lark-cli'] }, false));
          expect(text).toContain('lark-user: 以你自己的身份调用');
          expect(text).not.toContain('你未授权');
        } finally {
          vi.mocked(hasLarkCliHome).mockReturnValue(false);
        }
      });

      it('tells an unauthorized sender the call is refused (never "as the bot")', async () => {
        const text = await statusText(statusWith({ enabled: true, tools: ['lark-cli'] }, false));
        expect(text).toContain('lark-user: 你未授权');
        // lark-cli no longer degrades to the bot's own identity: claiming the
        // call would run as the bot here would contradict the actual refusal.
        expect(text).not.toContain('bot 身份');
        expect(text).toContain('命令会被拒绝');
        expect(text).toContain('授权链接');
      });

      it('warns that the command will be refused under fallback: none', async () => {
        const text = await statusText(
          statusWith({ enabled: true, tools: ['lark-cli'] }, false),
        );
        expect(text).toContain('命令会被拒绝');
      });

      // The bug this split fixes: ByteCloud is a separate identity provider, so
      // an authorized Lark token says nothing about bytedcli. This sender has a
      // Lark token and no bytedcli login, and the two lines must disagree.
      it('reports bytedcli separately even when Lark is authorized', async () => {
        vi.mocked(hasBytedcliHome).mockResolvedValue(false);
        const text = await statusText(
          statusWith({ enabled: true, tools: ['lark-cli', 'bytedcli'] }, true),
        );
        expect(text).toContain('lark-user: 以「孙晓雪」的身份调用');
        expect(text).toContain('bytecloud（bytedcli / codebase / git push / bitscli）: 你未授权');
        expect(text).toContain('首次调用被拒时会自动返回登录链接');
      });

      it('reports per capability: Meego-only has a Meego line and no ByteCloud or Lark line', async () => {
        const text = await statusText(statusWith({ enabled: true, tools: ['bytedcli'], capabilities: ['meego'] }, false));
        expect(text).toContain('meego（bytedcli meego）');
        expect(text).not.toContain('bytecloud');
        expect(text).not.toContain('lark-user');
      });

      it('reports provider outages without telling the user to authorize again', async () => {
        vi.mocked(hasBytedcliHome).mockRejectedValueOnce(new Error('provider unavailable'));
        const text = await statusText(statusWith({ enabled: true, tools: ['bytedcli'] }, false));
        expect(text).toContain('授权服务暂时不可用');
        expect(text).not.toContain('你未授权');
      });

      it('reports bytedcli as authorized once that person has logged in', async () => {
        vi.mocked(hasBytedcliHome).mockResolvedValue(true);
        const text = await statusText(
          statusWith({ enabled: true, tools: ['bytedcli'] }, false),
        );
        expect(text).toContain('bytecloud（bytedcli / codebase / git push / bitscli）: 以你自己的身份调用');
      });

      it('does not call a merely pending device login authorized when there is no HOME', async () => {
        vi.mocked(hasBytedcliHome).mockResolvedValue(false);
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-pending');
        try {
          const text = await statusText(
            statusWith({ enabled: true, tools: ['bytedcli'] }, false),
          );
          expect(text).toContain('bytecloud（bytedcli / codebase / git push / bitscli）: 你未授权');
          expect(text).toContain('首次调用被拒时会自动返回登录链接');
        } finally {
          vi.mocked(pendingBytedcliChallenge).mockReturnValue(null);
        }
      });

      // With the soft-gate mint, a pending challenge never vetoes an existing
      // login — status must keep saying "authorized" while a fresh link is open.
      it('still reports authorized with a pending challenge atop an existing HOME', async () => {
        vi.mocked(hasBytedcliHome).mockResolvedValue(true);
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-pending');
        try {
          const text = await statusText(
            statusWith({ enabled: true, tools: ['bytedcli'] }, false),
          );
          expect(text).toContain('bytecloud（bytedcli / codebase / git push / bitscli）: 以你自己的身份调用');
        } finally {
          vi.mocked(pendingBytedcliChallenge).mockReturnValue(null);
        }
      });
    });
  });

  // ─── /help ──────────────────────────────────────────────────────────────

  describe('/help', () => {
    it('should return help text with CLI name from session', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/help', ROOT_ID, makeLarkMessage('/help'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('/close');
      expect(replyContent).toContain('/restart');
      expect(replyContent).toContain('/cd');
      expect(replyContent).toContain('/repo');
      expect(replyContent).toContain('/rename');
      expect(replyContent).toContain('/status');
      expect(replyContent).toContain('/help');
      expect(replyContent).toContain('/schedule');
      expect(replyContent).toContain('/login');
      expect(replyContent).toContain('/adopt orca:<terminal>');
      expect(replyContent).toContain('实验性');
      expect(replyContent).toContain('/workflow <目标>');
      expect(replyContent).toContain('/workflow run <名称>');
      expect(replyContent).toContain('/workflow save last');
      expect(replyContent).toContain('botmux template migrate-v3');
      expect(replyContent).toContain('archive-runs');
      expect(replyContent).toContain('botmux template migrate-v3');
      expect(replyContent).toContain('/compact'); // passthrough list
      expect(replyContent).toContain('/model');
      expect(replyContent).toContain('Claude'); // CLI display name
    });

    it('keeps the session-frozen compatible runtime name after bot config changes', async () => {
      vi.mocked(getBot).mockImplementation((() => ({
        botName: 'Vendor bot',
        config: {
          larkAppId: 'app-runtime',
          larkAppSecret: 'secret-1',
          cliId: 'codex' as const,
          cliPathOverride: 'new-vendor-codex',
          cliRuntime: {
            id: 'new-vendor-codex',
            displayName: 'New Live Name',
            executable: 'new-vendor-codex',
            update: { provider: 'none' as const },
          },
        },
      })) as any);
      try {
        const ds = makeDaemonSession({
          larkAppId: 'app-runtime',
          session: makeSession({
            cliId: 'codex',
            cliPathOverride: 'vendor-codex',
            cliRuntime: {
              id: 'vendor-codex',
              displayName: 'Frozen Vendor Codex',
              executable: 'vendor-codex',
              source: 'configured',
              update: { provider: 'auto' },
            },
          }),
        });
        const deps = makeDeps(ds);

        await handleCommand('/help', ROOT_ID, makeLarkMessage('/help'), deps, 'app-runtime');

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain('Frozen Vendor Codex');
        expect(replyContent).not.toContain('New Live Name');
      } finally {
        vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      }
    });

    it('renders the current bot effective passthrough list', async () => {
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => {
        const b = defaultGetBot(id);
        (b.config as any).customPassthroughCommands = ['/status', '/b@d', '/GOAL', '/export', '/goal'];
        return b;
      }) as any);
      try {
        const ds = makeDaemonSession();
        const deps = makeDeps(ds);

        await handleCommand('/help', ROOT_ID, makeLarkMessage('/help'), deps, LARK_APP_ID);

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        const passthroughLine = replyContent.split('\n').find(line => line.startsWith('/compact ')) ?? '';
        expect(passthroughLine).toBe([...resolvePassthroughCommands(LARK_APP_ID)].join(' '));
        expect(passthroughLine).toContain('/goal');
        expect(passthroughLine).toContain('/export');
        expect(passthroughLine).not.toContain('/status');
      } finally {
        vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      }
    });

    it('lists every fixed Feishu-executable slash command', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/help', ROOT_ID, makeLarkMessage('/help'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      const fixedFeishuCommands = [
        ...DAEMON_COMMANDS,
        '/grant',
        '/revoke',
        '/introduce',
        '/reply-mode',
        '/workflow',
        '/t',
        '/topic',
      ];
      for (const cmd of fixedFeishuCommands) {
        expect(replyContent, `Expected /help to mention ${cmd}`).toContain(cmd);
      }
    });

    it('should return help text when no session exists', async () => {
      const deps = makeDeps();

      await handleCommand('/help', ROOT_ID, makeLarkMessage('/help'), deps, LARK_APP_ID);

      expect(deps.sessionReply).toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('/close');
    });
  });

  // ─── /cd ────────────────────────────────────────────────────────────────

  describe('/cd', () => {
    it('should show usage when no path provided', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('用法');
      expect(replyContent).toContain('/cd <path>');
    });

    it('should reply no-session message when session does not exist', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const deps = makeDeps();

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/other'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('没有活跃的会话');
    });

    it('should auto-create the directory and switch when path does not exist', async () => {
      vi.mocked(existsSync).mockReturnValue(false);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /brand-new/path'), deps, LARK_APP_ID);

      expect(mkdirSync).toHaveBeenCalledWith('/brand-new/path', { recursive: true });
      expect(killWorker).toHaveBeenCalledWith(ds);
      expect(ds.workingDir).toBe('/brand-new/path');
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已自动创建并切换');
    });

    it('should reject before path creation while Codex App dispatch ownership is non-empty', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      const ds = makeDaemonSession();
      ds.session.codexAppDispatchLedger = [
        { dispatchId: 'd-1', turnId: 't-1', state: 'accepted', content: 'owned' },
      ];
      const originalWorkingDir = ds.workingDir;
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /brand-new/owned'), deps, LARK_APP_ID);

      expect(mkdirSync).not.toHaveBeenCalled();
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe(originalWorkingDir);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('未结算');
    });

    it('should reject Riff cwd changes before creating or persisting the target', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      const ds = makeDaemonSession();
      ds.session.backendType = 'riff';
      const originalWorkingDir = ds.workingDir;
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /brand-new/riff-role'), deps, LARK_APP_ID);

      expect(mkdirSync).not.toHaveBeenCalled();
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe(originalWorkingDir);
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('Riff');
      expect(replyContent).toContain('/close');
    });

    it('should reject Mojo cwd changes before creating or persisting the target (P1-a)', async () => {
      // killWorker refuses unprepared live retirement for every remote backend
      // (P0-2), so a /cd that repinned first left the live worker on the OLD
      // cwd while reporting success — the riff-only guard let mojo through
      // into exactly that split brain.
      vi.mocked(existsSync).mockReturnValue(false);
      const ds = makeDaemonSession();
      ds.session.backendType = 'mojo';
      const originalWorkingDir = ds.workingDir;
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /brand-new/mojo-role'), deps, LARK_APP_ID);

      expect(mkdirSync).not.toHaveBeenCalled();
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe(originalWorkingDir);
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('Mojo');
      expect(replyContent).toContain('/close');
    });

    it('should reject /cd when auto-create fails', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      vi.mocked(mkdirSync).mockImplementationOnce(() => { throw new Error('EACCES: permission denied'); });

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /brand-new/denied'), deps, LARK_APP_ID);

      expect(killWorker).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('无法创建目录');
    });

    it('should switch working directory and kill worker when path is valid', async () => {
      vi.mocked(existsSync).mockReturnValue(true);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/other-project'), deps, LARK_APP_ID);

      expect(killWorker).toHaveBeenCalledWith(ds);
      expect(ds.workingDir).toBe('/home/testuser/other-project');
      expect(ds.session.workingDir).toBe('/home/testuser/other-project');
      expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('工作目录已切换');
    });

    it('redacts the resolved absolute path in /cd success replies for a group when hideLocalAddresses is on (#4961)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      try {
        const ds = makeDaemonSession({ chatType: 'group' });
        const deps = makeDeps(ds);

        await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /data00/secret-cd-target'), deps, LARK_APP_ID);

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain('工作目录已切换');
        expect(replyContent).not.toContain('/data00/secret-cd-target');
        expect(replyContent).toContain('【内部文件】');
      } finally {
        restoreResolver();
      }
    });

    it('redacts the resolved path in /cd validation errors for a group (#4961)', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      vi.mocked(mkdirSync).mockImplementationOnce(() => { throw new Error('EACCES: permission denied'); });
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      try {
        const ds = makeDaemonSession({ chatType: 'group' });
        const deps = makeDeps(ds);

        await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /data00/secret-cd-denied'), deps, LARK_APP_ID);

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain('无法创建目录');
        expect(replyContent).not.toContain('/data00/secret-cd-denied');
      } finally {
        restoreResolver();
      }
    });

    it('keeps the raw resolved path in /cd replies for a strict allowlist admin in a p2p chat (#4961)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      vi.mocked(getBot).mockImplementation(((id: string = LARK_APP_ID) => ({
        botName: 'Bot',
        config: { larkAppId: id, cliId: 'claude-code' },
        resolvedAllowedUsers: ['ou_sender'],
      })) as any);
      try {
        const ds = makeDaemonSession({ chatType: 'p2p' });
        const deps = makeDeps(ds);

        await handleCommand('/cd', ROOT_ID,
          makeLarkMessage('/cd /data00/secret-cd-target', { senderId: 'ou_sender' }), deps, LARK_APP_ID);

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain('/data00/secret-cd-target');
      } finally {
        restoreResolver();
        vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      }
    });

    it('masks an unquoted space-containing path whole in /cd success for a group (#4961, Kimi P2-1)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      try {
        const ds = makeDaemonSession({ chatType: 'group' });
        const deps = makeDeps(ds);
        const secret = '/data00/Secret Team/private-project';

        await handleCommand('/cd', ROOT_ID, makeLarkMessage(`/cd ${secret}`), deps, LARK_APP_ID);

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain('工作目录已切换');
        expect(replyContent).not.toContain('Secret Team');
        expect(replyContent).not.toContain('private-project');
        // No trailing segment may survive the whitespace truncation.
        expect(replyContent).not.toMatch(/Team\/private-project/);
      } finally {
        restoreResolver();
      }
    });

    it('masks an unquoted space-containing path whole in /cd auto-create for a group (#4961, Kimi P2-1)', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      try {
        const ds = makeDaemonSession({ chatType: 'group' });
        const deps = makeDeps(ds);
        const secret = '/data00/Secret Team/new-proj';

        await handleCommand('/cd', ROOT_ID, makeLarkMessage(`/cd ${secret}`), deps, LARK_APP_ID);

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain('已自动创建并切换');
        expect(replyContent).not.toContain('Secret Team');
        expect(replyContent).not.toContain('new-proj');
      } finally {
        restoreResolver();
      }
    });

    it('masks an unquoted space-containing path whole in /cd validation errors for a group (#4961, Kimi P2-1)', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      vi.mocked(mkdirSync).mockImplementationOnce(() => { throw new Error('EACCES: permission denied'); });
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      try {
        const ds = makeDaemonSession({ chatType: 'group' });
        const deps = makeDeps(ds);
        const secret = '/data00/Secret Team/denied-dir';

        await handleCommand('/cd', ROOT_ID, makeLarkMessage(`/cd ${secret}`), deps, LARK_APP_ID);

        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain('无法创建目录');
        expect(replyContent).not.toContain('Secret Team');
        expect(replyContent).not.toContain('denied-dir');
      } finally {
        restoreResolver();
      }
    });

    it('should cold-suspend a persistent worker so cwd-scoped history can resume', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(suspendWorker).mockReturnValueOnce(true);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/other-project'), deps, LARK_APP_ID);

      expect(suspendWorker).toHaveBeenCalledWith(ds, 'working_dir_changed');
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe('/home/testuser/other-project');
    });

    it('should reject path that exists but is not a directory', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(statSync).mockReturnValueOnce({ isDirectory: () => false } as any);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/some-file.txt'), deps, LARK_APP_ID);

      expect(killWorker).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('路径不是目录');
    });

    it('should accept any existing directory regardless of location', async () => {
      // No allowlist — owner explicitly chose the path; we trust them.
      vi.mocked(existsSync).mockReturnValue(true);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand(
        '/cd',
        ROOT_ID,
        makeLarkMessage('/cd /data00/home/wanghao.muchen/ai-workspace/marketing_insight'),
        deps,
        LARK_APP_ID,
      );

      expect(killWorker).toHaveBeenCalledWith(ds);
      expect(ds.workingDir).toBe('/data00/home/wanghao.muchen/ai-workspace/marketing_insight');
    });
  });

  // ─── /rename ─────────────────────────────────────────────────────────────

  describe('/rename', () => {
    /** Turns on the bot's `bareRenamePassthrough` switch until the test ends. */
    function enableBareRenamePassthrough(): void {
      const previous = vi.mocked(getBot).getMockImplementation()!;
      vi.mocked(getBot).mockImplementation(((id?: string) => {
        const bot = previous(id as any) as any;
        return { ...bot, config: { ...bot.config, bareRenamePassthrough: true } };
      }) as any);
      onTestFinished(() => { vi.mocked(getBot).mockImplementation(previous); });
    }

    it('keeps the usage reply for a bare /rename on live Claude Code while the switch is off', async () => {
      const send = vi.fn();
      const ds = makeDaemonSession({
        session: makeSession({ cliId: 'claude-code', cliPathOverride: '/bin/claude' }),
        worker: { killed: false, connected: true, send } as any,
      });
      const deps = { ...makeDeps(ds), deliverCliCommand: vi.fn(() => 'delivered' as const) };

      await handleCommand('/rename', ROOT_ID, makeLarkMessage('/rename'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toBe('用法：/rename <新的会话标题>');
      expect(deps.deliverCliCommand).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
    });

    it.each([
      ['codex', '/bin/codex'],
      ['traex', '/bin/traex'],
    ] as const)('shows usage for a bare /rename on a live %s session', async (cliId, cliPathOverride) => {
      enableBareRenamePassthrough();
      const send = vi.fn();
      const ds = makeDaemonSession({
        session: makeSession({ cliId, cliPathOverride }),
        worker: { killed: false, connected: true, send } as any,
      });
      const deps = { ...makeDeps(ds), deliverCliCommand: vi.fn(() => 'delivered' as const) };

      await handleCommand('/rename', ROOT_ID, makeLarkMessage('/rename'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toBe('用法：/rename <新的会话标题>');
      expect(deps.deliverCliCommand).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
    });

    it('hands a bare /rename to a live Claude Code session and keeps the Botmux title', async () => {
      enableBareRenamePassthrough();
      const send = vi.fn();
      const ds = makeDaemonSession({
        session: makeSession({ cliId: 'claude-code', cliPathOverride: '/bin/claude' }),
        worker: { killed: false, connected: true, send } as any,
      });
      const deps = { ...makeDeps(ds), deliverCliCommand: vi.fn(() => 'delivered' as const) };
      const message = makeLarkMessage('/rename  ');

      await handleCommand('/rename', ROOT_ID, message, deps, LARK_APP_ID);

      expect(deps.deliverCliCommand).toHaveBeenCalledOnce();
      expect(deps.deliverCliCommand).toHaveBeenCalledWith(ds, '/rename', message);
      expect(send).not.toHaveBeenCalled();
      expect(ds.session.title).toBe('Test Session');
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('自动起名');
    });

    it('uses the adopted CLI to decide that a bare /rename goes to Claude Code', async () => {
      enableBareRenamePassthrough();
      const ds = makeDaemonSession({
        session: makeSession({ cliId: 'codex', cliPathOverride: '/bin/claude' }),
        adoptedFrom: { cliId: 'claude-code', cwd: '/repo' } as any,
        worker: { killed: false, connected: true, send: vi.fn() } as any,
      });
      const deps = { ...makeDeps(ds), deliverCliCommand: vi.fn(() => 'delivered' as const) };

      await handleCommand('/rename', ROOT_ID, makeLarkMessage('/rename'), deps, LARK_APP_ID);

      expect(deps.deliverCliCommand).toHaveBeenCalledWith(ds, '/rename', expect.anything());
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('交给 Claude');
      expect(replyContent).not.toContain('交给 codex');
    });

    it.each([
      ['activation_pending', '暂不能发送'],
      ['rejected', '发送 /rename 失败'],
    ] as const)('reports a %s bare /rename delivery', async (outcome, expected) => {
      enableBareRenamePassthrough();
      const ds = makeDaemonSession({
        session: makeSession({ cliId: 'claude-code', cliPathOverride: '/bin/claude' }),
        worker: { killed: false, connected: true, send: vi.fn() } as any,
      });
      const deps = { ...makeDeps(ds), deliverCliCommand: vi.fn(() => outcome) };

      await handleCommand('/rename', ROOT_ID, makeLarkMessage('/rename'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain(expected);
      expect(replyContent).not.toContain('自动起名。');
    });

    it('says Claude Code is not running for a bare /rename without a live worker', async () => {
      enableBareRenamePassthrough();
      const ds = makeDaemonSession({ session: makeSession({ cliId: 'claude-code', cliPathOverride: '/bin/claude' }) });
      const deps = { ...makeDeps(ds), deliverCliCommand: vi.fn(() => 'delivered' as const) };

      await handleCommand('/rename', ROOT_ID, makeLarkMessage('/rename'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('当前未运行');
      expect(deps.deliverCliCommand).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
    });

    it('reports when there is no active session', async () => {
      const deps = makeDeps();

      await handleCommand('/rename', ROOT_ID, makeLarkMessage('/rename Better label'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('没有活跃的会话');
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
    });

    it('updates and flattens title metadata without restarting the worker', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/rename', ROOT_ID, makeLarkMessage('/rename  ZMX 后端集成推进\n阶段二  '), deps, LARK_APP_ID);

      expect(ds.session.title).toBe('ZMX 后端集成推进 阶段二');
      expect(ds.session.titleSource).toBe('user');
      expect(ds.session.titleUpdatedAt).toEqual(expect.any(String));
      expect(killWorker).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('会话标题已更新');
      expect(replyContent).toContain('ZMX 后端集成推进 阶段二');
      expect(replyContent).toContain('Agent 当前未运行');
    });

    it.each([
      ['codex', '/bin/codex'],
      ['traex', '/bin/traex'],
    ] as const)('requests native rename from a live %s worker without restarting it', async (cliId, cliPathOverride) => {
      const send = vi.fn();
      const ds = makeDaemonSession({
        session: makeSession({ cliId, cliPathOverride }),
        worker: { killed: false, connected: true, send } as any,
      });
      const deps = makeDeps(ds);

      await handleCommand('/rename', ROOT_ID, makeLarkMessage('/rename  Native 同步  '), deps, LARK_APP_ID);

      expect(send).toHaveBeenCalledWith({ type: 'rename_session', title: 'Native 同步' });
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.session.title).toBe('Native 同步');
      expect(ds.session.nativeSessionTitle).toBe('Native 同步');
      expect(ds.session.nativeSessionTitleUserDefined).toBe(true);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain(`已向 ${cliId} 发送原生改名请求`);
    });
  });

  // ─── /repo ──────────────────────────────────────────────────────────────

  describe('/repo', () => {
    it('refuses a repo switch over a live Riff generation before teardown or refork', async () => {
      const oldSession = makeSession({
        cliId: 'riff',
        backendType: 'riff',
        riffParentTaskId: 'task-live',
        workingDir: '/remote/riff',
      });
      const ds = makeDaemonSession({
        pendingRepo: false,
        workingDir: '/remote/riff',
        worker: { killed: false } as any,
        initConfig: { backendType: 'riff' } as any,
        session: oldSession,
      });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-b', path: '/home/testuser/project-b', branch: 'dev' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(teardownAuthoritativePersistentBackingBeforeClose).not.toHaveBeenCalled();
      expect(closeWorkerPoolSession).not.toHaveBeenCalled();
      expect(sessionStore.createSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session).toBe(oldSession);
      expect(ds.workingDir).toBe('/remote/riff');
      expect(ds.session.riffParentTaskId).toBe('task-live');
      expect(vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join()).toContain('/close');
    });

    it('refuses a repo switch over a live Mojo generation before teardown or refork (round-4 gate)', async () => {
      const oldSession = makeSession({
        cliId: 'mojo',
        backendType: 'mojo',
        riffParentTaskId: 'mojo-task-live',
        workingDir: '/remote/mojo',
      });
      const ds = makeDaemonSession({
        pendingRepo: false,
        workingDir: '/remote/mojo',
        worker: { killed: false } as any,
        initConfig: { backendType: 'mojo' } as any,
        session: oldSession,
      });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-b', path: '/home/testuser/project-b', branch: 'dev' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(teardownAuthoritativePersistentBackingBeforeClose).not.toHaveBeenCalled();
      expect(closeWorkerPoolSession).not.toHaveBeenCalled();
      expect(sessionStore.createSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session).toBe(oldSession);
      expect(ds.workingDir).toBe('/remote/mojo');
      expect(ds.session.riffParentTaskId).toBe('mojo-task-live');
      expect(vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join()).toContain('/close');
    });

    it('does not create a replacement session when the old close left a residual', async () => {
      // Choosing a directory is not consent to leave a remote session running. The
      // old row DID close, so this is not a failure — but the switch must stop and
      // say so rather than spawning a replacement over an uncancelled remote.
      const ds = makeDaemonSession({ pendingRepo: false, worker: null });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-b', path: '/home/testuser/project-b', branch: 'dev' },
      ]);
      vi.mocked(closeWorkerPoolSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'mojo_lineage_quarantined', taskId: 'mojo-parked-9' },
        alreadyClosed: false,
        known: true,
      } as never);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(sessionStore.createSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(said).toContain('mojo-parked-9');
      expect(said).toContain('未创建新会话');
    });

    it('a LOCAL-subtree residual on repo switch points at the host process, not a phantom remote (round-11 P1-2)', async () => {
      // A local residual has no taskId. The old wording rendered "远端会话 undefined
      // 未取消" and sent the operator after a nonexistent remote session.
      const ds = makeDaemonSession({ pendingRepo: false, worker: null });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-b', path: '/home/testuser/project-b', branch: 'dev' },
      ]);
      vi.mocked(closeWorkerPoolSession).mockResolvedValueOnce({
        ok: true,
        outcome: 'closed_with_residual',
        residual: { reason: 'local_subtree_boundary_unproven' },
        alreadyClosed: false,
        known: true,
      } as never);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(sessionStore.createSession).not.toHaveBeenCalled();
      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(said).toContain('本机');
      expect(said).toContain('未创建新会话');
      expect(said).not.toContain('undefined');
      expect(said).not.toMatch(/远端会话.*未.*取消/);
    });

    it('shared fold-back: every command reply carries the triggering messageId as turnId', async () => {
      // A shared (chat-scope) session triggered from inside a Lark thread
      // records currentReplyTarget={turnId: messageId}. Command replies must
      // pass that same messageId through sessionReply so the turnId gate in
      // resolveSessionReplyTarget anchors them into the topic instead of
      // leaking a plain top-level message.
      const ds = makeDaemonSession({ scope: 'chat' } as Partial<DaemonSession>);
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1', { messageId: 'msg_turn' }), deps, LARK_APP_ID);

      const call = vi.mocked(deps.sessionReply).mock.calls[0];
      expect(call[4]).toBe('msg_turn');
    });

    it('pendingRepo first-spawn: the 已选择 confirmation carries the triggering messageId as turnId', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        scope: 'chat',
        currentReplyTarget: { rootMessageId: 'om_topic_root', turnId: 'msg_prime', updatedAt: new Date().toISOString() },
      } as Partial<DaemonSession>);
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1', { messageId: 'msg_prime' }), deps, LARK_APP_ID);

      const selected = vi.mocked(deps.sessionReply).mock.calls.find(
        (c) => typeof c[1] === 'string' && (c[1] as string).includes('已选择'),
      );
      expect(selected, 'no 已选择 confirmation was sent').toBeDefined();
      expect(selected![4]).toBe('msg_prime');
    });

    // A first message whose start was refused because the directory it fell
    // back to is missing: it stays staged for repo selection on a session that
    // is no longer pendingRepo. When no recovery card could be sent, the reply
    // points at `/repo <路径>` — which must pick the directory for that message.
    function makeRefusedOpeningDs(sessionOverrides: Record<string, unknown> = {}): DaemonSession {
      return makeDaemonSession({
        pendingRepo: false,
        worker: null,
        hasHistory: false,
        initialStartPending: true,
        pendingPrompt: 'first prompt',
        session: makeSession({
          queued: true,
          queuedPrompt: 'first prompt',
          pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: 'first prompt' },
          ...sessionOverrides,
        } as any),
      });
    }

    it('starts a first message refused for its missing directory in the /repo-chosen one', async () => {
      const ds = makeRefusedOpeningDs();
      ds.workingDirRecovery = { path: '/gone/default-dir' };
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(said).not.toContain('未结算');
      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(vi.mocked(forkWorker).mock.calls[0]![0]).toBe(ds);
      expect(sessionStore.createSession).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe('/home/testuser/project-a');
      expect(ds.pendingRepo).toBe(false);
      expect(ds.workingDirRecovery).toBeUndefined();
    });

    it('guides bare /repo to pass a path instead of blaming an unsettled Codex App turn when only the refused opening holds the session', async () => {
      const ds = makeRefusedOpeningDs();
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(said).toContain('/repo <');
      expect(said).not.toContain('Codex App');
      expect(said).not.toContain('未结算');
      expect(forkWorker).not.toHaveBeenCalled();
    });

    it('still refuses /repo while an activation is actually in flight', async () => {
      const ds = makeRefusedOpeningDs({ queuedActivationPending: true });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(said.join()).toContain('排队');
      expect(said.join()).toContain('暂不能切换仓库');
      expect(said.join()).not.toContain('Codex App');
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.pendingRepo).toBe(false);
    });

    // #2224: `/cd` and `/restart` in that state answered 「Codex App 仍有未结算
    // 消息」 — there is no turn to wait for; the message waits for a directory.
    it('guides /cd to /repo instead of blaming an unsettled Codex App turn when only the refused opening holds the session', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeRefusedOpeningDs();
      const workingDirBefore = ds.workingDir;
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/project-a'), deps, LARK_APP_ID);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(said).toContain('/repo <');
      expect(said).not.toContain('Codex App');
      expect(said).not.toContain('未结算');
      expect(ds.workingDir).toBe(workingDirBefore);
      expect(killWorker).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
    });

    it('guides /cd to /repo when the refused opening lands while /cd waits for the mutation gate', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession({ worker: null, hasHistory: false });
      const workingDirBefore = ds.workingDir;
      const deps = makeDeps(ds);
      // Another mutation holds the bot's gate while the opening is refused.
      let releaseGate!: () => void;
      const gateHeld = new Promise<void>(resolve => { releaseGate = resolve; });
      let gateEntered!: () => void;
      const entered = new Promise<void>(resolve => { gateEntered = resolve; });
      const peer = withBotTurnMutation(LARK_APP_ID, async () => { gateEntered(); await gateHeld; });
      await entered;

      const cd = handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/project-a'), deps, LARK_APP_ID);
      // Past the preflight: the target was validated, the mutation is queued.
      await vi.waitFor(() => expect(existsSync).toHaveBeenCalledWith('/home/testuser/project-a'));
      // Meanwhile the session's first message is refused for a missing directory.
      ds.initialStartPending = true;
      ds.pendingPrompt = 'first prompt';
      Object.assign(ds.session, {
        queued: true,
        queuedPrompt: 'first prompt',
        pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: 'first prompt' },
      });
      releaseGate();
      await peer;
      await cd;

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(said).toContain('/repo <');
      expect(said).not.toContain('未结算');
      expect(ds.workingDir).toBe(workingDirBefore);
      expect(killWorker).not.toHaveBeenCalled();
    });

    it('guides /restart to /repo instead of blaming an unsettled Codex App turn when only the refused opening holds the session', async () => {
      const ds = makeRefusedOpeningDs();
      const deps = makeDeps(ds);

      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(said).toContain('/repo <');
      expect(said).not.toContain('Codex App');
      expect(said).not.toContain('未结算');
      expect(requestSessionRestart).not.toHaveBeenCalled();
    });

    it('still refuses /cd and /restart while an activation is actually in flight', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeRefusedOpeningDs({ queuedActivationPending: true });
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/project-a'), deps, LARK_APP_ID);
      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(said).toHaveLength(2);
      // /cd 与 /restart 均按实际阻塞属主（这里是 queued_todo）给出区分文案，
      // 不再统一误称 Codex App 未结算。
      expect(said[0]).toContain('排队');
      expect(said[0]).toContain('暂不能切换工作目录');
      expect(said[0]).not.toContain('Codex App');
      expect(said[1]).toContain('排队');
      expect(said[1]).not.toContain('Codex App');
      expect(requestSessionRestart).not.toHaveBeenCalled();
      expect(killWorker).not.toHaveBeenCalled();
    });

    it('uses owner-specific refusal wording for /cd and /repo instead of blaming Codex App', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession({
        pendingRepo: false,
        worker: { killed: false } as any,
        hasHistory: true,
        initialStartPending: false,
        workingDir: '/tmp',
        session: makeSession({
          cliId: 'claude',
          workingDir: '/tmp',
          queued: true,
          queuedPrompt: 'queued prompt',
          pendingRepoSetup: { mode: 'picker', turnId: 'turn-1', prompt: 'queued prompt' },
        } as any),
      });
      const deps = makeDeps(ds);

      await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/project-a'), deps, LARK_APP_ID);
      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo /tmp'), deps, LARK_APP_ID);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(said).toHaveLength(2);
      expect(said[0]).toContain('仓库选择');
      expect(said[0]).toContain('暂不能切换工作目录');
      expect(said[0]).not.toContain('Codex App');
      expect(said[1]).toContain('仓库选择');
      expect(said[1]).toContain('暂不能切换仓库');
      expect(said[1]).not.toContain('Codex App');
      expect(killWorker).not.toHaveBeenCalled();
    });

    it('reports the post-gate blocking owner when /cd loses the race inside withBotTurnMutation', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession({
        worker: null,
        hasHistory: true,
        initialStartPending: false,
        workingDir: '/tmp',
        session: makeSession({ cliId: 'claude' }),
      });
      const deps = makeDeps(ds);
      let releaseGate!: () => void;
      const gateHeld = new Promise<void>(resolve => { releaseGate = resolve; });
      let gateEntered!: () => void;
      const entered = new Promise<void>(resolve => { gateEntered = resolve; });
      const peer = withBotTurnMutation(LARK_APP_ID, async () => { gateEntered(); await gateHeld; });
      await entered;

      const cd = handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/project-a'), deps, LARK_APP_ID);
      await vi.waitFor(() => expect(existsSync).toHaveBeenCalledWith('/home/testuser/project-a'));
      ds.session.principalLaneQueuedTurns = [{ turnId: 'om_q1' } as any];
      releaseGate();
      await Promise.all([peer, cd]);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('排队中的消息');
      expect(said[0]).toContain('暂不能切换工作目录');
      expect(said[0]).not.toContain('Codex App');
    });

    it('reports the post-gate blocking owner when /repo loses the race inside withBotTurnMutation', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession({
        pendingRepo: false,
        worker: { killed: false } as any,
        hasHistory: true,
        initialStartPending: false,
        workingDir: '/tmp',
        session: makeSession({ cliId: 'claude', workingDir: '/tmp' }),
      });
      const deps = makeDeps(ds);
      let releaseGate!: () => void;
      const gateHeld = new Promise<void>(resolve => { releaseGate = resolve; });
      let gateEntered!: () => void;
      const entered = new Promise<void>(resolve => { gateEntered = resolve; });
      const peer = withBotTurnMutation(LARK_APP_ID, async () => {
        gateEntered();
        await gateHeld;
        ds.session.principalLaneQueuedTurns = [{ turnId: 'om_q2' } as any];
      });
      await entered;

      const repo = handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo /tmp'), deps, LARK_APP_ID);
      await Promise.resolve();
      releaseGate();
      await Promise.all([peer, repo]);

      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('排队中的消息');
      expect(said[0]).toContain('暂不能切换仓库');
      expect(said[0]).not.toContain('Codex App');
      expect(killWorker).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'switch_native_thread',
        expectedAction: '不能切换原生 thread',
        invoke: (ds: DaemonSession, deps: CommandHandlerDeps) => startCodexAppThreadSession({
          threadId: 'codex-thread-id',
          name: 'Imported Codex thread',
          preview: 'preview',
          cwd: '/local/codex-app',
        }, ds, deps, LARK_APP_ID),
      },
      {
        label: 'adopt_external',
        expectedAction: '不能切换到外部会话',
        invoke: (ds: DaemonSession, deps: CommandHandlerDeps) => startAdoptSession({
          source: 'tmux' as const,
          tmuxTarget: '0:1.0',
          cliPid: 4242,
          sessionId: 'host-cli',
          cliId: 'claude-code' as const,
          cwd: '/local/adopt',
          paneCols: 80,
          paneRows: 24,
        }, ds, deps, LARK_APP_ID),
      },
      {
        label: 'import_external',
        expectedAction: '不能导入外部会话',
        invoke: (ds: DaemonSession, deps: CommandHandlerDeps) => startResumeImportSession({
          cliSessionId: 'resume-id-1',
          cwd: '/local/import',
          title: 'Imported session',
          lastActivityAt: 1,
        }, ds, deps, LARK_APP_ID),
      },
      {
        label: 'switch_antigravity_shared',
        expectedAction: '不能切换 Antigravity 共享对话',
        invoke: (ds: DaemonSession, deps: CommandHandlerDeps) => startAntigravitySharedConversationSession({
          conversationId: 'de944915-f46a-444e-a8e1-70afdd4fb7c4',
          title: 'Shared Antigravity conversation',
        }, ds, deps, LARK_APP_ID, {
          transport: 'agy-connect',
          serverFile: '/tmp/agy-server.json',
          home: '/tmp/agy-home',
        }),
      },
    ])('uses owner-specific refusal wording on $label for non-Codex owners and Antigravity creating', async ({ expectedAction, invoke }) => {
      const queuedDs = makeDaemonSession({
        pendingRepo: false,
        workingDir: '/tmp',
        session: makeSession({
          cliId: 'claude',
          workingDir: '/tmp',
          principalLaneQueuedTurns: [{ turnId: 'om_lane_1' } as any],
        }),
      });
      const queuedDeps = makeDeps(queuedDs);
      await invoke(queuedDs, queuedDeps);

      const queuedReplies = vi.mocked(queuedDeps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(queuedReplies).toHaveLength(1);
      expect(queuedReplies[0]).toContain('排队中的消息');
      expect(queuedReplies[0]).toContain(expectedAction);
      expect(queuedReplies[0]).not.toContain('Codex App');
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(forkAdoptWorker).not.toHaveBeenCalled();
      expect(queuedDs.workingDir).toBe('/tmp');

      const creatingDs = makeDaemonSession({
        pendingRepo: false,
        workingDir: '/tmp',
        session: makeSession({
          cliId: 'antigravity',
          workingDir: '/tmp',
          antigravitySharedOpening: { phase: 'creating' } as any,
        }),
      });
      const creatingDeps = makeDeps(creatingDs);
      await invoke(creatingDs, creatingDeps);

      const creatingReplies = vi.mocked(creatingDeps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(creatingReplies).toHaveLength(1);
      expect(creatingReplies[0]).toContain('Antigravity 共享对话创建记录');
      expect(creatingReplies[0]).toContain(expectedAction);
      expect(creatingReplies[0]).not.toContain('Codex App');
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(forkAdoptWorker).not.toHaveBeenCalled();
      expect(creatingDs.workingDir).toBe('/tmp');
    });

    it('words a normal staged repo picker as a repo choice, not a queued todo', async () => {
      // Production's normal picker path sets pendingRepo and stages the opening
      // (stagePendingRepoSetup writes both queued=true and pendingRepoSetup).
      // pendingRepo makes onlyUnstartedOpeningHolds() false, so /restart reaches
      // the ownership guard instead of the missing-dir /repo interception.
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession({
        pendingRepo: true,
        worker: null,
        hasHistory: false,
        initialStartPending: false,
        workingDir: '/tmp',
        session: makeSession({
          queued: true,
          queuedPrompt: 'first prompt',
          pendingRepoSetup: { mode: 'picker', turnId: 'turn-1', prompt: 'first prompt' },
        } as any),
      });
      const deps = makeDeps(ds);
      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);
      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('仓库选择');
      expect(said[0]).not.toContain('排队中的待办');
      expect(requestSessionRestart).not.toHaveBeenCalled();
    });

    it('does not ask for a repo choice during auto-worktree preparation', async () => {
      // Auto-worktree staging already chose the repo (mode auto_worktree,
      // pendingRepo true, worktreeCreating). /restart must not re-request a pick.
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession({
        pendingRepo: true,
        worker: null,
        hasHistory: false,
        initialStartPending: false,
        workingDir: '/tmp',
        worktreeCreating: true,
        session: makeSession({
          queued: true,
          queuedPrompt: 'first prompt',
          pendingRepoSetup: { mode: 'auto_worktree', baseDir: '/tmp/proj', turnId: 'turn-1', prompt: 'first prompt' },
        } as any),
      });
      const deps = makeDeps(ds);
      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);
      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(said).toHaveLength(1);
      expect(said[0]).not.toContain('仓库选择');
      expect(requestSessionRestart).not.toHaveBeenCalled();
    });

    it('words the promoted pre-ACK window as the pending first message, not a repo pick', async () => {
      // After queuedForkSnapshot promotion: queued=false, activation head pending,
      // initialStartPending=true, pendingRepoSetup retained until adapter ACK.
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession({
        pendingRepo: true,
        worker: null,
        hasHistory: false,
        initialStartPending: true,
        workingDir: '/tmp',
        session: makeSession({
          queued: false,
          queuedActivationPending: true,
          pendingRepoSetup: { mode: 'picker', turnId: 'turn-1', prompt: 'first prompt' },
        } as any),
      });
      const deps = makeDeps(ds);
      await handleCommand('/restart', ROOT_ID, makeLarkMessage('/restart'), deps, LARK_APP_ID);
      const said = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('首条消息');
      expect(said[0]).not.toContain('仓库选择');
      expect(requestSessionRestart).not.toHaveBeenCalled();
    });

    it('should prompt to run /repo first when index given but no cached scan', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('请先执行 /repo');
    });

    it('should reject out-of-range index', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 5'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('序号超出范围');
    });

    it('should select project by index and create new session', async () => {
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
        { name: 'project-b', path: '/home/testuser/project-b', branch: 'dev' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 2'), deps, LARK_APP_ID);

      expect(ds.workingDir).toBe('/home/testuser/project-b');
      // ds.session is replaced by createSession result (pendingRepo is false → else branch)
      expect(closeWorkerPoolSession).toHaveBeenCalledWith('sess-001');
      expect(sessionStore.createSession).toHaveBeenCalledWith(
        CHAT_ID, ROOT_ID, 'project-b (dev)', 'group', undefined,
        { source: 'ordinary-feishu', replaces: expect.objectContaining({ sessionId: 'sess-001' }) },
      );
      expect(ds.session.sessionId).toBe('new-session-123');
      expect(ds.hasHistory).toBe(false);
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      expect(withActiveSessionKeyLock).toHaveBeenCalledWith(
        deps.activeSessions,
        sessionKey(ROOT_ID, LARK_APP_ID),
        expect.any(Function),
      );
    });

    it('keeps the old ZMX session active when repo-switch teardown is refused', async () => {
      const oldSession = makeSession({ backendType: 'zmx', workingDir: '/home/testuser/project-a' });
      const ds = makeDaemonSession({ pendingRepo: false, session: oldSession, repoCardMessageId: 'om_repo_card' });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-b', path: '/home/testuser/project-b', branch: 'dev' },
      ]);
      vi.mocked(teardownAuthoritativePersistentBackingBeforeClose).mockImplementationOnce(() => {
        throw new Error('zmx generation changed');
      });

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(teardownAuthoritativePersistentBackingBeforeClose).toHaveBeenCalledWith(ds);
      expect(killWorker).not.toHaveBeenCalled();
      expect(sessionStore.closeSession).not.toHaveBeenCalled();
      expect(sessionStore.createSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.session).toBe(oldSession);
      expect(ds.session.status).toBe('active');
      expect(ds.session.workingDir).toBe('/home/testuser/project-a');
      expect(ds.repoCardMessageId).toBe('om_repo_card');
      expect(vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join()).toContain('zmx generation changed');
    });

    it('mid-session chat switch preserves scope and the original message root', async () => {
      const originalRoot = 'om_original_chat_start';
      const ds = makeDaemonSession({
        pendingRepo: false,
        scope: 'chat',
        currentReplyTarget: {
          rootMessageId: 'om_old_reply_topic',
          turnId: 'turn-old',
          updatedAt: new Date().toISOString(),
        },
        replyThreadAliases: {
          om_old_reply_topic: {
            createdAt: new Date().toISOString(),
            lastUsedAt: new Date().toISOString(),
          },
        },
        streamCardReplyTargetKey: 'thread:om_old_reply_topic',
        session: makeSession({ scope: 'chat', rootMessageId: originalRoot }),
      });
      ds.session.currentReplyTarget = ds.currentReplyTarget;
      ds.session.replyThreadAliases = ds.replyThreadAliases;
      ds.session.streamCardReplyTargetKey = 'thread:om_old_reply_topic';
      const deps = makeDeps(ds);
      deps.activeSessions.clear();
      deps.activeSessions.set(sessionKey(CHAT_ID, LARK_APP_ID), ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
      ]);

      // A chat-scope command is routed with the oc_ chat anchor, not the
      // traceable om_ message root stored on Session.
      await handleCommand('/repo', CHAT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(sessionStore.createSession).toHaveBeenCalledWith(
        CHAT_ID, originalRoot, 'project-a (main)', 'group', 'chat',
        { source: 'ordinary-feishu', replaces: expect.objectContaining({ sessionId: 'sess-001' }) },
      );
      expect(ds.session.scope).toBe('chat');
      expect(ds.session.rootMessageId).toBe(originalRoot);
      expect(ds.currentReplyTarget).toBeUndefined();
      expect(ds.replyThreadAliases).toBeUndefined();
      expect(ds.streamCardReplyTargetKey).toBeUndefined();
      expect(ds.session.currentReplyTarget).toBeUndefined();
      expect(ds.session.replyThreadAliases).toBeUndefined();
      expect(ds.session.streamCardReplyTargetKey).toBeUndefined();
      const persisted = vi.mocked(sessionStore.updateSession).mock.calls.find(
        ([s]) => s.sessionId === 'new-session-123',
      )?.[0];
      expect(persisted).toEqual(expect.objectContaining({
        scope: 'chat',
        rootMessageId: originalRoot,
      }));
    });

    describe('OnlyLoops session commands', () => {
      beforeEach(() => {
        vi.mocked(sessionStore.createSessionWithOwnedMutation).mockImplementation((args, mutate) => {
          const session = sessionStore.createSession(args.chatId, args.rootMessageId, args.title, args.chatType, args.scope, args.intent);
          const rows = new Map<string, Session>();
          const result = mutate(rows, session);
          // Capture exactly what would be committed, before worker startup.
          return { session: structuredClone(session), rows, result };
        });
        vi.mocked(getBot).mockImplementation(((id?: string) => ({
          ...defaultGetBot(id), config: { ...defaultGetBot(id).config, cliId: 'onlyloops' },
        })) as typeof getBot);
        vi.mocked(forkWorker).mockImplementation((current, _prompt, _resume, options) => {
          current.worker = { killed: false, connected: true, send: vi.fn() } as unknown as DaemonSession['worker'];
          options?.onAdmission?.('accepted');
          return true;
        });
        vi.mocked(isP2pForceTopicRoot).mockReturnValue(false);
        onTestFinished(() => {
          vi.mocked(getBot).mockImplementation(defaultGetBot as typeof getBot);
          vi.mocked(isP2pForceTopicRoot).mockReturnValue(false);
        });
      });

      function live() {
        return makeDaemonSession({
          worker: { killed: false } as DaemonSession['worker'], workerReady: true, cliReady: true,
          lastScreenStatus: 'idle', workingDir: '/work/a', lastUserPrompt: 'old marker',
          session: makeSession({ cliId: 'onlyloops', cliSessionId: 'fl_previous', reasoningEffort: 'medium',
            modelPin: { model: 'group/model-a', source: 'command', setBy: 'ou_sender', setAt: new Date().toISOString() } }),
        });
      }

      it.each(['/new', '/clear'])('%s replaces the session on the same anchor without resuming history', async cmd => {
        const ds = live();
        const old = ds.session;
        const deps = makeDeps(ds);
        await handleCommand(cmd, ROOT_ID, makeLarkMessage(cmd), deps, LARK_APP_ID);
        expect(closeWorkerPoolSession).toHaveBeenCalledWith(old.sessionId);
        expect(ds.session.sessionId).not.toBe(old.sessionId);
        expect(ds.session).toMatchObject({ cliId: 'onlyloops', rootMessageId: ROOT_ID, workingDir: '/work/a',
          modelPin: old.modelPin, reasoningEffort: 'medium', initialUserTurnPending: true });
        expect(ds.session.title).toBe(old.title);
        expect(ds.session.cliSessionId).toBeUndefined();
        expect(old.cliSessionId).toBe('fl_previous');
        expect(ds.lastUserPrompt).toBeUndefined();
        expect(ds.hasHistory).toBe(false);
        const persisted = vi.mocked(sessionStore.createSessionWithOwnedMutation).mock.results[0]?.value.session;
        expect(persisted).toMatchObject({ workingDir: '/work/a', modelPin: old.modelPin, initialUserTurnPending: true });
        expect(forkWorker).toHaveBeenCalledWith(ds, '', false, { onAdmission: expect.any(Function) });
        expect(requestSessionRestart).not.toHaveBeenCalled();
      });

      it('refuses a busy, malformed or unauthorized reset without tearing down the worker', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        ds.lastScreenStatus = 'working';
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        ds.lastScreenStatus = 'idle';
        await handleCommand('/clear', ROOT_ID, makeLarkMessage('/clear example'), deps, LARK_APP_ID);
        vi.mocked(canOperate).mockReturnValueOnce(false);
        await handleCommand('/clear', ROOT_ID, makeLarkMessage('/clear'), deps, LARK_APP_ID);
        expect(teardownAuthoritativePersistentBackingBeforeClose).not.toHaveBeenCalled();
        expect(closeWorkerPoolSession).not.toHaveBeenCalled();
        expect(ds.session.cliSessionId).toBe('fl_previous');
      });

      it('rechecks busy state after waiting for the anchor lock', async () => {
        const ds = live();
        vi.mocked(withActiveSessionKeyLock).mockImplementationOnce(async (_sessions, _key, fn) => {
          ds.lastScreenStatus = 'working';
          return fn();
        });
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), makeDeps(ds), LARK_APP_ID);
        expect(withActiveSessionKeyLock).toHaveBeenCalled();
        expect(closeWorkerPoolSession).not.toHaveBeenCalled();
        expect(teardownAuthoritativePersistentBackingBeforeClose).not.toHaveBeenCalled();
      });

      it('does not publish or start a partial replacement when its transaction fails', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        vi.mocked(sessionStore.createSessionWithOwnedMutation).mockImplementationOnce(() => { throw new Error('write failed'); });
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        expect(closeWorkerPoolSession).toHaveBeenCalledOnce();
        expect(deps.activeSessions.size).toBe(0);
        expect(ds.session.cliSessionId).toBe('fl_previous');
        expect(forkWorker).not.toHaveBeenCalled();
        expect(deliverEphemeralOrReply).toHaveBeenCalledOnce();
      });

      it('reports a refused worker start without reattaching the old conversation', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockReturnValueOnce(false);
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        expect(ds.session.cliSessionId).toBeUndefined();
        expect(ds.session.initialUserTurnPending).toBe(true);
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_start_failed'));
      });

      it('reports a true return with rejected admission as a failed start and delivers recovery', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockImplementationOnce((current, _prompt, _resume, options) => {
          current.worker = null;
          options?.onAdmission?.('rejected');
          return true;
        });
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_start_failed'));
        expect(deliverEphemeralOrReply).toHaveBeenCalledOnce();
      });

      it('reports a synchronous worker-start exception and delivers recovery', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockImplementationOnce((current) => {
          current.worker = null;
          throw new Error('synthetic launch failure');
        });
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_start_failed'));
        expect(deliverEphemeralOrReply).toHaveBeenCalledOnce();
      });

      it('does not claim a deferred start succeeded and reports a later rejection', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        let notify!: (value: WorkerForkAdmission) => void;
        vi.mocked(forkWorker).mockImplementationOnce((current, _prompt, _resume, options) => {
          current.worker = null;
          notify = options!.onAdmission!;
          notify('deferred');
          return true;
        });
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_deferred'));
        expect(vi.mocked(deps.sessionReply).mock.calls.some(call => call[1] === t('cmd.onlyloops.reset_done'))).toBe(false);
        notify('rejected');
        await vi.waitFor(() => {
          expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_start_failed'));
        });
        expect(deliverEphemeralOrReply).toHaveBeenCalledOnce();
      });

      it('rejects another reset while deferred and isolates the old rejection by turn', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        let notify!: (value: WorkerForkAdmission) => void;
        vi.mocked(forkWorker).mockImplementationOnce((current, _prompt, _resume, options) => {
          current.worker = null;
          notify = options!.onAdmission!;
          notify('deferred');
          return true;
        });
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        await handleCommand('/clear', ROOT_ID, makeLarkMessage('/clear', { messageId: 'msg_reset_2' }), deps, LARK_APP_ID);
        expect(closeWorkerPoolSession).toHaveBeenCalledOnce();
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_inflight'));
        notify('rejected');
        await vi.waitFor(() => {
          expect(vi.mocked(deps.sessionReply).mock.calls.some(call => call[4] === 'msg_001'
            && call[1] === t('cmd.onlyloops.reset_start_failed'))).toBe(true);
        });
        expect(vi.mocked(deps.sessionReply).mock.calls.some(call => call[4] === 'msg_reset_2'
          && call[1] === t('cmd.onlyloops.reset_start_failed'))).toBe(false);
      });

      it('does not replace the session when close is refused', async () => {
        const ds = live();
        vi.mocked(closeWorkerPoolSession).mockResolvedValueOnce({ ok: false, error: 'remote_shutdown_fence_in_progress', alreadyClosed: false, retryable: true });
        await handleCommand('/clear', ROOT_ID, makeLarkMessage('/clear'), makeDeps(ds), LARK_APP_ID);
        expect(closeWorkerPoolSession).toHaveBeenCalledOnce();
        expect(forkWorker).not.toHaveBeenCalled();
        expect(ds.session.cliSessionId).toBe('fl_previous');
      });

      it.each([
        { name: '/fork child', forkedFrom: 'parent-session' },
        { name: 'plain /t topic', forkedFrom: undefined },
      ])('refuses reset without deleting the $name marker', async ({ forkedFrom }) => {
        const ds = live();
        ds.chatType = 'p2p';
        ds.session.chatType = 'p2p';
        ds.session.scope = 'thread';
        ds.session.forkedFrom = forkedFrom;
        vi.mocked(isP2pForceTopicRoot).mockReturnValue(true);
        const deps = makeDeps(ds);
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        expect(closeWorkerPoolSession).not.toHaveBeenCalled();
        expect(forkWorker).not.toHaveBeenCalled();
        expect(removeP2pForceTopicRoot).not.toHaveBeenCalled();
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_unsupported'));
      });

      it('refuses a p2p fork child even when its marker is already missing', async () => {
        const ds = live();
        ds.chatType = 'p2p';
        ds.session.chatType = 'p2p';
        ds.session.scope = 'thread';
        ds.session.forkedFrom = 'parent-session';
        const deps = makeDeps(ds);
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        expect(closeWorkerPoolSession).not.toHaveBeenCalled();
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(t('cmd.onlyloops.reset_unsupported'));
      });

      it('preserves frozen launch identity and title provenance, then queues native rename', async () => {
        const ds = live();
        const cliRuntime = {
          id: 'onlyloops', displayName: 'OnlyLoops', executable: '/old/onlyloops', source: 'legacy-path', update: {},
        } as const;
        Object.assign(ds.session, {
          agentFrozen: true, cliRuntime, cliPathOverride: '/old/onlyloops', cliConfigDir: '/old/config',
          wrapperCli: 'old-wrapper', cliLaunchMode: 'forge-traex', modelBackendVariant: 'max',
          ownerUnionId: 'on_owner', title: 'Release', titleSource: 'user', titleUpdatedAt: '2026-12-16T00:00:00.000Z',
          nativeSessionTitle: 'Release', nativeSessionTitleUserDefined: true,
        });
        const deps = makeDeps(ds);
        await handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID);
        expect(ds.session).toMatchObject({
          agentFrozen: true, cliRuntime, cliPathOverride: '/old/onlyloops', cliConfigDir: '/old/config',
          wrapperCli: 'old-wrapper', cliLaunchMode: 'forge-traex', modelBackendVariant: 'max',
          ownerUnionId: 'on_owner', title: 'Release', titleSource: 'user', titleUpdatedAt: '2026-12-16T00:00:00.000Z',
          nativeSessionTitle: 'Release', nativeSessionTitleUserDefined: true,
        });
        expect(ds.session.cliRuntime).not.toBe(cliRuntime);
        expect(ds.worker!.send).toHaveBeenCalledWith({ type: 'rename_session', title: 'Release' });
        const actual = await vi.importActual<typeof import('../src/core/worker-pool.js')>('../src/core/worker-pool.js');
        const resolved = actual.__testOnly_sessionAgentConfig(ds, {
          cliId: 'onlyloops', cliPathOverride: '/new/onlyloops', cliConfigDir: '/new/config', model: 'auto',
        });
        expect(resolved).toMatchObject({ cliPathOverride: '/old/onlyloops', cliConfigDir: '/old/config' });
      });

      it.each(['/new', '/clear', '/model'])('respects disabled command %s', async cmd => {
        const ds = live();
        const bot = getBot(LARK_APP_ID);
        vi.mocked(getBot).mockReturnValue({ ...bot, config: { ...bot.config, disabledPassthroughCommands: [cmd] } });
        await handleCommand(cmd, ROOT_ID, makeLarkMessage(cmd === '/model' ? '/model x' : cmd), makeDeps(ds), LARK_APP_ID);
        expect(closeWorkerPoolSession).not.toHaveBeenCalled();
        expect(writeSessionModelPin).not.toHaveBeenCalled();
      });

      it('scopes bare /model to this session even when invoked at chat top level', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        deps.invocationContext = 'new-topic';
        const picker = await import('../src/im/lark/session-model-picker.js');
        const show = vi.spyOn(picker, 'showSessionModelPicker').mockResolvedValue(undefined);
        onTestFinished(() => { show.mockRestore(); });
        await handleCommand('/model', ROOT_ID, makeLarkMessage('/model'), deps, LARK_APP_ID);
        expect(show.mock.calls[0]?.[0]).toBe(ds);
        expect(writeSessionModelPin).not.toHaveBeenCalled();
      });

      it('switches OnlyLoops via /model and rolls back an unsupported selection', async () => {
        const ds = live();
        const deps = makeDeps(ds);
        await handleCommand('/model', ROOT_ID, makeLarkMessage('/model group/model-b'), deps, LARK_APP_ID);
        expect(updateOnlyLoopsRuntimeConfig).toHaveBeenCalledWith(ds);
        expect(ds.session.modelPin?.model).toBe('group/model-b');
        vi.mocked(updateOnlyLoopsRuntimeConfig).mockResolvedValueOnce({ status: 'invalid' });
        await handleCommand('/model', ROOT_ID, makeLarkMessage('/model unknown'), deps, LARK_APP_ID);
        expect(ds.session.modelPin?.model).toBe('group/model-b');
        expect(requestSessionRestart).not.toHaveBeenCalled();
      });

      it('serializes concurrent /new and /clear so the anchor is replaced exactly once', async () => {
        const realLock = await import('../src/core/active-session-key-lock.js');
        vi.mocked(withActiveSessionKeyLock).mockImplementation(realLock.withActiveSessionKeyLock as any);
        vi.mocked(closeWorkerPoolSession).mockImplementation(async () => {
          await new Promise(resolve => setTimeout(resolve, 20));
          return { ok: true, outcome: 'closed' } as CloseSessionResult;
        });
        for (let round = 0; round < 5; round++) {
          vi.clearAllMocks();
          const ds = live();
          const deps = makeDeps(ds);
          const oldId = ds.session.sessionId;
          const outcomes = await Promise.allSettled([
            handleCommand('/new', ROOT_ID, makeLarkMessage('/new'), deps, LARK_APP_ID),
            handleCommand('/clear', ROOT_ID, makeLarkMessage('/clear'), deps, LARK_APP_ID),
          ]);
          expect(outcomes.every(o => o.status === 'fulfilled')).toBe(true);
          expect(closeWorkerPoolSession).toHaveBeenCalledTimes(1);
          expect(forkWorker).toHaveBeenCalledTimes(1);
          expect(ds.session.sessionId).not.toBe(oldId);
          expect(deps.activeSessions.size).toBe(1);
          expect([...deps.activeSessions.values()][0]).toBe(ds);
        }
      });
    });

    it('mid-session switch should persist workingDir + larkAppId on the new session', async () => {
      // Regression for the daemon-restart crash: when /repo N switches repos
      // mid-session, the NEW session record (returned by createSession) must
      // carry workingDir so a later restore() doesn't fall back to the bot's
      // default cwd and break `claude --resume`.
      const ds = makeDaemonSession({ pendingRepo: false });
      ds.session.workingDirSource = 'bot-default';
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(ds.session.workingDirSource).toBe('pinned');
      expect(ds.session.workingDir).toBe('/home/testuser/project-a');
      expect(ds.session.larkAppId).toBe(LARK_APP_ID);
      // updateSession must be called AFTER createSession with workingDir set.
      const updateCalls = vi.mocked(sessionStore.updateSession).mock.calls;
      const newSessionUpdate = updateCalls.find(
        ([s]) => s.sessionId === 'new-session-123',
      );
      expect(newSessionUpdate, 'updateSession was never called with the new session').toBeDefined();
      expect(newSessionUpdate![0].workingDir).toBe('/home/testuser/project-a');
      expect(newSessionUpdate![0].durablePrimaryPredecessor).toBeUndefined();
    });

    it('persists the primary predecessor before starting the replacement worker', async () => {
      const registration = vi.spyOn(primaryContracts, 'sessionContractPrimary').mockReturnValue({} as never);
      try {
        const ds = makeDaemonSession({ pendingRepo: false });
        const predecessor = { sessionId: ds.session.sessionId, contractRevision: 7 };
        // Closing the contract is what produces the revision the replacement
        // may take over; the open contract is still behind it.
        ds.session.sessionRuntimeContract = { session: { revision: predecessor.contractRevision - 1 } } as never;
        const close = vi.mocked(closeWorkerPoolSession).getMockImplementation()!;
        vi.mocked(closeWorkerPoolSession).mockImplementationOnce(async (...args) => {
          // The close's final checkpoint mirrors onto whichever record is
          // current, which may be a same-id object swapped in while it ran.
          ds.session = { ...ds.session,
            sessionRuntimeContract: { session: { revision: predecessor.contractRevision } } as never };
          return close(...args);
        });
        const deps = makeDeps(ds);
        deps.lastRepoScan.set(CHAT_ID, [
          { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
        ]);
        let persisted: typeof ds.session.durablePrimaryPredecessor;
        const observedAtFork: Array<typeof persisted> = [];
        vi.mocked(sessionStore.updateSession).mockImplementationOnce(session => {
          persisted = session.durablePrimaryPredecessor;
        });
        vi.mocked(forkWorker).mockImplementationOnce(() => {
          observedAtFork.push(persisted);
        });

        await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

        expect(forkWorker).toHaveBeenCalledOnce();
        expect(observedAtFork).toEqual([predecessor]);
        expect(ds.session.durablePrimaryPredecessor).toEqual(predecessor);
      } finally { registration.mockRestore(); }
    });

    it('mid-session switch empty-starts the replacement CLI and marks its first turn pending', async () => {
      // A repo switch closes the old session and boots a BRAND-NEW CLI with an
      // empty prompt. That fresh CLI has never seen the botmux opening context,
      // so the next real business message must be built as a new topic — same
      // invariant as the pending-repo empty start.
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
      ]);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      expect(ds.hasHistory).toBe(false);
      expect(ds.session.initialUserTurnPending).toBe(true);
    });

    it('should show project list card when called without argument', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(scanMultipleProjects).mockReturnValue([
        { name: 'proj', path: '/home/testuser/proj', branch: 'main' },
      ]);

      const ds = makeDaemonSession({ worker: null });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.any(String),
        'interactive',
        LARK_APP_ID,
        'msg_001',
      );
    });

    it('should omit worktrees from the project list when global repoPickerMode is repos', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(repoPickerScanOptions).mockReturnValue({ includeWorktrees: false });
      vi.mocked(scanMultipleProjects).mockReturnValue([
        { name: 'proj', path: '/home/testuser/proj', branch: 'main' },
      ]);

      const ds = makeDaemonSession({ worker: null });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(scanMultipleProjects).toHaveBeenCalledWith(
        ['/home/testuser'],
        3,
        expect.objectContaining({
          includeWorktrees: false,
          onBudgetExceeded: expect.any(Function),
        }),
      );
    });

    // ── Scan-budget prompts (behavioural, not just wiring) ──────────────────
    // These fire the onBudgetExceeded callback the handler passes in and assert
    // the USER-VISIBLE consequence. A mutation that keeps the callback wired but
    // empties its body (`() => {}`) leaves scanBudgetHit false, so both prompts
    // vanish — and both of these tests must go red. (The `expect.any(Function)`
    // wiring check above cannot catch that; this is the rev1 false-green lesson.)
    it('budget hit with zero repos → warns to narrow the root and sends NO card', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      // scan bailed at the budget before finding anything: empty list + callback.
      vi.mocked(scanMultipleProjects).mockImplementation(((_dirs: any, _depth: any, options: any) => {
        options?.onBudgetExceeded?.({ reason: 'dirs', dirsVisited: 4000, baseDir: '/home/testuser' });
        return [];
      }) as any);

      const ds = makeDaemonSession({ worker: null });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      // t() returns the resolved zh string here, so assert on stable fragments
      // that are UNIQUE to each i18n key (avoids brittle full-text matching).
      // scan_budget_no_repos: "…已在到达上限后中止，未发现 git 仓库。"
      // no_git_repos:         "在 {dirs} 下未找到 git 仓库。"
      const replies = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1] as string);
      // Must warn with the budget-specific message (mentions 中止 / 收窄根目录)…
      expect(replies.some(c => typeof c === 'string' && c.includes('到达上限后中止') && c.includes('未发现 git 仓库'))).toBe(true);
      // …and must NOT have fallen through to the plain "未找到 git 仓库" empty message.
      expect(replies.some(c => typeof c === 'string' && c.includes('下未找到 git 仓库'))).toBe(false);
      // …nor sent an interactive repo-selection card (there are no repos to pick).
      const sentCard = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls
        .some(c => c[2] === 'interactive');
      expect(sentCard).toBe(false);
    });

    it('budget hit with a partial list → sends the "incomplete" notice BEFORE the card', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      // scan found one repo but tripped the budget: partial list + callback.
      vi.mocked(scanMultipleProjects).mockImplementation(((_dirs: any, _depth: any, options: any) => {
        options?.onBudgetExceeded?.({ reason: 'time', dirsVisited: 12, baseDir: '/home/testuser' });
        return [{ name: 'proj', path: '/home/testuser/proj', branch: 'main' }];
      }) as any);

      const ds = makeDaemonSession({ worker: null });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      const calls = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls;
      // scan_budget_partial is the only message containing "列表可能不完整".
      const partialIdx = calls.findIndex(c => typeof c[1] === 'string' && (c[1] as string).includes('列表可能不完整'));
      const cardIdx = calls.findIndex(c => c[2] === 'interactive');
      // Both must happen…
      expect(partialIdx).toBeGreaterThanOrEqual(0);
      expect(cardIdx).toBeGreaterThanOrEqual(0);
      // …and the "may be incomplete" notice must precede the card.
      expect(partialIdx).toBeLessThan(cardIdx);
    });

    it('should resolve a first-level project name and switch repo (mid-session)', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(describeProjectDir).mockReturnValueOnce({ name: 'payments', branch: 'main' });
      const ds = makeDaemonSession({ pendingRepo: false, repoCardMessageId: 'om_card' });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo payments'), deps, LARK_APP_ID);

      expect(scanMultipleProjects).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe('/home/testuser/payments');
      expect(sessionStore.createSession).toHaveBeenCalledWith(
        CHAT_ID, ROOT_ID, 'payments (main)', 'group', undefined,
        { source: 'ordinary-feishu', replaces: expect.objectContaining({ sessionId: 'sess-001' }) },
      );
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      // the pending repo-selection card must be withdrawn after resolving
      expect(deleteMessage).toHaveBeenCalledWith(LARK_APP_ID, 'om_card');
      expect(ds.repoCardMessageId).toBeUndefined();
    });

    it('`/repo <name>` as the first message empty-starts and marks the first turn pending', async () => {
      // The literal repro: a brand-new topic whose FIRST message is `/repo
      // homelab`. daemon.ts seeds pendingRepo + pendingPrompt:'' (the message IS
      // the command), so the CLI boots idle — and the user's next message must
      // still arrive as a new-topic opening.
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(scanMultipleProjects).mockReturnValue([
        { name: 'homelab', path: '/home/testuser/homelab', branch: 'main' },
      ]);
      const ds = makeDaemonSession({ pendingRepo: true, pendingPrompt: '', worker: null });
      ds.session.workingDirSource = 'bot-default';
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo homelab'), deps, LARK_APP_ID);

      expect(ds.session.workingDirSource).toBe('pinned');
      expect(ds.workingDir).toBe('/home/testuser/homelab');
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      expect(buildNewTopicCliInput).not.toHaveBeenCalled();
      expect(sessionStore.createSession).not.toHaveBeenCalled(); // pending path, not a switch
      expect(ds.pendingRepo).toBe(false);
      expect(ds.session.initialUserTurnPending).toBe(true);
    });



    it('rolls back the prior workingDirSource when a `/repo <name>` launch is rejected', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(scanMultipleProjects).mockReturnValue([
        { name: 'homelab', path: '/home/testuser/homelab', branch: 'main' },
      ]);
      const priorDir = '/home/testuser/prior-default';
      const ds = makeDaemonSession({ pendingRepo: true, pendingPrompt: '', worker: null, workingDir: priorDir });
      ds.session.workingDir = priorDir;
      ds.session.workingDirSource = 'bot-default';
      const deps = makeDeps(ds);
      vi.mocked(forkWorker).mockReturnValueOnce(false);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo homelab'), deps, LARK_APP_ID);

      // The failed selection must restore both the path and its source so a
      // rejected launch does not permanently pin a default-following session.
      expect(ds.workingDir).toBe(priorDir);
      expect(ds.session.workingDir).toBe(priorDir);
      expect(ds.session.workingDirSource).toBe('bot-default');
      expect(ds.pendingRepo).toBe(true);
    });

    it('`/repo here` starts a pending session in its already-pinned current directory', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '',
        worker: null,
        workingDir: '/home/testuser/current-chat-repo',
      });
      ds.session.workingDir = '/home/testuser/current-chat-repo';
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo here'), deps, LARK_APP_ID);

      expect(ds.workingDir).toBe('/home/testuser/current-chat-repo');
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      expect(scanMultipleProjects).not.toHaveBeenCalled();
      expect(sessionStore.createSession).not.toHaveBeenCalled();
      expect(ds.pendingRepo).toBe(false);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('current-chat-repo');
    });



    it('`/repo here` can inherit a sibling chat-scope session directory for a fresh topic', async () => {
      vi.mocked(sessionStore.findActiveChatScopeSessionsByChat).mockReturnValueOnce([{
        sessionId: 'peer-chat-session',
        chatId: CHAT_ID,
        rootMessageId: CHAT_ID,
        title: 'peer',
        status: 'active',
        createdAt: new Date().toISOString(),
        larkAppId: 'app-2',
        scope: 'chat',
        chatType: 'group',
        workingDir: '/home/testuser/current-chat-repo',
      } as any]);
      const ds = makeDaemonSession({ pendingRepo: true, pendingPrompt: '', worker: null });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo here'), deps, LARK_APP_ID);

      expect(ds.workingDir).toBe('/home/testuser/current-chat-repo');
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      expect(scanMultipleProjects).not.toHaveBeenCalled();
      expect(ds.pendingRepo).toBe(false);
    });

    it('`/repo here` reports a clear error when no current directory is pinned', async () => {
      const ds = makeDaemonSession({ pendingRepo: true, pendingPrompt: '', worker: null });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo here'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('当前群聊还没有可复用的工作目录');
      expect(forkWorker).not.toHaveBeenCalled();
      expect(scanMultipleProjects).not.toHaveBeenCalled();
    });

    it('should reply path_not_found when the arg resolves to nothing', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(scanMultipleProjects).mockReturnValue([]);
      vi.mocked(statSync).mockImplementation(() => { throw new Error('ENOENT'); });
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);

      try {
        await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo ./nope'), deps, LARK_APP_ID);
      } finally {
        // restore the shared statSync mock for subsequent tests
        vi.mocked(statSync).mockReturnValue({ isDirectory: () => true } as any);
      }

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('找不到目录或项目');
      expect(forkWorker).not.toHaveBeenCalled();
      expect(sessionStore.createSession).not.toHaveBeenCalled();
    });
  });

  // ─── /repo wt — worktree creation entry ────────────────────────────────────

  describe('/repo wt', () => {
    const SCAN = [{ name: 'project-a', path: '/home/testuser/project-a', branch: 'main' }];
    const CREATION = { path: '/home/testuser/project-a-wt-1', branch: 'wt/1', baseRef: 'origin/main' };

    it('creates a worktree off the picked repo and commits the selection', async () => {
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);
      vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

      expect(createRepoWorktree).toHaveBeenCalledWith('/home/testuser/project-a', {
        branch: undefined,
        slug: 'test-session',
      });
      expect(ds.workingDir).toBe('/home/testuser/project-a-wt-1');
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      expect(ds.worktreeCreating).toBe(false);
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(replies).toContain('worktree 已创建');
    });

    it('redacts host paths in /repo wt replies and the mid-session closed card for a group (#4961)', async () => {
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      try {
        const oldWt = '/data00/secret-old-wt-abc';
        const ds = makeDaemonSession({ pendingRepo: false, chatType: 'group', workingDir: oldWt });
        ds.session.workingDir = oldWt;
        const deps = makeDeps(ds);
        deps.lastRepoScan.set(CHAT_ID, SCAN as any);
        vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);
        // The global closed-card mock omits the cwd; make THIS case render the
        // old workingDir so the visible-card scrub wiring is positively pinned.
        vi.mocked(buildSessionClosedCard).mockImplementationOnce((...args: any[]) =>
          JSON.stringify({ elements: [{ tag: 'markdown', content: `📁 工作目录：\`${args[4]}\`` }] }));

        await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

        // The deliverEphemeralOrReply stub invokes the visible reply fallback,
        // so the mid-session closed card is included in sessionReply calls.
        const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
        expect(replies).not.toContain('/home/testuser/project-a-wt-1');
        expect(replies).not.toContain('/home/testuser/project-a');
        expect(replies).not.toContain(oldWt);
        // Branch/base signal stays useful.
        expect(replies).toContain('wt/1');
      } finally {
        restoreResolver();
      }
    });

    it('masks a space-containing generated target in /repo wt failure receipts via error path (Kimi R2 P2-1)', async () => {
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      try {
        const ds = makeDaemonSession({ pendingRepo: false, chatType: 'group' });
        const deps = makeDeps(ds);
        deps.lastRepoScan.set(CHAT_ID, SCAN as any);
        const wtPath = '/data00/Secret Team/project-a-wt-1';
        const err = Object.assign(new Error(`worktree target already exists: ${wtPath}`), { worktreePath: wtPath });
        vi.mocked(createRepoWorktree).mockRejectedValueOnce(err);

        await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

        const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
        expect(replies).toContain('worktree');
        expect(replies).not.toContain('Secret Team');
        expect(replies).not.toContain('project-a-wt-1');
        expect(replies).not.toMatch(/Team\/project-a/);
      } finally {
        restoreResolver();
      }
    });

    it('keeps raw /repo wt paths for a strict admin in a private chat (#4961)', async () => {
      const restoreResolver = setHideLocalAddressesResolver(() => true);
      vi.mocked(getBot).mockImplementation(((id: string = LARK_APP_ID) => ({
        botName: 'Bot',
        config: { larkAppId: id, cliId: 'claude-code' },
        resolvedAllowedUsers: ['ou_sender'],
      })) as any);
      try {
        const ds = makeDaemonSession({ pendingRepo: false, chatType: 'p2p' });
        const deps = makeDeps(ds);
        deps.lastRepoScan.set(CHAT_ID, SCAN as any);
        vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);

        await handleCommand('/repo', ROOT_ID,
          makeLarkMessage('/repo wt 1', { senderId: 'ou_sender' }), deps, LARK_APP_ID);

        const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join('\n');
        expect(replies).toContain('/home/testuser/project-a-wt-1');
      } finally {
        restoreResolver();
        vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      }
    });

    it('keeps an explicit branch instead of auto semantic naming', async () => {
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);
      vi.mocked(createRepoWorktree).mockResolvedValue({ ...CREATION, branch: 'feat/manual' });

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1 feat/manual'), deps, LARK_APP_ID);

      expect(createRepoWorktree).toHaveBeenCalledWith('/home/testuser/project-a', {
        branch: 'feat/manual',
        slug: undefined,
      });
    });

    it('does not push when an invalid codex-app + riff pair resolves to the local default', async () => {
      vi.mocked(getBot).mockImplementation(((id: string = LARK_APP_ID) => ({
        botName: 'Codex App',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'codex-app',
          backendType: 'riff',
          workingDir: '~/projects',
          workingDirs: ['~/projects'],
        },
      })) as any);
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);
      vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

      expect(pushWorktreeBranch).not.toHaveBeenCalled();
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
    });

    it('pushes when a Riff CLI with a stale local backend resolves back to Riff', async () => {
      vi.mocked(getBot).mockImplementation(((id: string = LARK_APP_ID) => ({
        botName: 'Riff',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'riff',
          backendType: 'pty',
          workingDir: '~/projects',
          workingDirs: ['~/projects'],
        },
      })) as any);
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);
      vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

      expect(pushWorktreeBranch).toHaveBeenCalledOnce();
      expect(pushWorktreeBranch).toHaveBeenCalledWith(CREATION.path, CREATION.branch);
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
    });

    it('holds the in-flight lock through the created-notice reply (post-git window)', async () => {
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);
      vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);
      // Park the FIRST run inside its created-notice reply, then fire a second
      // /repo wt — it must bounce off the lock instead of starting another git.
      let releaseReply: (() => void) | undefined;
      vi.mocked(deps.sessionReply).mockImplementation(async (_root, text) => {
        if (typeof text === 'string' && text.includes('worktree 已创建：') && !releaseReply) {
          return new Promise<string>(res => { releaseReply = () => res('reply-msg-id'); });
        }
        return 'reply-msg-id';
      });

      const first = handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);
      await vi.waitFor(() => expect(releaseReply).toBeTruthy());
      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

      expect(createRepoWorktree).toHaveBeenCalledTimes(1);
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(replies).toContain('已有一个 worktree 正在创建');

      releaseReply!();
      await first;
      expect(ds.worktreeCreating).toBe(false);
      expect(forkWorker).toHaveBeenCalledTimes(1);
    });

    it('re-checks the session generation after the created notice (during-reply window)', async () => {
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);
      vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);
      // Another selection swaps the session while the created notice is in flight.
      vi.mocked(deps.sessionReply).mockImplementation(async (_root, text) => {
        if (typeof text === 'string' && text.includes('worktree 已创建：') && ds.session.sessionId !== 'hijacked') {
          ds.session = { ...ds.session, sessionId: 'hijacked' };
        }
        return 'reply-msg-id';
      });

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

      expect(forkWorker).not.toHaveBeenCalled();
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBeUndefined();
      expect(ds.worktreeCreating).toBe(false);
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(replies).toContain('未自动切换');
    });

    it('blocks a plain numeric selection while a worktree is in flight', async () => {
      const ds = makeDaemonSession({ pendingRepo: false, worktreeCreating: true });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);

      expect(forkWorker).not.toHaveBeenCalled();
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBeUndefined();
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(replies).toContain('已有一个 worktree 正在创建');
    });

    it('blocks the bare-/repo pending launch while a worktree is in flight', async () => {
      const ds = makeDaemonSession({ pendingRepo: true, worktreeCreating: true });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.pendingRepo).toBe(true); // not consumed
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(replies).toContain('已有一个 worktree 正在创建');
    });

    it('aborts the pending fork when the session is /close\'d during prompt prep (last-line defence)', async () => {
      const ds = makeDaemonSession({ pendingRepo: true, pendingPrompt: 'hello world' });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);
      vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);
      // /close lands inside forkPendingCli's prompt prep — deletes the
      // active-map entry but mutates neither sessionId nor pendingRepo; only
      // the pre-fork identity check can stop the fork.
      vi.mocked(getAvailableBots).mockImplementationOnce(async () => {
        deps.activeSessions.delete(sessionKey(ROOT_ID, LARK_APP_ID));
        return [];
      });

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.worktreeCreating).toBe(false);
    });

    it('reports a commit failure as a switch failure — the worktree exists by then', async () => {
      const ds = makeDaemonSession({ pendingRepo: false });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, SCAN as any);
      vi.mocked(createRepoWorktree).mockResolvedValue(CREATION);
      vi.mocked(forkWorker).mockImplementationOnce(() => { throw new Error('fork boom'); });

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo wt 1'), deps, LARK_APP_ID);

      expect(ds.worktreeCreating).toBe(false);
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(replies).toContain('自动切换失败');
      expect(replies).toContain('fork boom');
      expect(replies).not.toContain('创建 worktree 失败');
    });
  });

  // ─── bare /repo while pending (replaces the old /skip command) ────────────

  describe('/repo (bare) while pending', () => {
    it('retains the opening reservation and buffers when forkWorker fails before accept', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        initialStartPending: true,
        pendingPrompt: 'first prompt',
        pendingFollowUps: ['buffered follow-up'],
      });
      const deps = makeDeps(ds);
      vi.mocked(forkWorker).mockImplementationOnce(() => {
        expect(ds.pendingRepo).toBe(true);
        expect(ds.initialStartPending).toBe(true);
        expect(ds.pendingPrompt).toBe('first prompt');
        expect(ds.pendingFollowUps).toEqual(['buffered follow-up']);
        throw new Error('fork preaccept failed');
      });

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(ds.pendingRepo).toBe(true);
      expect(ds.initialStartPending).toBe(true);
      expect(ds.pendingPrompt).toBe('first prompt');
      expect(ds.pendingFollowUps).toEqual(['buffered follow-up']);
      expect(deleteMessage).not.toHaveBeenCalled();
    });

    it('retries /repo after a synchronous first Riff fork failure stamps the backend', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        initialStartPending: true,
        pendingPrompt: 'first prompt',
        worker: null,
      });
      const deps = makeDeps(ds);
      vi.mocked(forkWorker)
        .mockImplementationOnce(() => {
          ds.session.backendType = 'riff';
          ds.initConfig = { backendType: 'riff' } as any;
          throw new Error('riff child fork failed');
        })
        .mockImplementationOnce(() => {});

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);
      expect(ds.pendingRepo).toBe(true);
      expect(ds.worker).toBeNull();
      expect(ds.session.backendType).toBe('riff');

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(forkWorker).toHaveBeenCalledTimes(2);
      expect(ds.pendingRepo).toBe(false);
      expect(vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join()).not.toContain('/close');
    });

    it('should boot the CLI idle (no prompt submitted) when launched via /repo itself', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '',
        pendingTurnId: 'om_repo_command_only',
        repoCardMessageId: 'om_card',
      });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      // No buffered message → spawn idle with an empty prompt so the user's NEXT
      // message becomes the first prompt (not an empty/boilerplate user_message).
      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      expect(buildNewTopicPrompt).not.toHaveBeenCalled();
      // …and that NEXT message must still get the full new-topic opening, so the
      // empty start has to leave a durable, persisted marker behind.
      expect(ds.session.initialUserTurnPending).toBe(true);
      expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
      expect(killWorker).not.toHaveBeenCalled();
      expect(sessionStore.createSession).not.toHaveBeenCalled();
      // Cleared pending state + withdrew the (already-sent) card.
      expect(ds.pendingRepo).toBe(false);
      expect(ds.pendingPrompt).toBeUndefined();
      expect(ds.pendingTurnId).toBeUndefined();
      expect(deleteMessage).toHaveBeenCalledWith(LARK_APP_ID, 'om_card');
      expect(ds.repoCardMessageId).toBeUndefined();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已直接开启会话');
      // Did NOT fall through to the card-display scan path.
      expect(scanMultipleProjects).not.toHaveBeenCalled();
    });

    it('bare /repo does not pin the default workingDir onto the session record', async () => {
      // Text twin of skip_repo: launch in default cwd without persisting it, so
      // sibling bots still get their own repo card instead of inheriting HOME.
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '',
        repoCardMessageId: 'om_card',
      });
      ds.workingDir = undefined;
      ds.session.workingDir = undefined;
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(ds.workingDir).toBeUndefined();
      expect(ds.session.workingDir).toBeUndefined();
    });

    it('holds the pending claim through confirmation so a second /repo cannot mid-session-switch', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: 'hello world',
        pendingTurnId: 'om_first_turn',
        repoCardMessageId: 'om_card',
      });
      const deps = makeDeps(ds);
      deps.lastRepoScan.set(CHAT_ID, [
        { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
        { name: 'project-b', path: '/home/testuser/project-b', branch: 'dev' },
      ]);
      let releaseReply: (() => void) | undefined;
      vi.mocked(deps.sessionReply).mockImplementation(async (_root, text) => {
        if (typeof text === 'string' && text.includes('已选择') && !releaseReply) {
          return new Promise<string>(res => { releaseReply = () => res('reply-msg-id'); });
        }
        return 'reply-msg-id';
      });

      const first = handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), deps, LARK_APP_ID);
      await vi.waitFor(() => expect(forkWorker).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(releaseReply).toBeTruthy());
      expect(ds.pendingRepo).toBe(false);
      expect(ds.pendingRepoCommitInFlight).toBe(true);
      const sessionIdAfterFirstFork = ds.session.sessionId;

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 2'), deps, LARK_APP_ID);

      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(killWorker).not.toHaveBeenCalled();
      expect(sessionStore.createSession).not.toHaveBeenCalled();
      expect(ds.session.sessionId).toBe(sessionIdAfterFirstFork);
      expect(ds.workingDir).toBe('/home/testuser/project-a');
      const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]).join();
      expect(replies).toContain('已有一个 worktree 正在创建');

      releaseReply!();
      await first;

      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(ds.pendingRepoCommitInFlight).toBe(false);
      expect(deleteMessage).toHaveBeenCalledWith(LARK_APP_ID, 'om_card');
      expect(ds.repoCardMessageId).toBeUndefined();
    });

    it('should still submit a buffered first message when bare /repo skips the card', async () => {
      // Normal flow: real first message → card shown → user types bare /repo to
      // skip. The buffered message must be delivered, not dropped.
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '帮我看看这个 bug',
        pendingTurnId: 'om_buffered_first',
        pendingChatContext: {
          chatId: CHAT_ID,
          name: '【Pippit】【BUG】测试群',
          description: 'https://example.test/issue/detail/123',
          mode: 'group',
          fetchStatus: 'ok',
        },
      });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      // The buffered message is wrapped (mock → `WRAPPED:<prompt>`) and forked.
      expect(buildNewTopicCliInput).toHaveBeenCalled();
      expect(ensureSessionWhiteboard).toHaveBeenCalledWith(ds);
      expect((buildNewTopicCliInput as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('帮我看看这个 bug');
      expect((buildNewTopicCliInput as ReturnType<typeof vi.fn>).mock.calls[0][11]).toMatchObject({
        whiteboardId: 'wb_test',
        chatContext: {
          chatId: CHAT_ID,
          description: 'https://example.test/issue/detail/123',
        },
      });
      expect(forkWorker).toHaveBeenCalledWith(
        ds,
        { content: 'WRAPPED:帮我看看这个 bug' },
        { turnId: 'om_buffered_first' },
      );
      expect(ds.pendingRepo).toBe(false);
      expect(ds.pendingTurnId).toBeUndefined();
      expect(ds.pendingChatContext).toBeUndefined();
      // The buffered message IS the first real user turn — nothing is pending.
      expect(ds.session.initialUserTurnPending).toBeUndefined();
    });

    it('settles the selected opening marker only when the buffered /repo fork is accepted', async () => {
      const ds = makeDaemonSession({
        hasHistory: false,
        pendingRepo: true,
        pendingPrompt: '首轮业务消息',
        pendingTurnId: 'om_selected_buffered_first',
        session: makeSession({ cliId: undefined, cliLaunchSnapshot: undefined }),
      });
      const deps = makeDeps(ds);
      await handleCommand('/cli', ROOT_ID, makeLarkMessage('/cli codex', { messageId: 'msg_select_before_repo' }), deps, LARK_APP_ID);
      expect(ds.session.initialUserTurnPending).toBe(true);

      vi.mocked(forkWorker).mockReturnValueOnce(false);
      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo', { messageId: 'msg_rejected_repo' }), deps, LARK_APP_ID);
      expect(ds.session.initialUserTurnPending).toBe(true);
      expect(ds.pendingRepo).toBe(true);
      expect(ds.pendingPrompt).toBe('首轮业务消息');

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo', { messageId: 'msg_accepted_repo' }), deps, LARK_APP_ID);
      expect(ds.session.initialUserTurnPending).toBeUndefined();
      expect(ds.pendingRepo).toBe(false);
      expect(forkWorker).toHaveBeenCalledTimes(2);
    });

    it('uses the selected CLI snapshot when pendingRepo is submitted with /repo', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '帮我看看这个 bug',
        session: makeSession({
          cliId: undefined,
          cliLaunchSnapshot: {
            version: 1,
            state: 'pending',
            entryId: 'codex',
            cliId: 'codex',
            cliRuntime: null,
            cliPathOverride: null,
            wrapperCli: null,
            model: null,
            reasoningEffort: null,
            launchShell: null,
            startupCommands: [],
          },
        }),
      });

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), makeDeps(ds), LARK_APP_ID);

      expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]?.[2]).toBe('codex');
    });

    it('submits chat context when bare /repo follows an empty group-join prompt', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '',
        pendingTurnId: 'om_group_join',
        pendingChatContext: {
          chatId: CHAT_ID,
          name: '【Pippit】【BUG】测试群',
          description: 'https://example.test/issue/detail/123',
          mode: 'group',
          fetchStatus: 'ok',
        },
      });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(buildNewTopicCliInput).toHaveBeenCalled();
      expect((buildNewTopicCliInput as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe('');
      expect((buildNewTopicCliInput as ReturnType<typeof vi.fn>).mock.calls[0][11]).toMatchObject({
        chatContext: { chatId: CHAT_ID },
      });
      expect(forkWorker).toHaveBeenCalledWith(
        ds,
        { content: 'WRAPPED:' },
        { turnId: 'om_group_join' },
      );
      expect(ds.session.initialUserTurnPending).toBeUndefined();
    });

    it('preserves group-join provenance and caller through text /repo without other buffered input', async () => {
      const groupJoinContext = {
        event: 'chat.bot_added' as const,
        larkAppId: LARK_APP_ID,
        chatId: CHAT_ID,
        turnId: 'om_group_join',
        operatorOpenId: 'ou_inviter',
        gateMatched: true,
      };
      const trustedCaller = { requestLarkAppId: LARK_APP_ID, requestUserOpenId: 'ou_inviter' };
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '',
        pendingTurnId: groupJoinContext.turnId,
        pendingGroupJoinContext: groupJoinContext,
        pendingTrustedCaller: trustedCaller,
      });

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), makeDeps(ds), LARK_APP_ID);

      expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]?.[11]).toMatchObject({ groupJoinContext });
      expect(forkWorker).toHaveBeenCalledWith(ds, { content: 'WRAPPED:' }, {
        turnId: groupJoinContext.turnId, trustedCaller,
      });
      expect(ds.session.initialUserTurnPending).toBeUndefined();
      expect(ds.pendingGroupJoinContext).toBeUndefined();
      expect(ds.pendingTrustedCaller).toBeUndefined();
    });

    it('forwards the pending substitute trigger and complete Codex App sidecar', async () => {
      mockCodexAppBot();
      const substituteTrigger = {
        target: { userId: 'u_configured' },
        observedMention: { name: 'Observed Person', userId: 'u_configured' },
        disclosure: 'prefix' as const,
      };
      const codexAppInput = {
        text: '帮我看看这个 bug',
        additionalContext: {
          botmux_substitute_policy: { kind: 'application' as const, value: 'fixed policy' },
          botmux_substitute_target: { kind: 'untrusted' as const, value: 'observed identity' },
        },
      };
      vi.mocked(buildNewTopicCliInput).mockReturnValueOnce({ content: 'WRAPPED:clean', codexAppInput });
      const ds = makeDaemonSession({
        larkAppId: CODEX_APP_ID,
        session: makeSession({ cliId: 'codex-app' }),
        pendingRepo: true,
        pendingPrompt: '帮我看看这个 bug',
        pendingSubstituteTrigger: substituteTrigger,
      });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, CODEX_APP_ID);

      expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]![11]).toEqual(expect.objectContaining({
        substituteTrigger,
      }));
      expect(forkWorker).toHaveBeenCalledWith(ds, {
        content: 'WRAPPED:clean',
        codexAppInput,
      }, false);
      expect(ds.pendingSubstituteTrigger).toBeUndefined();
    });

    it('raw-input cold start boots idle and leaves pendingRawInput for prompt_ready', async () => {
      // /goal cold start → repo card → bare /repo skip: the raw command must
      // NOT be wrapped into a prompt; it stays on ds.pendingRawInput and the
      // prompt_ready handler delivers it literally.
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '',
        pendingTurnId: 'om_goal_first',
        pendingRawInput: '/goal 发布 onboarding',
        pendingRawTurnId: 'om_goal_first',
      });
      const deps = makeDeps(ds);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      expect(buildNewTopicPrompt).not.toHaveBeenCalled();
      expect(ds.pendingRawInput).toBe('/goal 发布 onboarding');
      expect(ds.pendingRawTurnId).toBe('om_goal_first');
      expect(ds.pendingFollowUpInput).toBeUndefined();
      expect(ds.pendingTurnId).toBeUndefined();
      // Raw passthrough owns the first turn (delivered literally on prompt_ready),
      // so this is NOT an "empty start awaiting its first user turn".
      expect(ds.session.initialUserTurnPending).toBeUndefined();
    });

    it('raw-input cold start wraps follow-ups buffered during repo wait into pendingFollowUpInput', async () => {
      // /goal cold start → repo card pending → user keeps typing (buffered in
      // pendingFollowUps) → bare /repo skips the card. The buffered messages
      // must be wrapped and stashed for delivery after the raw input — not
      // silently dropped.
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: '',
        pendingRawInput: '/goal 发布 onboarding',
        pendingFollowUps: ['对了顺手看下 CI', '别忘了更新 changelog'],
        pendingFollowUpTurnIds: ['om_first', 'om_last'],
      });
      const deps = makeDeps(ds);
      // The real builder attaches displayText for onlyloops from the joined raw
      // texts (covered behaviourally in onlyloops-display.test.ts); simulate that
      // payload here so the staging copy into pendingFollowUpInput is pinned.
      vi.mocked(buildNewTopicCliInput).mockReturnValueOnce({
        content: 'WRAPPED:',
        displayText: '对了顺手看下 CI\n\n别忘了更新 changelog',
        compactRole: { cliId: 'claude-code', count: 2 },
      } as any);

      await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);

      expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
      // Wrapped via buildNewTopicCliInput (mock → `WRAPPED:<pendingPrompt>`),
      // follow-ups passed through as the 8th arg.
      expect(buildNewTopicCliInput).toHaveBeenCalled();
      expect(ensureSessionWhiteboard).toHaveBeenCalledWith(ds);
      expect((buildNewTopicCliInput as ReturnType<typeof vi.fn>).mock.calls[0][7])
        .toEqual(['对了顺手看下 CI', '别忘了更新 changelog']);
      // Dispatch owns this identity. Giving it to the builder would bind
      // shared group history and a hook sidecar to a buffered input.
      expect(vi.mocked(buildNewTopicCliInput).mock.calls[0][11]?.turnId).toBeUndefined();
      expect(vi.mocked(buildNewTopicCliInput).mock.calls[0][11]?.whiteboardId).toBe('wb_test');
      expect(ds.pendingFollowUpInput).toEqual({
        turnId: 'om_last',
        compactRole: { cliId: 'claude-code', count: 2 },
        userPrompt: '对了顺手看下 CI\n\n别忘了更新 changelog',
        cliInput: 'WRAPPED:',
        displayText: '对了顺手看下 CI\n\n别忘了更新 changelog',
        codexAppInputGateFrozen: true,
      });
      expect(ds.pendingRawInput).toBe('/goal 发布 onboarding');
      expect(ds.pendingFollowUps).toBeUndefined();
    });

    it('should report an invalid workingDir and not spawn (keeps pending for recovery)', async () => {
      // forkWorker doesn't validate cwd, so a dead workingDir must be caught
      // before launch. Keep pendingRepo so the user can `/repo <valid-path>`.
      vi.mocked(statSync).mockImplementation(() => { throw new Error('ENOENT'); });
      const ds = makeDaemonSession({ pendingRepo: true, pendingPrompt: '', workingDir: '/gone' });
      const deps = makeDeps(ds);

      try {
        await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo'), deps, LARK_APP_ID);
      } finally {
        vi.mocked(statSync).mockReturnValue({ isDirectory: () => true } as any);
      }

      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.pendingRepo).toBe(true); // pending kept — recoverable
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('配置的工作目录不存在');
    });
    // The non-pending (mid-session) bare `/repo` → card path is covered by
    // "should show project list card when called without argument" above.
  });

  // ─── /schedule ──────────────────────────────────────────────────────────

  describe('/schedule', () => {
    afterEach(() => { vi.mocked(isKnownPeerBot).mockReturnValue(false); });

    it.each([
      { enabled: true, chatType: 'group', senderId: 'ou_sender', redacted: true },
      { enabled: false, chatType: 'group', senderId: 'ou_sender', redacted: false },
      { enabled: true, chatType: 'p2p', senderId: 'ou_sender', redacted: false },
      { enabled: true, chatType: 'p2p', senderId: 'ou_other', redacted: true },
    ] as const)('formats /schedule in $chatType for $senderId with path privacy $enabled', async ({ enabled, chatType, senderId, redacted }) => {
      onTestFinished(setHideLocalAddressesResolver(() => enabled));
      vi.mocked(getBot).mockImplementation(((id: string) => ({ ...defaultGetBot(id), resolvedAllowedUsers: ['ou_sender'] })) as any);
      const prompt = 'Summarize the user-supplied /srv/docs/Prompt reference';
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValueOnce({
        parsed: { kind: 'interval', minutes: 60, display: 'every 1h' }, prompt, name: 'daily notes',
      });
      vi.mocked(scheduler.extractScheduleModifiers).mockReturnValueOnce({ executionPosition: 'top-level', silent: false, prompt } as any);
      vi.mocked(scheduler.addTask).mockReturnValueOnce({ id: 'privacy-task', prompt, name: 'daily notes' } as any);
      const deps = makeDeps(makeDaemonSession({ chatType, workingDir: receiptDir }));

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule every 1h', { senderId }), deps, LARK_APP_ID);

      const reply = vi.mocked(deps.sessionReply).mock.calls[0]![1];
      expectReceiptPath(reply, redacted);
      expect(reply).toContain(prompt);
      expect(scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({ workingDir: receiptDir, prompt }));
    });

    it.each(['user','bot'] as const)('uses the verified human creator for mixed-mode default authorization: %s',async senderType=>{
      vi.mocked(getBot).mockImplementation(((id:string)=>({config:{larkAppId:id,triggerUserAuth:{enabled:true,
        tools:['bytedcli'],capabilities:['bytecloud'],bytecloudExecution:'read-machine-write-actor'}}})) as any);
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({parsed:{kind:'interval',minutes:60,display:'every 1h'},prompt:'query',name:'query'});
      vi.mocked(scheduler.extractScheduleModifiers).mockReturnValue({executionPosition:'top-level',silent:false,prompt:'query'} as any);
      vi.mocked(scheduler.addTask).mockReturnValue({id:'mixed-task'} as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-12-20T00:00:00Z'));
      const ds=makeDaemonSession(),deps=makeDeps(ds);
      const message={...makeLarkMessage('/schedule 每小时查询'),senderType,senderId:'ou_creator',senderUnionId:'on_creator'};
      await handleCommand('/schedule',ROOT_ID,message,deps,LARK_APP_ID);
      const audit=vi.mocked(scheduler.addTask).mock.calls[0]?.[1];
      if(senderType==='user') expect(audit).toMatchObject({personalRunAuthorizationActor:{larkAppId:LARK_APP_ID,openId:'ou_creator',unionId:'on_creator'}});
      else expect(audit?.personalRunAuthorizationActor).toBeUndefined();
    });
    it('should list tasks when called with no args (empty list)', async () => {
      vi.mocked(scheduleStore.listTasks).mockReturnValue([]);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule'), deps, LARK_APP_ID);

      expect(scheduleStore.listTasks).toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('暂无定时任务');
    });

    it('should list tasks with "list" argument', async () => {
      vi.mocked(scheduleStore.listTasks).mockReturnValue([
        {
          id: 'task-1',
          name: 'Daily news',
          schedule: '50 17 * * *',
          parsed: { kind: 'cron', expr: '50 17 * * *', display: '每日 17:50' },
          prompt: 'Check AI news',
          workingDir: '~/projects',
          chatId: CHAT_ID,
          enabled: true,
          createdAt: new Date().toISOString(),
        },
      ]);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-27T17:50:00+08:00'));

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule list'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('定时任务列表');
      expect(replyContent).toContain('task-1');
      expect(replyContent).toContain('Daily news');
    });

    it('shows who each task runs as: the claimant first, then the creator, else none', async () => {
      const base = {
        schedule: '50 17 * * *',
        parsed: { kind: 'cron' as const, expr: '50 17 * * *', display: '每日 17:50' },
        prompt: 'Check AI news', workingDir: '~/projects', chatId: CHAT_ID, enabled: true,
        createdAt: new Date().toISOString(), larkAppId: LARK_APP_ID,
      };
      vi.mocked(scheduleStore.listTasks).mockReturnValue([
        { ...base, id: 'claimed1', name: 'Claimed', ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator',
          runAsClaim: { openId: 'ou_claimant', unionId: 'on_claimant', larkAppId: LARK_APP_ID,
            claimedAt: '2026-10-26T02:00:00.000Z' } },
        { ...base, id: 'created1', name: 'Created', ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator' },
        { ...base, id: 'nobody01', name: 'Nobody' },
      ]);
      vi.mocked(scheduler.getNextRun).mockReturnValue(null);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule list'), deps, LARK_APP_ID);

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      const runAs = (id: string) => reply.split(`[${id}]`)[1]!.split('\n').find(line => line.includes('runAs:'));
      expect(runAs('claimed1')).toMatch(/runAs: ou_claimant（认领于 .+）/);
      expect(runAs('created1')).toContain('runAs: ou_creator');
      expect(runAs('nobody01')).toContain('runAs: —');
    });

    it('should remove a task by id', async () => {
      vi.mocked(scheduler.removeTask).mockReturnValue(true);
      vi.mocked(canOperate).mockReturnValue(true);
      vi.mocked(scheduler.getRuntimeTask).mockReturnValue({
        id: 'task-1',
        chatId: CHAT_ID,
        larkAppId: LARK_APP_ID,
        ownerOpenId: 'ou_sender',
      } as any);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule remove task-1'), deps, LARK_APP_ID);

      expect(scheduler.removeTask).toHaveBeenCalledWith('task-1', undefined);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已删除定时任务 task-1');
    });

    it.each([
      { entry: 'thread cross-ref', botSender: true, trustUnionId: 'on_peer', manages: true },
      { entry: 'new-topic cross-ref', botSender: false, trustUnionId: undefined, manages: false },
    ])('uses the narrowed gate identity for an unknown-type $entry peer', async ({ botSender, trustUnionId, manages }) => {
      vi.mocked(canOperate).mockReturnValue(false);
      vi.mocked(canOperateBotSender).mockReturnValue(true);
      vi.mocked(scheduler.removeTask).mockReturnValue(true);
      vi.mocked(scheduler.getRuntimeTask).mockReturnValue({
        id: 'task-1', chatId: CHAT_ID, larkAppId: LARK_APP_ID, ownerOpenId: 'ou_creator',
      } as any);
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule remove task-1', {
        senderId: 'ou_peer', senderUnionId: 'on_peer', senderType: 'unknown',
      }), deps, LARK_APP_ID, undefined, {
        botSender, openId: 'ou_peer', trustUnionId, trustAppId: undefined,
      });

      expect(scheduler.removeTask).toHaveBeenCalledTimes(manages ? 1 : 0);
      if (manages) {
        expect(canOperateBotSender).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, 'ou_peer', 'on_peer', undefined);
        expect(scheduler.removeTask).toHaveBeenCalledWith('task-1', undefined);
      } else {
        expect(canOperateBotSender).not.toHaveBeenCalled();
      }
    });

    it('should reply not found when removing nonexistent task', async () => {
      vi.mocked(scheduler.removeTask).mockReturnValue(false);
      vi.mocked(scheduler.getRuntimeTask).mockReturnValue(undefined);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule remove nope'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('未找到任务 nope');
    });

    it('should enable a task', async () => {
      vi.mocked(scheduler.enableTask).mockReturnValue(true);
      vi.mocked(canOperate).mockReturnValue(true);
      vi.mocked(scheduler.getRuntimeTask).mockReturnValue({
        id: 'task-1',
        chatId: CHAT_ID,
        larkAppId: LARK_APP_ID,
        ownerOpenId: 'ou_sender',
      } as any);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule enable task-1'), deps, LARK_APP_ID);

      expect(scheduler.enableTask).toHaveBeenCalledWith('task-1', undefined);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已启用定时任务 task-1');
    });

    it('should disable a task', async () => {
      vi.mocked(scheduler.disableTask).mockReturnValue(true);
      vi.mocked(canOperate).mockReturnValue(true);
      vi.mocked(scheduler.getRuntimeTask).mockReturnValue({
        id: 'task-1',
        chatId: CHAT_ID,
        larkAppId: LARK_APP_ID,
        ownerOpenId: 'ou_sender',
      } as any);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule disable task-1'), deps, LARK_APP_ID);

      expect(scheduler.disableTask).toHaveBeenCalledWith('task-1', undefined);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已禁用定时任务 task-1');
    });

    it('should run a task immediately', async () => {
      vi.mocked(scheduler.runTaskNow).mockReturnValue(true);
      vi.mocked(canOperate).mockReturnValue(true);
      vi.mocked(scheduler.getRuntimeTask).mockReturnValue({
        id: 'task-1',
        chatId: CHAT_ID,
        larkAppId: LARK_APP_ID,
        ownerOpenId: 'ou_sender',
      } as any);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule run task-1'), deps, LARK_APP_ID);

      expect(scheduler.runTaskNow).toHaveBeenCalledWith('task-1', undefined);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已触发定时任务 task-1 立即执行');
    });

    it('should show usage help when schedule cannot be parsed', async () => {
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue(null);

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule blah blah'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('无法解析定时任务');
    });

    it.each(['read-only', 'unrestricted'] as const)(
      'refuses to create a schedule from a personal-substitute lane: %s',
      async personalSubstituteSessionLane => {
        const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(ROOT_ID, personalSubstituteSessionLane);
        const ds = makeDaemonSession({
          session: makeSession({ personalSubstituteSessionLane }),
          runtimeRoutingAnchor,
        });
        const deps = makeDeps();
        deps.activeSessions.set(sessionKey(runtimeRoutingAnchor, LARK_APP_ID), ds);
        deps.invocationSessionRouting = { visibleAnchor: ROOT_ID, runtimeAnchor: runtimeRoutingAnchor };
        vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
          parsed: { kind: 'cron', expr: '0 9 * * *', display: '每日 9:00' },
          prompt: '生成日报', name: '生成日报',
        });

        await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日9:00 生成日报'), deps, LARK_APP_ID);

        expect(scheduler.addTask).not.toHaveBeenCalled();
        expect(vi.mocked(deps.sessionReply).mock.calls[0]![1]).toContain('个人替身会话暂不支持创建定时任务');
      },
    );

    it('should inherit defaultWorkingDir (not legacy workingDir) when creating a schedule', async () => {
      // Bot only configures defaultWorkingDir; legacy workingDir is unset.
      // The schedule task must pick up defaultWorkingDir, NOT fall back to ~.
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
        botName: 'Claude',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'claude-code' as const,
          defaultWorkingDir: '~/repo/oncall',
          // Intentionally NO workingDir field
        },
      })) as any);
      vi.mocked(findOncallChat).mockReturnValue(undefined);
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '10 10 * * *', display: '每日 10:10' },
        prompt: '新话题 生成值班日报',
        name: '新话题 生成值班日报',
      });
      vi.mocked(scheduler.extractScheduleModifiers).mockReturnValue({
        deliver: 'new-topic',
        executionPosition: 'new-topic',
        silent: false,
        prompt: '生成值班日报',
      });
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-new' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-27T10:10:00+08:00'));

      const ds = makeDaemonSession({ workingDir: undefined });
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每个工作日10:10 新话题 生成值班日报'), deps, LARK_APP_ID);

      expect(scheduler.addTask).toHaveBeenCalledTimes(1);
      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      // workingDir must be the bot's defaultWorkingDir, NOT ~
      expect(callArgs.workingDir).toBe('~/repo/oncall');
      expect(callArgs.workingDir).not.toBe('~');
      expect(callArgs.executionPosition).toBe('new-topic');
      expect(callArgs.scope).toBe('chat');
    });

    it('should inherit defaultOncall.workingDir when Oncall mode is enabled', async () => {
      // Bot configures defaultOncall.workingDir with enabled=true; no
      // defaultWorkingDir, no legacy workingDir. Schedule must pick it up.
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
        botName: 'Claude',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'claude-code' as const,
          defaultOncall: { enabled: true, workingDir: '~/codebase/dcar_bpm/roles/oncall' },
        },
      })) as any);
      vi.mocked(findOncallChat).mockReturnValue(undefined);
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '10 10 * * *', display: '每日 10:10' },
        prompt: '新话题 生成值班日报',
        name: '新话题 生成值班日报',
      });
      vi.mocked(scheduler.extractScheduleModifiers).mockReturnValue({
        deliver: 'new-topic',
        executionPosition: 'new-topic',
        silent: false,
        prompt: '生成值班日报',
      });
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-oncall' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-27T10:10:00+08:00'));

      const ds = makeDaemonSession({ workingDir: undefined });
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每个工作日10:10 新话题 生成值班日报'), deps, LARK_APP_ID);

      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.workingDir).toBe('~/codebase/dcar_bpm/roles/oncall');
      expect(callArgs.workingDir).not.toBe('~');
    });

    it('should prefer ds.workingDir over bot defaults when creating a schedule', async () => {
      // Session already has a pinned workingDir (e.g. via /cd); it must win
      // over the bot's defaultWorkingDir.
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
        botName: 'Claude',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'claude-code' as const,
          defaultWorkingDir: '~/repo/oncall',
        },
      })) as any);
      vi.mocked(findOncallChat).mockReturnValue(undefined);
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 10 * * *', display: '每日 10:00' },
        prompt: '生成日报',
        name: '生成日报',
      });
      vi.mocked(scheduler.extractDeliveryMode).mockReturnValue({
        deliver: 'origin',
        prompt: '生成日报',
      });
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-ds' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-27T10:00:00+08:00'));

      const ds = makeDaemonSession({ workingDir: '/home/user/custom-dir' });
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日10:00 生成日报'), deps, LARK_APP_ID);

      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.workingDir).toBe('/home/user/custom-dir');
    });

    it('should read oncall binding (read-only) without triggering auto-bind side effect', async () => {
      // An oncall binding exists for this chat — it must be used as the
      // workingDir. We verify findOncallChat is consulted (read-only) and
      // the bot's defaultWorkingDir is NOT consulted.
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
        botName: 'Claude',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'claude-code' as const,
          defaultWorkingDir: '~/repo/oncall',
        },
      })) as any);
      vi.mocked(findOncallChat).mockReturnValue({
        chatId: CHAT_ID,
        workingDir: '~/oncall/bound-dir',
      });
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 10 * * *', display: '每日 10:00' },
        prompt: '生成日报',
        name: '生成日报',
      });
      vi.mocked(scheduler.extractDeliveryMode).mockReturnValue({
        deliver: 'origin',
        prompt: '生成日报',
      });
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-oncall-bind' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-27T10:00:00+08:00'));

      const ds = makeDaemonSession({ workingDir: undefined });
      const deps = makeDeps(ds);

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日10:00 生成日报'), deps, LARK_APP_ID);

      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      // Oncall binding wins over bot defaults.
      expect(callArgs.workingDir).toBe('~/oncall/bound-dir');
      // findOncallChat must be called with the bot's appId and the chatId.
      expect(findOncallChat).toHaveBeenCalledWith('app-1', CHAT_ID);
    });

    it('should fall through when defaultWorkingDir points at a missing directory', async () => {
      // defaultWorkingDir is configured but the dir no longer exists on disk.
      // The stale path must NOT be baked into the task (schedules.json is not
      // editable afterwards) — resolution falls through to the legacy
      // workingDir, which does exist.
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
        botName: 'Claude',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'claude-code' as const,
          defaultWorkingDir: '~/gone-dir',
          workingDir: '~/live-dir',
        },
      })) as any);
      vi.mocked(existsSync).mockImplementation((p: any) => !String(p).includes('gone-dir'));
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 10 * * *', display: '每日 10:00' },
        prompt: '生成日报',
        name: '生成日报',
      });
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-stale' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-27T10:00:00+08:00'));

      const ds = makeDaemonSession({ workingDir: undefined });
      const deps = makeDeps(ds);

      try {
        await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日10:00 生成日报'), deps, LARK_APP_ID);
      } finally {
        // restore the shared existsSync mock for subsequent tests
        vi.mocked(existsSync).mockReturnValue(true);
      }

      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.workingDir).toBe('~/live-dir');
    });

    it('should fall through when the pinned session workingDir is stale', async () => {
      // ds.workingDir can be stale too: restoreActiveSessions re-registers
      // persisted sessions (worker:null) and idle suspend keeps ds around —
      // no live process guarantees the dir still exists. A stale pinned dir
      // must fall through to the bot's (valid) defaultWorkingDir.
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
        botName: 'Claude',
        config: {
          larkAppId: id,
          larkAppSecret: 'secret-1',
          cliId: 'claude-code' as const,
          defaultWorkingDir: '~/repo/oncall',
        },
      })) as any);
      vi.mocked(existsSync).mockImplementation((p: any) => !String(p).includes('gone-dir'));
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 10 * * *', display: '每日 10:00' },
        prompt: '生成日报',
        name: '生成日报',
      });
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-stale-ds' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-27T10:00:00+08:00'));

      const ds = makeDaemonSession({ workingDir: '~/gone-dir' });
      const deps = makeDeps(ds);

      try {
        await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日10:00 生成日报'), deps, LARK_APP_ID);
      } finally {
        // restore the shared existsSync mock for subsequent tests
        vi.mocked(existsSync).mockReturnValue(true);
      }

      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.workingDir).toBe('~/repo/oncall');
    });

    it.each([
      ['检查服务，挂了才报警', '检查服务，挂了才报警'],
      ['检查服务\r\n仅当连续两次失败时通知', '检查服务'],
    ])('静默 keyword: saves the full prompt with a one-line name %s and echoes the silent note', async (prompt, name) => {
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'interval', minutes: 30, display: '每 30 分钟' },
        prompt: `静默 ${prompt}`,
        name: `静默 ${name}`,
      });
      vi.mocked(scheduler.extractScheduleModifiers).mockReturnValue({
        deliver: 'origin',
        silent: true,
        prompt,
      });
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-silent', prompt } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-27T10:30:00+08:00'));

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      const schedule = `每30分钟 静默 ${prompt}`;
      await handleCommand('/schedule', ROOT_ID, makeLarkMessage(`/schedule ${schedule}`), deps, LARK_APP_ID);

      expect(scheduler.addTask).toHaveBeenCalledTimes(1);
      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.silent).toBe(true);
      expect(callArgs.prompt).toBe(prompt);
      expect(callArgs.schedule).toBe(schedule);
      expect(callArgs.name).toBe(name);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain(prompt);
      expect(replyContent).toContain('静默模式');
    });

    it('accepts 静默 + 新话题 and persists the lazy fresh-topic position', async () => {
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 9 * * *', display: '每日 09:00' },
        prompt: '静默 新话题 生成日报',
        name: '静默 新话题 生成日报',
      });
      vi.mocked(scheduler.extractScheduleModifiers).mockReturnValue({
        deliver: 'new-topic',
        executionPosition: 'new-topic',
        silent: true,
        prompt: '生成日报',
      });
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-legacy-new-topic', prompt: '生成日报' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-28T09:00:00+08:00'));

      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日9:00 静默 新话题 生成日报'), deps, LARK_APP_ID);

      expect(scheduler.addTask).toHaveBeenCalledTimes(1);
      expect(scheduler.addTask).toHaveBeenCalledWith(expect.objectContaining({
        prompt: '生成日报',
        scope: 'chat',
        executionPosition: 'new-topic',
        silent: true,
      }));
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('新话题');
      expect(replyContent).toContain('静默模式');
    });

    it('defaults to group top-level when created from a topic/adopt session (no position modifier)', async () => {
      // A schedule born inside a topic (including an adopted one) must not pin
      // its results to that topic. Without an explicit modifier the default is
      // top-level and the root bookmark is dropped.
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 9 * * *', display: '每日 09:00' },
        prompt: '生成日报',
        name: '生成日报',
      });
      // Default extractScheduleModifiers mock returns no executionPosition.
      vi.mocked(scheduler.extractScheduleModifiers).mockImplementation((prompt: string) => ({
        deliver: 'origin' as const,
        silent: false,
        prompt,
      }));
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-topic-default' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-28T09:00:00+08:00'));

      // Simulate a topic-scope (adopt) session: scope is 'thread'.
      const ds = makeDaemonSession({ scope: 'thread' });
      const deps = makeDeps(ds);
      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日9:00 生成日报'), deps, LARK_APP_ID);

      expect(scheduler.addTask).toHaveBeenCalledTimes(1);
      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.executionPosition).toBe('top-level');
      expect(callArgs.scope).toBe('chat');
      // The adopt topic root must not be retained as a bookmark.
      expect(callArgs.rootMessageId).toBeUndefined();
    });

    it('stamps the human creator identity (open_id + tenant-stable union_id)', async () => {
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 9 * * *', display: '每日 09:00' },
        prompt: '生成日报',
        name: '生成日报',
      });
      vi.mocked(scheduler.extractScheduleModifiers).mockImplementation((prompt: string) => ({
        deliver: 'origin' as const,
        silent: false,
        prompt,
      }));
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-human' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-28T09:00:00+08:00'));

      const deps = makeDeps(makeDaemonSession());
      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日9:00 生成日报', {
        senderId: 'ou_creator',
        senderUnionId: 'on_creator',
        senderType: 'user',
      }), deps, LARK_APP_ID);

      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.owner).toEqual({ kind: 'human', openId: 'ou_creator', unionId: 'on_creator' });
    });

    it('creates an ownerless task when the creating sender is not a human', async () => {
      // A bot-created task must not carry the bot's identity at all, so
      // identity-bound tools fail closed instead of borrowing the bot's access.
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 9 * * *', display: '每日 09:00' },
        prompt: '生成日报',
        name: '生成日报',
      });
      vi.mocked(scheduler.extractScheduleModifiers).mockImplementation((prompt: string) => ({
        deliver: 'origin' as const,
        silent: false,
        prompt,
      }));
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-bot' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-28T09:00:00+08:00'));

      const deps = makeDeps(makeDaemonSession());
      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日9:00 生成日报', {
        senderId: 'ou_bot_sender',
        senderUnionId: 'on_bot_sender',
        senderType: 'app',
      }), deps, LARK_APP_ID);

      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.owner).toEqual({ kind: 'ownerless' });
      expect(JSON.stringify(callArgs)).not.toContain('ou_bot_sender');
      expect(JSON.stringify(callArgs)).not.toContain('on_bot_sender');
    });

    it.each([
      { entry: 'new-topic', botSender: false, trustUnionId: undefined },
      { entry: 'thread', botSender: true, trustUnionId: 'on_peer_bot' },
    ])('keeps a user-typed cross-ref peer bot ownerless for $entry NL creation', async ({ botSender, trustUnionId }) => {
      vi.mocked(isKnownPeerBot).mockReturnValue(true);
      vi.mocked(scheduler.parseNaturalSchedule).mockReturnValue({
        parsed: { kind: 'cron', expr: '0 9 * * *', display: '每日 09:00' },
        prompt: '生成日报', name: '生成日报',
      });
      vi.mocked(scheduler.extractScheduleModifiers).mockImplementation((prompt: string) => ({
        deliver: 'origin' as const, silent: false, prompt,
      }));
      vi.mocked(scheduler.addTask).mockReturnValue({ id: 'task-peer-bot' } as any);
      vi.mocked(scheduler.getNextRun).mockReturnValue(new Date('2026-03-28T09:00:00+08:00'));

      await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule 每日9:00 生成日报', {
        senderId: 'ou_peer_bot', senderUnionId: 'on_peer_bot', senderType: 'user',
      }), makeDeps(makeDaemonSession()), LARK_APP_ID, undefined, {
        botSender, openId: 'ou_peer_bot', trustUnionId, trustAppId: undefined,
      });

      const callArgs = (scheduler.addTask as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(callArgs.owner).toEqual({ kind: 'ownerless' });
      expect(JSON.stringify(callArgs)).not.toContain('ou_peer_bot');
      expect(JSON.stringify(callArgs)).not.toContain('on_peer_bot');
    });
  });

  // ─── /login ─────────────────────────────────────────────────────────────

  // Platform credential source (triggerUserAuth.credentialSource): on a bound
  // machine the bare /login points at the platform's credentials page instead of
  // starting a machine-local device login; `platform` mode never starts one.
  describe('/login with a platform credential source', () => {
    const PAGE = 'https://platform.example.test/credentials';
    function withPolicy(triggerUserAuth: unknown, bound: boolean, chatType: 'group' | 'p2p' = 'p2p') {
      vi.mocked(platformCredentialsUrl).mockReturnValue(bound ? PAGE : null);
      vi.mocked(askPlatformToAuthorize).mockReset();
      vi.mocked(askPlatformToAuthorize).mockResolvedValue({ kind: 'sent', deduped: false });
      vi.mocked(getBot).mockImplementation((() => ({
        botName: 'Claude',
        config: {
          larkAppId: 'app-1', larkAppSecret: 'secret-1', cliId: 'claude-code' as const,
          workingDir: '~/projects', workingDirs: ['~/projects'],
          triggerUserAuth: parseTriggerUserAuthConfig(triggerUserAuth) ?? undefined,
        },
      })) as any);
      return makeDeps(makeLegacyLarkSession({ chatType }));
    }
    const reply = (deps: any) => (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    afterEach(() => { vi.mocked(platformCredentialsUrl).mockReturnValue(null); });

    it('auto + unbound: bare /login still starts the machine-local device login (regression pin)', async () => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, false);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
      expect(beginLarkCliLogin).toHaveBeenCalledWith('ou_sender');
      expect(reply(deps)).toContain('https://lark.example.com/device');
    });

    it('auto + bound: /login status names the platform as the only source and reports no machine-local login', async () => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli', 'bytedcli'] }, true);
      (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
      for (const local of [false, true]) {
        vi.mocked(hasBytedcliHome).mockResolvedValue(local);
        vi.mocked(hasLarkCliHome).mockReturnValue(local);
        (deps.sessionReply as ReturnType<typeof vi.fn>).mockClear();
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login status'), deps, LARK_APP_ID);
        const status = reply(deps);
        expect(status).toContain(t('cmd.login.platform_status', { tool: 'lark-cli / bytedcli', url: PAGE }, 'zh'));
        expect(status).toContain('只从平台获取');
        for (const key of ['cmd.login.bytedcli_status_yes', 'cmd.login.bytedcli_status_no', 'cmd.login.lark_status_yes', 'cmd.login.lark_status_no']) {
          expect(status).not.toContain(t(key, undefined, 'zh'));
        }
      }
      vi.mocked(hasBytedcliHome).mockResolvedValue(false);
      vi.mocked(hasLarkCliHome).mockReturnValue(false);
    });

    it('auto + bound: bare /login has the platform send the card and starts no local login', async () => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli', 'bytedcli'] }, true);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login', { senderUnionId: 'on_sender' }), deps, LARK_APP_ID);
      expect(beginLarkCliLogin).not.toHaveBeenCalled();
      expect(startBytedcliLogin).not.toHaveBeenCalled();
      expect(askPlatformToAuthorize).toHaveBeenCalledTimes(1);
      expect(vi.mocked(askPlatformToAuthorize).mock.calls[0]![0]).toMatchObject({
        openId: 'ou_sender', unionId: 'on_sender',
      });
      expect(reply(deps)).toBe(t('cmd.login.platform_sent', undefined, 'zh'));
      expect(reply(deps)).not.toContain('https://');
    });

    it('auto + bound: explicit /login lark and /login bytedcli also go to the platform, not the machine-local flow', async () => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli', 'bytedcli'] }, true);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
      expect(askPlatformToAuthorize).toHaveBeenCalledTimes(2);
      expect(beginLarkCliLogin).not.toHaveBeenCalled();
      expect(startBytedcliLogin).not.toHaveBeenCalled();
    });

    it.each([
      [{ kind: 'sent', deduped: true }, t('cmd.login.platform_sent', undefined, 'zh')],
      [{ kind: 'ready' }, t('cmd.login.platform_ready', undefined, 'zh')],
      [{ kind: 'undeliverable' }, t('cmd.login.platform_undeliverable', { url: 'https://platform.example.test/credentials' }, 'zh')],
      [{ kind: 'request_cap' }, t('cmd.login.platform_request_cap', { url: 'https://platform.example.test/credentials' }, 'zh')],
      [{ kind: 'unavailable' }, t('cmd.login.platform_unavailable', undefined, 'zh')],
    ])('answers the platform result %j without a link', async (asked, expected) => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, true);
      vi.mocked(askPlatformToAuthorize).mockResolvedValueOnce(asked as any);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
      expect(reply(deps)).toBe(expected);
    });

    it('a platform without the endpoint: the private chat gets an interactive credentials-page card', async () => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli', 'bytedcli'] }, true);
      vi.mocked(askPlatformToAuthorize).mockResolvedValueOnce({ kind: 'legacy' });
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
      expect(beginLarkCliLogin).not.toHaveBeenCalled();
      const call = vi.mocked(deps.sessionReply).mock.calls[0]!;
      expect(call[2]).toBe('interactive');
      expect(call[5]?.beforeWrite).toEqual(expect.any(Function));
      const card = expectAuthorizationButtonCard(call[1], PAGE, 'auth_link.platform_action_button');
      expect(JSON.stringify(card)).toContain(t('cmd.login.platform_title', undefined, 'zh'));
      expect(JSON.stringify(card)).not.toContain(t('auth_link.action_completion_hint', undefined, 'zh'));
      expect(sendUserMessage).not.toHaveBeenCalled();
    });

    it('source local never asks the platform', async () => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli'], credentialSource: 'local' }, true);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
      expect(askPlatformToAuthorize).not.toHaveBeenCalled();
      expect(beginLarkCliLogin).toHaveBeenCalledWith('ou_sender');
    });

    it('starts only the explicit provider and handles both sides of a bare mixed login', async () => {
      const deps = withPolicy({
        enabled: true, capabilities: ['lark-user', 'bytecloud'],
        credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
      }, true);
      (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);
      expect(generateAuthUrl).toHaveBeenCalledTimes(1);
      expect(askPlatformToAuthorize).not.toHaveBeenCalled();
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
      expect(generateAuthUrl).toHaveBeenCalledTimes(1);
      expect(askPlatformToAuthorize).toHaveBeenCalledTimes(1);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
      expect(generateAuthUrl).toHaveBeenCalledTimes(2);
      expect(askPlatformToAuthorize).toHaveBeenCalledTimes(2);
      expect(startBytedcliLogin).not.toHaveBeenCalled();
      vi.mocked(deps.sessionReply).mockClear();
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login status'), deps, LARK_APP_ID);
      expect(reply(deps)).toContain(t('cmd.login.platform_status', { tool: 'bytedcli', url: PAGE }, 'zh'));
      expect(getTokenStatus).toHaveBeenCalled();
    });

    it.each([true, false])('starts the local ByteCloud side independently of platform Lark (bound=%s)', async bound => {
      const deps = withPolicy({
        enabled: true, capabilities: ['lark-user', 'bytecloud'],
        credentialSource: { 'lark-user': 'platform', bytecloud: 'local' },
      }, bound);
      (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
      expect(askPlatformToAuthorize).toHaveBeenCalledTimes(bound ? 1 : 0);
      expect(startBytedcliLogin).toHaveBeenCalledExactlyOnceWith('ou_sender');
      expect(generateAuthUrl).not.toHaveBeenCalled();
      expect(beginLarkCliLogin).not.toHaveBeenCalled();
      expect(vi.mocked(deps.sessionReply).mock.calls.map(call => call[1]).join('\n')).toContain('https://cloud.example.com/auth');
    });

    it.each(['/login done', '/login bytedcli done'])('%s does not complete an old local challenge for platform-only ByteCloud', async text => {
      const deps = withPolicy({
        enabled: true, capabilities: ['lark-user', 'bytecloud'],
        credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
      }, true);
      vi.mocked(pendingBytedcliChallenge).mockReturnValueOnce('stale-challenge');
      try {
        await handleCommand('/login', ROOT_ID, makeLarkMessage(text), deps, LARK_APP_ID);
        expect(pendingBytedcliChallenge).not.toHaveBeenCalled();
        expect(completeBytedcliLogin).not.toHaveBeenCalled();
      } finally {
        vi.mocked(pendingBytedcliChallenge).mockReset().mockReturnValue(null);
      }
    });

    it.each(['/login lark extra', '/login bytedcli i18n-tt', '/login unknown'])('%s does not start an unrelated authorization', async text => {
      const deps = withPolicy({ enabled: true, credentialSource: 'platform' }, true);
      await handleCommand('/login', ROOT_ID, makeLarkMessage(text), deps, LARK_APP_ID);
      expect(askPlatformToAuthorize).not.toHaveBeenCalled();
      expect(generateAuthUrl).not.toHaveBeenCalled();
      expect(beginLarkCliLogin).not.toHaveBeenCalled();
      expect(startBytedcliLogin).not.toHaveBeenCalled();
    });

    it('does not start ByteCloud device login after its source changes during a local status check', async () => {
      const deps = withPolicy({
        enabled: true, capabilities: ['lark-user', 'bytecloud'],
        credentialSource: { 'lark-user': 'platform', bytecloud: 'local' },
      }, true, 'group');
      const bot = getBot(LARK_APP_ID);
      vi.mocked(describeBytedcliAuth).mockImplementationOnce(async () => {
        vi.mocked(getBot).mockReturnValue({
          ...bot,
          config: { ...bot.config, triggerUserAuth: parseTriggerUserAuthConfig({
            enabled: true, capabilities: ['lark-user', 'bytecloud'],
            credentialSource: 'platform',
          }) ?? undefined },
        });
        return { state: 'needs-login' };
      });
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
      expect(startBytedcliLogin).not.toHaveBeenCalled();
      expect(reply(deps)).toBe(t('cmd.login.policy_changed', undefined, 'zh'));
    });

    it('platform + bound: explicit /login lark asks the platform', async () => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }, true);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);
      expect(beginLarkCliLogin).not.toHaveBeenCalled();
      expect(askPlatformToAuthorize).toHaveBeenCalledTimes(1);
      expect(reply(deps)).toBe(t('cmd.login.platform_sent', undefined, 'zh'));
    });

    it('platform + unbound: refuses with the bind instruction and never starts a local login', async () => {
      const deps = withPolicy({ enabled: true, tools: ['lark-cli', 'bytedcli'], credentialSource: 'platform' }, false);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
      expect(beginLarkCliLogin).not.toHaveBeenCalled();
      expect(startBytedcliLogin).not.toHaveBeenCalled();
      expect(reply(deps)).toContain(t('cmd.login.platform_unbound', undefined, 'zh'));
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
      expect(startBytedcliLogin).not.toHaveBeenCalled();
    });

    describe('new topic, no worker yet (binding file not written)', () => {
      // The managed binding is on by default; a first /login used to fall to the
      // device-code issuer because the worker had not written its binding file.
      it('governed bot, unbound machine: authorizes the bot app, never the device-code issuer', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, false);
        (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(beginLarkCliLogin).not.toHaveBeenCalled();
        expect(generateAuthUrl).toHaveBeenCalledWith('app-1', 'secret-1', 'feishu', [], 'ou_sender', undefined);
        expect(reply(deps)).toContain('https://open.feishu.cn/auth/v1/test');
      });

      it('larkToolBinding: false keeps the per-person device-code flow', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, false);
        vi.mocked(getBot).mockImplementation((() => ({
          botName: 'Claude',
          config: {
            larkAppId: 'app-1', larkAppSecret: 'secret-1', cliId: 'claude-code' as const,
            workingDir: '~/projects', workingDirs: ['~/projects'], larkToolBinding: false,
            triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'] }) ?? undefined,
          },
        })) as any);
        (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(beginLarkCliLogin).toHaveBeenCalledWith('ou_sender');
      });

      it('platform-only + bound machine: the platform card, not the bot app OAuth', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }, true);
        (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(generateAuthUrl).not.toHaveBeenCalled();
        expect(beginLarkCliLogin).not.toHaveBeenCalled();
        expect(askPlatformToAuthorize).toHaveBeenCalledTimes(1);
        expect(reply(deps)).toBe(t('cmd.login.platform_sent', undefined, 'zh'));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);
        expect(generateAuthUrl).not.toHaveBeenCalled();
      });

      it('platform-only: /login status does not report the bot-app token as the lark-cli identity', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }, true);
        (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
        vi.mocked(getTokenStatus).mockClear();
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login status'), deps, LARK_APP_ID);
        expect(getTokenStatus).not.toHaveBeenCalled();
        expect(reply(deps)).toContain(PAGE);
      });

      it('platform-only: /login status and /login done report no machine-local lark-cli login either', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }, true);
        (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
        vi.mocked(hasLarkCliHome).mockClear();
        vi.mocked(pendingLarkCliChallenge).mockClear();
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login status'), deps, LARK_APP_ID);
        const status = reply(deps);
        expect(status).toContain(PAGE);
        expect(status).not.toContain(t('cmd.login.lark_status_no', undefined, 'zh'));
        expect(status).not.toContain(t('cmd.login.lark_status_yes', undefined, 'zh'));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login done'), deps, LARK_APP_ID);
        expect(pendingLarkCliChallenge).not.toHaveBeenCalled();
        expect(hasLarkCliHome).not.toHaveBeenCalled();
        expect(completeLarkCliLogin).not.toHaveBeenCalled();
      });

      it('platform-only + unbound machine: refuses, offers neither bot app OAuth nor device code', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'], credentialSource: 'platform' }, false);
        (deps as any).activeSessions.get(sessionKey(ROOT_ID, LARK_APP_ID)).worker = null;
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(generateAuthUrl).not.toHaveBeenCalled();
        expect(beginLarkCliLogin).not.toHaveBeenCalled();
        expect(reply(deps)).toContain(t('cmd.login.platform_unbound', undefined, 'zh'));
      });
    });

    describe('platform card in a group', () => {
      const groupReplies = (deps: any) =>
        (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1] as string);
      beforeEach(() => { vi.mocked(sendUserMessage).mockClear(); });

      it('mixed sources keep both links private when the platform uses its legacy page', async () => {
        const deps = withPolicy({
          enabled: true, capabilities: ['lark-user', 'bytecloud'],
          credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
        }, true, 'group');
        vi.mocked(askPlatformToAuthorize).mockResolvedValue({ kind: 'legacy' });
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        const messages = vi.mocked(sendUserMessage).mock.calls.map(([, recipient, text]) => ({ recipient, text }));
        expect(messages.map(message => message.recipient)).toEqual(['ou_sender', 'ou_sender']);
        expect(messages.map(message => message.text).join('\n')).toContain(PAGE);
        expect(messages.map(message => message.text).join('\n')).toContain('https://lark.example.com/device');
        expect(groupReplies(deps).join('\n')).not.toContain('https://');
      });

      it('the platform sends the card: the group hears one link-free line and botmux DMs nothing', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, true, 'group');
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(sendUserMessage).not.toHaveBeenCalled();
        expect(groupReplies(deps)).toEqual([t('cmd.login.platform_sent', undefined, 'zh')]);
        expect(groupReplies(deps).join('\n')).not.toContain('https://');
      });

      // The fixed /credentials page is allowed to be relayed (it is not bound to
      // a pending authorization flow), but in a group it still goes only to the
      // requester's DM.
      it('a platform without the endpoint: DMs an interactive /credentials card, the group sees no URL', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, true, 'group');
        vi.mocked(askPlatformToAuthorize).mockResolvedValue({ kind: 'legacy' });
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        const [, recipient, card, msgType] = vi.mocked(sendUserMessage).mock.calls[0]!;
        expect(recipient).toBe('ou_sender');
        expect(msgType).toBe('interactive');
        expectAuthorizationButtonCard(card, PAGE, 'auth_link.platform_action_button');
        expect(groupReplies(deps)).toEqual([t('auth_link.card_sent_privately', undefined, 'zh')]);
        expect(groupReplies(deps).join('\n')).not.toContain('https://');
      });

      it('a legacy platform DM failure falls back to the same requester-only button card', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, true, 'group');
        vi.mocked(askPlatformToAuthorize).mockResolvedValue({ kind: 'legacy' });
        vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
        vi.mocked(sendEphemeralCard).mockClear();
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);

        expect(sendEphemeralCard).toHaveBeenCalledTimes(1);
        const [, chatId, openId, card] = vi.mocked(sendEphemeralCard).mock.calls[0]!;
        expect(chatId).toBe(CHAT_ID);
        expect(openId).toBe('ou_sender');
        expectAuthorizationButtonCard(card, PAGE, 'auth_link.platform_action_button');
        expect(groupReplies(deps)).toEqual([t('auth_link.card_sent_ephemeral', undefined, 'zh')]);
        expect(groupReplies(deps).join('\n')).not.toContain('https://');
      });

      it('a legacy platform relay receives the original complete text without exposing it in the group', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, true, 'group');
        vi.mocked(askPlatformToAuthorize).mockResolvedValue({ kind: 'legacy' });
        const escalation = await import('../src/core/auth-link-escalation.js');
        const relay = vi.fn(async () => 'sent' as const);
        const notifyAdmins = vi.fn(async () => true);
        const factory = vi.spyOn(escalation, 'outOfRangeEscalation').mockReturnValue({
          botName: 'Claude', relayViaPlatform: relay, notifyAdmins,
        });
        onTestFinished(() => factory.mockRestore());
        vi.mocked(sendUserMessage).mockRejectedValueOnce(Object.assign(new Error('out of range'), { code: 230013 }));
        vi.mocked(sendEphemeralCard).mockClear();
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);

        expect(relay).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(PAGE));
        expect(relay.mock.calls[0]![0]).toContain(t('cmd.login.platform_step2', undefined, 'zh'));
        expect(relay.mock.calls[0]![0]).toContain(t('cmd.login.platform_note', { tool: 'lark-cli' }, 'zh'));
        expect(sendEphemeralCard).not.toHaveBeenCalled();
        expect(groupReplies(deps)).toEqual([t('auth_link.sent_by_platform', undefined, 'zh')]);
        expect(groupReplies(deps).join('\n')).not.toContain('https://');
      });

      it('a legacy platform card is not reported delivered when both private routes fail', async () => {
        const deps = withPolicy({ enabled: true, tools: ['lark-cli'] }, true, 'group');
        vi.mocked(askPlatformToAuthorize).mockResolvedValue({ kind: 'legacy' });
        vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
        vi.mocked(sendEphemeralCard).mockRejectedValueOnce(new Error('18053 chat can not be thread'));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);

        expect(groupReplies(deps)).toEqual([t('auth_link.dm_failed', { command: '/login' }, 'zh')]);
        expect(groupReplies(deps).join('\n')).not.toContain('https://');
      });
    });

    it('platform + bound: /login lark for an ungoverned tool is not hijacked to the platform', async () => {
      const deps = withPolicy({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' }, true);
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);
      expect(reply(deps)).not.toContain(PAGE);
    });
  });

  describe('/logout', () => {
    beforeEach(() => {
      vi.mocked(revokeTriggerUserAuth).mockClear();
      vi.mocked(revokeAllTriggerUserAuth).mockClear();
      vi.mocked(platformUnionIdFor).mockClear();
    });

    it('revokes only the sender, even when the text names someone else', async () => {
      const deps = makeDeps();
      await handleCommand('/logout', ROOT_ID, makeLarkMessage('/logout ou_other'), deps, LARK_APP_ID);
      expect(revokeTriggerUserAuth).toHaveBeenCalledWith({
        openId: 'ou_sender',
        appId: 'app-1',
        brand: 'feishu',
        sessionDataDir: expect.any(String),
      });
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent.length).toBeGreaterThan(0);
      expect(replyContent).not.toContain('ou_other');
    });

    it('/logout all uses the cross-bot revocation and resolves sibling brands from bots.json', async () => {
      vi.mocked(loadBotConfigs).mockReturnValueOnce([
        { larkAppId: 'app-1', brand: 'feishu' },
        { larkAppId: 'app-2', brand: 'lark' },
      ] as any);
      const deps = makeDeps();
      await handleCommand('/logout', ROOT_ID, makeLarkMessage('/logout all'), deps, LARK_APP_ID);
      expect(revokeAllTriggerUserAuth).toHaveBeenCalledTimes(1);
      expect(revokeTriggerUserAuth).not.toHaveBeenCalled();
      const args = vi.mocked(revokeAllTriggerUserAuth).mock.calls[0]![0] as {
        openId: string; appId: string; brand: string; brandOf: (appId: string) => string | undefined;
      };
      expect(args).toMatchObject({ openId: 'ou_sender', appId: 'app-1', brand: 'feishu' });
      expect(args.brandOf('app-2')).toBe('lark');
      expect(args.brandOf('app-missing')).toBeUndefined();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain(t('cmd.logout.ok_all', undefined, 'zh'));
    });

    it('/logout all reports the real partial scope when the sender union stays unresolved', async () => {
      vi.mocked(revokeAllTriggerUserAuth)
        .mockResolvedValueOnce({ ok: false, error: 'person_unresolved' })
        .mockResolvedValueOnce({ ok: false, error: 'person_unresolved' });
      const deps = makeDeps();
      await handleCommand('/logout', ROOT_ID, makeLarkMessage('/logout all'), deps, LARK_APP_ID);

      expect(platformUnionIdFor).toHaveBeenCalledExactlyOnceWith('app-1', 'ou_sender');
      expect(revokeAllTriggerUserAuth).toHaveBeenCalledTimes(2);
      expect(revokeTriggerUserAuth).toHaveBeenCalledTimes(1);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain(t('cmd.logout.ok_partial_all', undefined, 'zh'));
      expect(replyContent).not.toContain(t('cmd.logout.ok_all', undefined, 'zh'));
    });

    it('does not revoke when the sender id is unusable', async () => {
      const deps = makeDeps();
      await handleCommand('/logout', ROOT_ID, makeLarkMessage('/logout', { senderId: 'bad id' }), deps, LARK_APP_ID);
      expect(revokeTriggerUserAuth).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent.length).toBeGreaterThan(0);
    });

    it('points at the platform credentials page when this bot takes platform grants', async () => {
      const page = 'https://platform.example.test/credentials';
      const previousGetBot = vi.mocked(getBot).getMockImplementation();
      vi.mocked(platformCredentialsUrl).mockReturnValue(page);
      vi.mocked(getBot).mockImplementation((() => ({
        botName: 'Claude',
        config: {
          larkAppId: 'app-1', larkAppSecret: 'secret-1', cliId: 'claude-code' as const,
          workingDir: '~/projects', workingDirs: ['~/projects'],
          triggerUserAuth: parseTriggerUserAuthConfig({
            enabled: true, tools: ['lark-cli'], credentialSource: 'platform',
          }) ?? undefined,
        },
      })) as any);
      const deps = makeDeps();
      try {
        await handleCommand('/logout', ROOT_ID, makeLarkMessage('/logout'), deps, LARK_APP_ID);
        const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(replyContent).toContain(t('cmd.logout.platform_note', { tool: 'lark-cli', url: page }, 'zh'));
      } finally {
        vi.mocked(platformCredentialsUrl).mockReturnValue(null);
        if (previousGetBot) vi.mocked(getBot).mockImplementation(previousGetBot);
      }
    });

    it('warns that platform grants survive logout when the host is unbound', async () => {
      governBot({
        enabled: true, capabilities: ['lark-user', 'bytecloud'],
        credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
      });
      vi.mocked(platformCredentialsUrl).mockReturnValue(null);
      const deps = makeDeps();
      await handleCommand('/logout', ROOT_ID, makeLarkMessage('/logout'), deps, LARK_APP_ID);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain(t('cmd.logout.platform_unbound', undefined, 'zh'));
    });
  });

  describe('/login', () => {
    // Authorization links reach only the sender: anyone in a group who opens a
    // device/OAuth link authorizes as THEMSELVES.
    describe('auth links in a group go to the sender privately', () => {
      const replies = (deps: any) => (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.map(c => c[1] as string);
      beforeEach(() => { vi.mocked(sendUserMessage).mockClear(); });

      it.each(['/login', '/login lark', '/login bytedcli', '/login meego', '/subscribe-lark-doc https://example.feishu.cn/docx/AbCdEf12345678901234'])(
        '%s relays an availability-refused authorization link through the platform', async content => {
          governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
          const escalation = await import('../src/core/auth-link-escalation.js');
          const relay = vi.fn(async () => 'sent' as const);
          const notifyAdmins = vi.fn(async () => true);
          const factory = vi.spyOn(escalation, 'outOfRangeEscalation').mockReturnValue({ botName: 'Test bot', relayViaPlatform: relay, notifyAdmins });
          onTestFinished(() => factory.mockRestore());
          vi.mocked(sendUserMessage).mockRejectedValueOnce(Object.assign(new Error('out of range'), { code: 230013 }));
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand(content.startsWith('/subscribe') ? '/subscribe-lark-doc' : '/login', ROOT_ID, makeLarkMessage(content), deps, LARK_APP_ID);
          expect(factory).toHaveBeenCalledTimes(1);
          const [factoryAppId, factoryOpenId, isCurrent, sourceContext] = factory.mock.calls[0]!;
          expect(factoryAppId).toBe(LARK_APP_ID);
          expect(factoryOpenId).toBe('ou_sender');
          expect(typeof isCurrent === 'function' || isCurrent === undefined).toBe(true);
          expect(sourceContext).toMatchObject({
            chatId: CHAT_ID,
            chatType: 'group',
            messageId: 'msg_001',
            rootMessageId: ROOT_ID,
          });
          if (content.startsWith('/subscribe')) expect(sourceContext.reason).toBe('subscribe_doc');
          expect(relay).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/https?:/));
          expect(notifyAdmins).not.toHaveBeenCalled();
          expect(replies(deps)).toEqual([t('auth_link.sent_by_platform', undefined, 'zh')]);
        },
      );

      it('bare /login: DMs the OAuth link, the group only hears that it was sent', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        const [appId, openId, dmText] = vi.mocked(sendUserMessage).mock.calls[0]!;
        expect(appId).toBe('app-1');
        expect(openId).toBe('ou_sender');
        expect(dmText).toContain('https://open.feishu.cn/auth/v1/test');
        expect(replies(deps)).toEqual([t('auth_link.card_sent_privately', undefined, 'zh')]);
      });

      it('/login lark: a private chat gets an interactive device-authorization card', async () => {
        governBot({ enabled: true, tools: ['lark-cli'], credentialSource: 'local' });
        const deps = makeDeps(makeLegacyLarkSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);

        const call = vi.mocked(deps.sessionReply).mock.calls[0]!;
        expect(call[2]).toBe('interactive');
        expect(call[5]?.beforeWrite).toEqual(expect.any(Function));
        const card = expectAuthorizationButtonCard(call[1], 'https://lark.example.com/device', 'auth_link.action_button');
        expect(JSON.stringify(card)).toContain(t('cmd.login.lark_card_step1', undefined, 'zh'));
        expect(JSON.stringify(card)).not.toContain(t('auth_link.action_completion_hint', undefined, 'zh'));
        expect(sendUserMessage).not.toHaveBeenCalled();
      });

      it('/login lark: group DM and ephemeral fallback share the button card without a public URL', async () => {
        governBot({ enabled: true, tools: ['lark-cli'], credentialSource: 'local' });
        const deps = makeDeps(makeLegacyLarkSession({ chatType: 'group' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);
        const dm = vi.mocked(sendUserMessage).mock.calls[0]!;
        expect(dm[3]).toBe('interactive');
        expectAuthorizationButtonCard(dm[2], 'https://lark.example.com/device', 'auth_link.action_button');
        expect(replies(deps)).toEqual([t('auth_link.card_sent_privately', undefined, 'zh')]);
        expect(replies(deps).join('\n')).not.toContain('https://');

        vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
        vi.mocked(sendEphemeralCard).mockClear();
        const fallback = makeDeps(makeLegacyLarkSession({ chatType: 'group' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), fallback, LARK_APP_ID);
        const [, chatId, openId, card] = vi.mocked(sendEphemeralCard).mock.calls[0]!;
        expect(chatId).toBe(CHAT_ID);
        expect(openId).toBe('ou_sender');
        expectAuthorizationButtonCard(card, 'https://lark.example.com/device', 'auth_link.action_button');
        expect(replies(fallback)).toEqual([t('auth_link.card_sent_ephemeral', undefined, 'zh')]);
        expect(replies(fallback).join('\n')).not.toContain('https://');

        vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
        vi.mocked(sendEphemeralCard).mockRejectedValueOnce(new Error('18053 chat can not be thread'));
        const undelivered = makeDeps(makeLegacyLarkSession({ chatType: 'group' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), undelivered, LARK_APP_ID);
        expect(replies(undelivered)).toEqual([t('auth_link.dm_failed', { command: '/login lark' }, 'zh')]);
        expect(replies(undelivered).join('\n')).not.toContain('https://');
      });

      it('/login lark: a credential-route change during begin prevents card delivery', async () => {
        governBot({ enabled: true, tools: ['lark-cli'], credentialSource: 'local' });
        const previous = vi.mocked(getBot).getMockImplementation()!;
        const bot = getBot(LARK_APP_ID);
        vi.mocked(beginLarkCliLogin).mockImplementationOnce(async () => {
          vi.mocked(getBot).mockReturnValue({
            ...bot,
            config: {
              ...bot.config,
              triggerUserAuth: parseTriggerUserAuthConfig({
                enabled: true, tools: ['lark-cli'], credentialSource: 'platform',
              }),
            },
          } as any);
          return { authUrl: 'https://lark.example.com/device' };
        });
        const deps = makeDeps(makeLegacyLarkSession({ chatType: 'group' }));
        try {
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);
          expect(replies(deps)).toEqual([t('cmd.login.policy_changed', undefined, 'zh')]);
          expect(sendUserMessage).not.toHaveBeenCalled();
          expect(sendEphemeralCard).not.toHaveBeenCalled();
        } finally {
          vi.mocked(getBot).mockImplementation(previous);
        }
      });

      it('/login bytedcli: the ByteCloud button card is DMed too', async () => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
        const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
        const call = vi.mocked(sendUserMessage).mock.calls[0]!;
        expect(call[1]).toBe('ou_sender');
        expect(call[3]).toBe('interactive');
        const card = expectAuthorizationButtonCard(
          call[2], 'https://cloud.example.com/auth?state=x', 'auth_link.action_button',
        );
        expect(JSON.stringify(card)).toContain(t('cmd.login.bytedcli_card_step1', undefined, 'zh'));
        expect(JSON.stringify(card)).not.toContain(t('auth_link.action_completion_hint', undefined, 'zh'));
        expect(replies(deps)).toEqual([t('auth_link.card_sent_privately', undefined, 'zh')]);
        expect(replies(deps).join('\n')).not.toContain('https://');
      });

      it('DM fails: the link goes in a card only the sender sees, never into the group', async () => {
        const { sendEphemeralCard } = await import('../src/im/lark/client.js');
        vi.mocked(sendEphemeralCard).mockClear();
        vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
        const ds = makeDaemonSession({ chatType: 'group' });
        const deps = makeDeps(ds);
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(vi.mocked(sendEphemeralCard)).toHaveBeenCalledTimes(1);
        const [, chatId, openId, card] = vi.mocked(sendEphemeralCard).mock.calls[0];
        expect(chatId).toBe(ds.chatId);
        expect(openId).toBe('ou_sender');
        expect(card).toContain('https://open.feishu.cn/auth/v1/test');
        const text = replies(deps).join('\n');
        expect(text).toBe(t('auth_link.card_sent_ephemeral', undefined, 'zh'));
        expect(text).not.toContain('https://');
      });

      it('/login bytedcli: DM failure falls back to the same sender-only button card', async () => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
        vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
        vi.mocked(sendEphemeralCard).mockClear();
        const ds = makeDaemonSession({ chatType: 'group' });
        const deps = makeDeps(ds);
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);

        expect(sendEphemeralCard).toHaveBeenCalledTimes(1);
        const [, chatId, openId, card] = vi.mocked(sendEphemeralCard).mock.calls[0]!;
        expect(chatId).toBe(ds.chatId);
        expect(openId).toBe('ou_sender');
        expectAuthorizationButtonCard(card, 'https://cloud.example.com/auth?state=x', 'auth_link.action_button');
        expect(replies(deps)).toEqual([t('auth_link.card_sent_ephemeral', undefined, 'zh')]);
        expect(replies(deps).join('\n')).not.toContain('https://');
      });

      it('DM and the sender-only card both fail: says where to get it, never posts the link', async () => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
        const { sendEphemeralCard } = await import('../src/im/lark/client.js');
        vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
        vi.mocked(sendEphemeralCard).mockRejectedValueOnce(new Error('18053 chat can not be thread'));
        const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
        const text = replies(deps).join('\n');
        expect(text).toBe(t('auth_link.dm_failed', { command: '/login bytedcli' }, 'zh'));
        expect(text).not.toContain('https://');
      });

      describe('/login meego', () => {
        let restore: (() => void) | undefined;
        beforeEach(async () => {
          const previous = vi.mocked(getBot).getMockImplementation()!;
          vi.mocked(getBot).mockImplementation(((id?: string) => {
            const bot = previous(id as any) as any;
            return { ...bot, config: { ...bot.config, triggerUserAuth: { enabled: true, tools: ['bytedcli'] } } };
          }) as any);
          restore = () => vi.mocked(getBot).mockImplementation(previous);
          const { requestMeegoLogin } = await import('../src/services/meego-auth.js');
          vi.mocked(requestMeegoLogin).mockClear();
        });
        afterEach(() => restore?.());

        it('DMs an interactive Meego card to the sender, for that person\'s shared login', async () => {
          const { requestMeegoLogin } = await import('../src/services/meego-auth.js');
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego'), deps, LARK_APP_ID);
          expect(requestMeegoLogin).toHaveBeenCalledExactlyOnceWith('ou_sender', undefined, LARK_APP_ID, { retryNotSaved: true });
          const [, openId, dmCard, msgType] = vi.mocked(sendUserMessage).mock.calls[0]!;
          expect(openId).toBe('ou_sender');
          expect(msgType).toBe('interactive');
          const card = expectAuthorizationButtonCard(
            dmCard, 'https://meego.example/device?code=M1', 'auth_link.action_button',
          );
          expect(JSON.stringify(card)).toContain(t('auth_link.meego_card_body', undefined, 'zh'));
          expect(JSON.stringify(card)).not.toContain(t('auth_link.action_completion_hint', undefined, 'zh'));
          expect(replies(deps)).toEqual([t('auth_link.card_sent_privately', undefined, 'zh')]);
          expect(replies(deps).join('\n')).not.toContain('https://');
        });

        it('uses an interactive Meego card in a private chat', async () => {
          const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego'), deps, LARK_APP_ID);
          const call = vi.mocked(deps.sessionReply).mock.calls[0]!;
          expect(call[2]).toBe('interactive');
          expectAuthorizationButtonCard(call[1], 'https://meego.example/device?code=M1', 'auth_link.action_button');
          expect(sendUserMessage).not.toHaveBeenCalled();
        });

        it('falls back to a requester-only Meego button card when DM fails', async () => {
          vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
          vi.mocked(sendEphemeralCard).mockClear();
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego'), deps, LARK_APP_ID);
          const [, chatId, openId, card] = vi.mocked(sendEphemeralCard).mock.calls[0]!;
          expect(chatId).toBe(CHAT_ID);
          expect(openId).toBe('ou_sender');
          expectAuthorizationButtonCard(card, 'https://meego.example/device?code=M1', 'auth_link.action_button');
          expect(replies(deps)).toEqual([t('auth_link.card_sent_ephemeral', undefined, 'zh')]);
          expect(replies(deps).join('\n')).not.toContain('https://');
        });

        it('does not write a Meego card after its capability is disabled during login', async () => {
          const { requestMeegoLogin } = await import('../src/services/meego-auth.js');
          vi.mocked(requestMeegoLogin).mockImplementationOnce(async () => {
            vi.mocked(getBot).mockReturnValue({
              ...getBot(LARK_APP_ID),
              config: {
                ...getBot(LARK_APP_ID).config,
                triggerUserAuth: { enabled: true, tools: ['lark-cli'], capabilities: ['lark-user'] },
              },
            } as any);
            return { state: 'link', authUrl: 'https://meego.example/device?code=M1' };
          });
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego'), deps, LARK_APP_ID);
          expect(sendUserMessage).not.toHaveBeenCalled();
          expect(sendEphemeralCard).not.toHaveBeenCalled();
          expect(replies(deps)).toEqual([]);
        });

        it.each(['/login meego dcar', '/login meego DCAR', '/login meego --tenant dcar', '/login meego --tenant=dcar'])(
          '%s logs in to the dcar tenant, and the fallback names it', async (text) => {
            const { requestMeegoLogin } = await import('../src/services/meego-auth.js');
            const { sendEphemeralCard } = await import('../src/im/lark/client.js');
            vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
            vi.mocked(sendEphemeralCard).mockRejectedValueOnce(new Error('18053'));
            const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
            await handleCommand('/login', ROOT_ID, makeLarkMessage(text), deps, LARK_APP_ID);
            expect(requestMeegoLogin).toHaveBeenCalledExactlyOnceWith('ou_sender', 'dcar', LARK_APP_ID, { retryNotSaved: true });
            expect(replies(deps)).toEqual([t('auth_link.dm_failed', { command: '/login meego dcar' }, 'zh')]);
          });

        it('a tenant bytedcli does not have: says which ones exist, starts nothing', async () => {
          const { requestMeegoLogin } = await import('../src/services/meego-auth.js');
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego boe'), deps, LARK_APP_ID);
          expect(requestMeegoLogin).not.toHaveBeenCalled();
          expect(sendUserMessage).not.toHaveBeenCalled();
          expect(replies(deps)).toEqual([t('cmd.login.meego_tenant_invalid', { tenants: 'dcar' }, 'zh')]);
        });

        it('DM and card both fail: points to /login meego elsewhere, never the link', async () => {
          const { sendEphemeralCard } = await import('../src/im/lark/client.js');
          vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error('230013'));
          vi.mocked(sendEphemeralCard).mockRejectedValueOnce(new Error('18053'));
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego'), deps, LARK_APP_ID);
          expect(replies(deps)).toEqual([t('auth_link.dm_failed', { command: '/login meego' }, 'zh')]);
        });

        it('already logged in: says so and sends nothing', async () => {
          const { requestMeegoLogin } = await import('../src/services/meego-auth.js');
          vi.mocked(requestMeegoLogin).mockResolvedValueOnce({ state: 'ready' });
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego'), deps, LARK_APP_ID);
          expect(sendUserMessage).not.toHaveBeenCalled();
          expect(replies(deps)).toEqual([t('cmd.login.meego_ready', undefined, 'zh')]);
        });

        it.each([
          ['/login bytedcli', { enabled: true, tools: ['bytedcli'], capabilities: ['meego'] }],
          ['/login bytedcli', { enabled: true, tools: ['lark-cli'], capabilities: ['lark-user'] }],
          ['/login lark', { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] }],
        ])('%s with that capability off: says the machine login is used, mints no link', async (text, triggerUserAuth) => {
          const previous = vi.mocked(getBot).getMockImplementation()!;
          vi.mocked(getBot).mockImplementation(((id?: string) => {
            const bot = previous(id as any) as any;
            return { ...bot, config: { ...bot.config, triggerUserAuth, larkToolBinding: false } };
          }) as any);
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage(text), deps, LARK_APP_ID);
          vi.mocked(getBot).mockImplementation(previous);
          expect(sendUserMessage).not.toHaveBeenCalled();
          expect(replies(deps)).toEqual([t('cmd.login.native', { provider: text.includes('lark') ? t('trigger_user_auth.provider_lark', undefined, 'zh') : 'ByteCloud' }, 'zh')]);
        });

        it('/login status for a meego-only bot reports the Meego line, not the legacy token status', async () => {
          const previous = vi.mocked(getBot).getMockImplementation()!;
          vi.mocked(getBot).mockImplementation(((id?: string) => {
            const bot = previous(id as any) as any;
            return { ...bot, config: { ...bot.config, triggerUserAuth: { enabled: true, tools: ['bytedcli'], capabilities: ['meego'] }, larkToolBinding: false } };
          }) as any);
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login status'), deps, LARK_APP_ID);
          vi.mocked(getBot).mockImplementation(previous);
          expect(replies(deps)).toEqual([t('cmd.login.meego_status', undefined, 'zh')]);
        });

        it('meego switched off while bytecloud is on: says Meego uses the machine login, starts nothing', async () => {
          const previous = vi.mocked(getBot).getMockImplementation()!;
          vi.mocked(getBot).mockImplementation(((id?: string) => {
            const bot = previous(id as any) as any;
            return { ...bot, config: { ...bot.config, triggerUserAuth: { enabled: true, tools: ['bytedcli'], capabilities: ['bytecloud'] } } };
          }) as any);
          const { requestMeegoLogin } = await import('../src/services/meego-auth.js');
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego'), deps, LARK_APP_ID);
          vi.mocked(getBot).mockImplementation(previous);
          expect(requestMeegoLogin).not.toHaveBeenCalled();
          expect(sendUserMessage).not.toHaveBeenCalled();
          expect(replies(deps)).toEqual([t('cmd.login.meego_native', undefined, 'zh')]);
        });

        it('bot does not run bytedcli as the person: explains the configuration, starts nothing', async () => {
          restore?.();
          const { requestMeegoLogin } = await import('../src/services/meego-auth.js');
          const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login meego'), deps, LARK_APP_ID);
          expect(requestMeegoLogin).not.toHaveBeenCalled();
          expect(replies(deps)).toEqual([t('cmd.login.meego_native', undefined, 'zh')]);
        });
      });

      it('no session yet in a p2p chat: replies inline', async () => {
        const deps = makeDeps();
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login', { chatType: 'p2p' }), deps, LARK_APP_ID);
        expect(sendUserMessage).not.toHaveBeenCalled();
        expect(replies(deps)[0]).toContain('https://open.feishu.cn/auth/v1/test');
      });

      it('no session and unknown chat type: treated as a group', async () => {
        const deps = makeDeps();
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);
        expect(sendUserMessage).toHaveBeenCalledTimes(1);
        expect(replies(deps).join('\n')).not.toContain('https://');
      });
    });

    it('allows a hosted bot without AppSecret to start the authorization-code login', async () => {
      const previous = vi.mocked(getBot).getMockImplementation()!;
      vi.mocked(getBot).mockImplementation(((id?: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: {
          ...bot.config,
          larkAppSecret: '',
          larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef: '/private/hosted.json' },
        } };
      }) as any);
      onTestFinished(() => vi.mocked(getBot).mockImplementation(previous));
      const deps = makeDeps();
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login', { chatType: 'p2p' }), deps, LARK_APP_ID);
      expect(generateAuthUrl).toHaveBeenCalledWith('app-1', '', 'feishu', [], 'ou_sender', undefined);
      const reply = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(reply).toContain('https://open.feishu.cn/auth/v1/test');
      expect(reply).not.toContain(t('cmd.login.no_credentials', undefined, 'zh'));
    });

    it('should return OAuth URL', async () => {
      const ds = makeDaemonSession({ chatType: 'p2p' });
      const deps = makeDeps(ds);

      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);

      // brand 第三参：测试 bot 未配 brand → normalizeBrand → 'feishu'。
      // 第五参是发起人 open_id：token 代表一个人而不是一个 bot，不带它的话同一个
      // bot 里第二个人 /login 会覆盖第一个人，之后所有人都在用最后那个人的权限。
      expect(generateAuthUrl).toHaveBeenCalledWith('app-1', 'secret-1', 'feishu', [], 'ou_sender', undefined);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('飞书用户授权');
      expect(replyContent).toContain('https://open.feishu.cn/auth/v1/test');
    });

    // 回调方式直接体现在交互卡片里：loopback 给粘贴表单，自动回调给无复制
    // 说明和 20029 一键降级，不再让用户手抄长步骤或打开 DevTools。
    it('shows the loopback paste form when no oauthRedirectBase is configured', async () => {
      const ds = makeDaemonSession({ chatType: 'p2p' });
      const deps = makeDeps(ds);
      vi.mocked(resolveOAuthRedirectUri).mockReturnValue('http://127.0.0.1:9768/callback');

      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('粘贴到下方表单');
      expect(replyContent).toContain('user_oauth_callback_submit');
      expect(replyContent).not.toContain('user_oauth_loopback');
    });

    it('shows automatic completion and the 20029 loopback action when oauthRedirectBase is configured', async () => {
      const ds = makeDaemonSession({ chatType: 'p2p' });
      const deps = makeDeps(ds);
      vi.mocked(resolveOAuthRedirectUri).mockReturnValue('https://botmux.example.com/oauth/callback');

      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);

      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('无需复制链接');
      expect(replyContent).toContain('user_oauth_loopback');
      expect(replyContent).toContain('修复开放平台回调');
      expect(replyContent).not.toContain('user_oauth_callback_submit');
    });

    it('/login tags uses the same private interactive OAuth card', async () => {
      const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login tags'), deps, LARK_APP_ID);
      expect(generateAuthUrl).toHaveBeenCalledWith(
        'app-1', 'secret-1', 'feishu', FEED_GROUP_OAUTH_SCOPES, 'ou_sender', undefined,
      );
      const card = vi.mocked(deps.sessionReply).mock.calls[0]?.[1] as string;
      expect(card).toContain('"schema":"2.0"');
      expect(card).toContain('im:feed_group');
      expect(card).toContain('user_oauth_');
    });

    it('/login tags synchronizes hosted OAuth and forwards the current clientAssertion', async () => {
      const clientAssertion = { oauthBaseUrl: 'https://oauth.example.test' } as any;
      vi.mocked(getBot).mockImplementation(((id?: string) => ({
        ...defaultGetBot(id), resolvedAllowedUsers: ['ou_sender'],
        config: { ...defaultGetBot(id).config, clientAssertion },
      })) as any);
      onTestFinished(() => vi.mocked(getBot).mockImplementation(defaultGetBot as any));
      const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));

      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login tags'), deps, LARK_APP_ID);

      expect(syncHostedOAuthTransport).toHaveBeenCalledWith(expect.objectContaining({ clientAssertion }));
      expect(generateAuthUrl).toHaveBeenCalledWith(
        'app-1', 'secret-1', 'feishu', FEED_GROUP_OAUTH_SCOPES, 'ou_sender', undefined, clientAssertion,
      );
      expect(vi.mocked(syncHostedOAuthTransport).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(generateAuthUrl).mock.invocationCallOrder[0]!);
    });

    // ByteCloud SSO is a different identity provider from Feishu OAuth, with no
    // conversion between them, so `/login` and `/login bytedcli` are two
    // separate authorizations. Split into begin/done because the device-code
    // flow needs a human to go click something — blocking the session on that
    // would hold the turn open for as long as they take.
    // Feishu returns a structured `missing_scopes` array on 99991679, so "ask for
    // exactly what was refused" needs no guessing — and no giant default set
    // that makes every person approve permissions they will never use.
    describe('/login --scope', () => {
      it('accepts a user scope declared for this bot', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'botmux-login-extra-scopes-'));
        const previous = vi.mocked(getBot).getMockImplementation()!;
        try {
          const file = join(dir, 'scopes.json');
          const scope = 'custom:feature:read';
          writeFileSync(file, JSON.stringify([scope]));
          vi.mocked(getBot).mockImplementation((id => {
            const bot = previous(id);
            return { ...bot, config: { ...bot.config, extraScopesFile: file } };
          }) as typeof getBot);
          const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));

          await handleCommand('/login', ROOT_ID, makeLarkMessage(`/login --scope ${scope}`), deps, LARK_APP_ID);

          expect(generateAuthUrl).toHaveBeenCalledWith('app-1', 'secret-1', 'feishu', [scope], 'ou_sender', undefined);
        } finally {
          vi.mocked(getBot).mockImplementation(previous);
          rmSync(dir, { recursive: true, force: true });
        }
      });

      it('passes an explicit document scope and the requesting user to OAuth', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login --scope docx:document:readonly'), deps, LARK_APP_ID);
        expect(generateAuthUrl).toHaveBeenCalledWith(
          'app-1', 'secret-1', 'feishu', ['docx:document:readonly'], 'ou_sender', undefined,
        );
      });

      it('builds an authorization URL carrying the requested scopes', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login --scope docx:document:write_only'), deps, LARK_APP_ID);

        expect(generateAuthUrl).toHaveBeenCalledWith(
          'app-1', 'secret-1', 'feishu', ['docx:document:write_only'], 'ou_sender', undefined,
        );
        expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('docx:document:write_only');
      });

      it('accepts several scopes at once', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand(
          '/login', ROOT_ID,
          makeLarkMessage('/login --scope docx:document:write_only drive:file:upload'), deps, LARK_APP_ID,
        );
        expect(generateAuthUrl).toHaveBeenCalledWith(
          'app-1', 'secret-1', 'feishu', ['docx:document:write_only', 'drive:file:upload'], 'ou_sender', undefined,
        );
      });

      // 附件下载失败的提示让人发 `/login --scope im:resource` 单独授权；它不在建 bot 用的
      // 用户权限清单里（用户身份要企业管理员审批），但必须能申请。
      it('accepts the on-demand attachment download scope', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login --scope im:resource'), deps, LARK_APP_ID);
        expect(generateAuthUrl).toHaveBeenCalledWith('app-1', 'secret-1', 'feishu', ['im:resource'], 'ou_sender', undefined);
      });

      // 高敏的「以本人身份发消息」权限同样只走显式按需授权：不在默认 user 桶，
      // 但 `/login --scope im:message.send_as_user` 的名称校验必须放行。
      it('accepts the high-sensitivity send_as_user scope only on explicit request', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand(
          '/login', ROOT_ID, makeLarkMessage('/login --scope im:message.send_as_user'), deps, LARK_APP_ID,
        );
        expect(generateAuthUrl).toHaveBeenCalledWith(
          'app-1', 'secret-1', 'feishu', ['im:message.send_as_user'], 'ou_sender', undefined,
        );
      });

      // A typo does not degrade — Feishu rejects the whole authorize URL with
      // 20043 and the person is handed a link that just fails to open, with no
      // hint which word was wrong. Catch it here where we can name it.
      it('refuses a scope name that does not exist', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand(
          '/login', ROOT_ID, makeLarkMessage('/login --scope docx:documnet'), deps, LARK_APP_ID,
        );
        expect(generateAuthUrl).not.toHaveBeenCalled();
        expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('docx:documnet');
      });

      // Guards the catalog actually loading: if the JSON failed to bundle,
      // isKnownLarkUserScope accepts everything and the typo test above would
      // pass for the wrong reason.
      it('accepts a scope that really exists', () => {
        expect(isKnownLarkUserScope('docx:document:readonly')).toBe(true);
        expect(isKnownLarkUserScope('docx:document')).toBe(false); // only :readonly/:create/:write_only
      });

      it('explains itself when no scope is given', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login --scope'), deps, LARK_APP_ID);
        expect(generateAuthUrl).not.toHaveBeenCalled();
        expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('/login --scope');
      });

      it('allows an uncataloged but syntactically valid scope when --force is specified', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand(
          '/login', ROOT_ID, makeLarkMessage('/login --force --scope uncataloged:custom:scope'), deps, LARK_APP_ID,
        );
        expect(generateAuthUrl).toHaveBeenCalledWith(
          'app-1', 'secret-1', 'feishu', ['uncataloged:custom:scope'], 'ou_sender', undefined,
        );
      });

      it('handles multiple adjacent --force flags without leaving leftover tokens', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand(
          '/login', ROOT_ID, makeLarkMessage('/login --force --force --scope uncataloged:custom:scope'), deps, LARK_APP_ID,
        );
        expect(generateAuthUrl).toHaveBeenCalledWith(
          'app-1', 'secret-1', 'feishu', ['uncataloged:custom:scope'], 'ou_sender', undefined,
        );
      });

      it('handles mixed --scope and --force order with multiple --scope tokens', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand(
          '/login', ROOT_ID,
          makeLarkMessage('/login --scope docx:document:readonly --force --scope uncataloged:custom:scope'),
          deps, LARK_APP_ID,
        );
        expect(generateAuthUrl).toHaveBeenCalledWith(
          'app-1', 'secret-1', 'feishu', ['docx:document:readonly', 'uncataloged:custom:scope'], 'ou_sender', undefined,
        );
      });

      it('explains itself when --force is provided without any scopes', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login --force'), deps, LARK_APP_ID);
        expect(generateAuthUrl).not.toHaveBeenCalled();
        expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('/login --scope');
      });

      it('accepts new Base v3 block and appmode scopes without --force', async () => {
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand(
          '/login', ROOT_ID, makeLarkMessage('/login --scope base:appmode:read base:block:read'), deps, LARK_APP_ID,
        );
        expect(generateAuthUrl).toHaveBeenCalledWith(
          'app-1', 'secret-1', 'feishu', ['base:appmode:read', 'base:block:read'], 'ou_sender', undefined,
        );
      });
    });

    describe('/login bytedcli', () => {
      it.each(['/login bytedcli done', '/login done'])('retains authorization on provider outage: %s', async command => {
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-1');
        vi.mocked(completeBytedcliLogin).mockResolvedValueOnce({ state: 'unavailable' });
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage(command), deps, LARK_APP_ID);
        const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(text).toContain('授权服务暂时不可用');
        expect(text).toContain('无需重新授权');
        expect(text).not.toContain('再试一次');
      });

      it('reports an unavailable status instead of an unauthorized identity', async () => {
        const prev = vi.mocked(getBot).getMockImplementation();
        vi.mocked(getBot).mockImplementation((...args: any[]) => ({
          ...prev!(...args), config: { ...prev!(...args).config, triggerUserAuth: { enabled: true, tools: ['bytedcli'] } },
        }) as any);
        vi.mocked(hasBytedcliHome).mockRejectedValueOnce(new Error('provider unavailable'));
        try {
          const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login status'), deps, LARK_APP_ID);
          const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
          expect(text).toContain('授权服务暂时不可用');
          expect(text).not.toContain('未授权');
        } finally { vi.mocked(getBot).mockImplementation(prev!); }
      });

      it('returns an interactive ByteCloud card and keeps it separate from Feishu', async () => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);

        const call = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(call[2]).toBe('interactive');
        const card = expectAuthorizationButtonCard(
          call[1], 'https://cloud.example.com/auth?state=x', 'auth_link.action_button',
        );
        expect(startBytedcliLogin).toHaveBeenCalledWith('ou_sender');
        expect(JSON.stringify(card)).toContain(t('cmd.login.bytedcli_card_step1', undefined, 'zh'));
        expect(JSON.stringify(card)).toContain('/login bytedcli done');
        expect(JSON.stringify(card)).not.toContain(t('auth_link.action_completion_hint', undefined, 'zh'));
        // Without this the person reasonably assumes their Feishu /login covered it.
        expect(JSON.stringify(card)).toContain(t('cmd.login.bytedcli_note', undefined, 'zh'));
        expect(sendUserMessage).not.toHaveBeenCalled();
      });

      // bytedcli 0.186+ answers `--begin` with the login it already holds and no
      // link. That used to read "❌ 无法发起 ByteCloud 授权：bytedcli auth login
      // --begin" to someone who was authorized all along.
      it('an existing ByteCloud login is reported as authorized, with no link and no failure', async () => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'], capabilities: ['bytecloud'] });
        vi.mocked(startBytedcliLogin).mockResolvedValueOnce({ state: 'authorized' });
        const deps = makeDeps(makeDaemonSession({ chatType: 'group' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
        const text = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1])).join('\n');
        expect(text).toContain(t('cmd.login.bytedcli_already', undefined, 'zh'));
        expect(text).toContain(t('cmd.login.bytedcli_enabled', undefined, 'zh'));
        expect(text).not.toContain('❌');
        expect(text).not.toContain('https://');
        expect(vi.mocked(sendUserMessage)).not.toHaveBeenCalled();
      });

      // Whatever the CLI version: an older bytedcli would hand out a fresh link
      // to someone already logged in, and a link they already approved (but
      // never sent `done` for) would otherwise be sent to them again.
      it.each([
        ['a login already in force', () => {
          vi.mocked(describeBytedcliAuth).mockResolvedValueOnce({ state: 'authorized' });
        }],
        ['a link they approved without sending done', () => {
          vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-1');
          vi.mocked(completeBytedcliLogin).mockResolvedValueOnce({ state: 'authorized' });
        }],
      ])('reports %s as authorized without starting a login', async (_name, arrange) => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
        arrange();
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
        expect(startBytedcliLogin).not.toHaveBeenCalled();
        const text = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1])).join('\n');
        expect(text).toContain(t('cmd.login.bytedcli_already', undefined, 'zh'));
        expect(text).not.toContain('https://');
      });

      it('resends a link that is still waiting for approval', async () => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-1');
        vi.mocked(completeBytedcliLogin).mockResolvedValueOnce({ state: 'pending' });
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
        expect(completeBytedcliLogin).toHaveBeenCalledWith('ou_sender', 'tok-1');
        expect(startBytedcliLogin).toHaveBeenCalledWith('ou_sender');
        expect(vi.mocked(deps.sessionReply).mock.calls[0][1]).toContain('https://cloud.example.com/auth?state=x');
      });

      it('a login that cannot start shows bytedcli\'s own reason, not a fixed command name', async () => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
        vi.mocked(startBytedcliLogin).mockResolvedValueOnce({ state: 'failed', detail: 'BYTECLOUD_AUTH_RUNTIME_ERROR: login challenge not found' });
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli'), deps, LARK_APP_ID);
        expect(vi.mocked(deps.sessionReply).mock.calls.map(c => c[1])).toEqual([t('cmd.login.bytedcli_begin_failed',
          { detail: 'BYTECLOUD_AUTH_RUNTIME_ERROR: login challenge not found' }, 'zh')]);
      });

      it.each([
        { name: 'absent', policy: undefined, enabled: false, git: false },
        { name: 'disabled', policy: { enabled: false }, enabled: false, git: false },
        { name: 'lark only', policy: { enabled: true, tools: ['lark-cli'], gitHost: 'code.example.com' }, enabled: false, git: false },
        { name: 'bytedcli', policy: { enabled: true, tools: ['bytedcli'] }, enabled: true, git: false },
        { name: 'bytedcli with git', policy: { enabled: true, tools: ['bytedcli'], gitHost: 'code.example.com' }, enabled: true, git: true },
      ])('reports saved authorization and the $name policy on done', async ({ policy, enabled, git }) => {
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-1');
        vi.mocked(completeBytedcliLogin).mockResolvedValue({ state: 'authorized' });
        const bot = defaultGetBot();
        vi.mocked(getBot).mockReturnValue({
          ...bot,
          config: { ...bot.config, triggerUserAuth: parseTriggerUserAuthConfig(policy) ?? undefined },
        } as any);
        for (const command of ['/login bytedcli done', '/login done']) {
          const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage(command), deps, LARK_APP_ID);

          expect(completeBytedcliLogin).toHaveBeenCalledWith('ou_sender', 'tok-1');
          const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
          expect(text).toContain('授权已保存');
          if (enabled) {
            expect(text).toContain('已为 bytedcli 启用');
            expect(text).not.toContain('triggerUserAuth.enabled');
          } else {
            expect(text).toContain('triggerUserAuth.enabled');
            expect(text).toContain('triggerUserAuth.capabilities');
            expect(text).not.toContain('已为 bytedcli 启用');
          }
          expect(text.includes('code.example.com')).toBe(git);
        }
      });

      // Not an error: they just have not clicked yet. Reporting a failure would
      // send them off to start over for no reason.
      it('says pending, not failed, when the person has not authorized yet', async () => {
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-1');
        vi.mocked(completeBytedcliLogin).mockResolvedValue({ state: 'pending' });
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli done'), deps, LARK_APP_ID);

        const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(text).toContain('还没检测到授权完成');
      });

      it('tells them to start one when done arrives with no challenge', async () => {
        vi.mocked(pendingBytedcliChallenge).mockReturnValue(null);
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli done'), deps, LARK_APP_ID);

        expect(completeBytedcliLogin).not.toHaveBeenCalled();
        expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('/login bytedcli');
      });

      // The challenge is keyed by the person who started it, so one person's
      // `done` can never complete somebody else's login.
      it('resumes the challenge belonging to the sender', async () => {
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-1');
        const deps = makeDeps(makeDaemonSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login bytedcli done'), deps, LARK_APP_ID);

        expect(pendingBytedcliChallenge).toHaveBeenCalledWith('ou_sender');
      });
    });

    describe('/login done — both providers are independent', () => {
      // F-D: an already-lark-authorized person with a pending ByteCloud login
      // used to be swallowed by the lark branch and get "no active login".
      it('completes a pending bytedcli login while reporting lark already authorized', async () => {
        vi.mocked(pendingLarkCliChallenge).mockReturnValue(null);
        vi.mocked(hasLarkCliHome).mockReturnValue(true);
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-1');
        vi.mocked(completeBytedcliLogin).mockResolvedValue({ state: 'authorized' });
        try {
          const deps = makeDeps(makeLegacyLarkSession({ chatType: 'p2p' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login done'), deps, LARK_APP_ID);

          expect(completeLarkCliLogin).not.toHaveBeenCalled();
          expect(completeBytedcliLogin).toHaveBeenCalledWith('ou_sender', 'tok-1');
          const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
          expect(text).toContain(t('cmd.login.lark_status_yes', undefined, 'zh'));
          expect(text).toContain(t('cmd.login.bytedcli_ok', undefined, 'zh'));
        } finally {
          vi.mocked(pendingLarkCliChallenge).mockReturnValue(null);
          vi.mocked(hasLarkCliHome).mockReturnValue(false);
          vi.mocked(pendingBytedcliChallenge).mockReturnValue(null);
          vi.mocked(completeBytedcliLogin).mockResolvedValue({ state: 'authorized' });
        }
      });

      it('completes pending challenges for BOTH providers in one reply', async () => {
        vi.mocked(pendingLarkCliChallenge).mockReturnValue({ deviceCode: 'dc-1', authUrl: 'https://lark/x', createdAt: Date.now() });
        vi.mocked(completeLarkCliLogin).mockResolvedValue({ state: 'authorized' });
        vi.mocked(pendingBytedcliChallenge).mockReturnValue('tok-1');
        vi.mocked(completeBytedcliLogin).mockResolvedValue({ state: 'authorized' });
        try {
          const deps = makeDeps(makeLegacyLarkSession({ chatType: 'p2p' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login done'), deps, LARK_APP_ID);

          expect(completeLarkCliLogin).toHaveBeenCalledWith('ou_sender');
          expect(completeBytedcliLogin).toHaveBeenCalledWith('ou_sender', 'tok-1');
          const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
          expect(text).toContain(t('cmd.login.lark_ok', undefined, 'zh'));
          expect(text).toContain(t('cmd.login.bytedcli_ok', undefined, 'zh'));
        } finally {
          vi.mocked(pendingLarkCliChallenge).mockReturnValue(null);
          vi.mocked(completeLarkCliLogin).mockResolvedValue({ state: 'failed', detail: 'no active login — please start again' });
          vi.mocked(pendingBytedcliChallenge).mockReturnValue(null);
          vi.mocked(completeBytedcliLogin).mockResolvedValue({ state: 'authorized' });
        }
      });

      it('reports both sides already authorized with no pending challenge', async () => {
        vi.mocked(hasLarkCliHome).mockReturnValue(true);
        vi.mocked(hasBytedcliHome).mockResolvedValue(true);
        try {
          const deps = makeDeps(makeLegacyLarkSession({ chatType: 'p2p' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login done'), deps, LARK_APP_ID);

          expect(completeLarkCliLogin).not.toHaveBeenCalled();
          expect(completeBytedcliLogin).not.toHaveBeenCalled();
          const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
          expect(text).toContain(t('cmd.login.lark_status_yes', undefined, 'zh'));
          expect(text).toContain(t('cmd.login.bytedcli_status_yes', undefined, 'zh'));
        } finally {
          vi.mocked(hasLarkCliHome).mockReturnValue(false);
          vi.mocked(hasBytedcliHome).mockResolvedValue(false);
        }
      });

      it('points at the begin commands when neither side has anything pending', async () => {
        const deps = makeDeps(makeLegacyLarkSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login done'), deps, LARK_APP_ID);

        const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(text).toContain(t('cmd.login.no_challenge', undefined, 'zh'));
      });
    });

    describe('/login lark device-flow reply', () => {
      // F-E: the begin reply must say what to do after the tap. With the turn
      // path now completing pending logins, retrying just works — say so, and
      // still mention /login done as an explicit confirmation path.
      it('includes the post-authorization step after the link', async () => {
        governBot({ enabled: true, tools: ['lark-cli', 'bytedcli'] });
        const deps = makeDeps(makeLegacyLarkSession({ chatType: 'p2p' }));
        await handleCommand('/login', ROOT_ID, makeLarkMessage('/login lark'), deps, LARK_APP_ID);

        const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
        expect(text).toContain('https://lark.example.com/device');
        expect(text).toContain(t('cmd.login.lark_step2', undefined, 'zh'));
        expect(text).toContain('重试');
      });

      it('sends the same device reply for bare /login on a governed bot', async () => {
        const prevGetBot = vi.mocked(getBot).getMockImplementation();
        vi.mocked(getBot).mockImplementation((() => ({
          botName: 'Claude',
          config: {
            larkAppId: 'app-1', larkAppSecret: 'secret-1', cliId: 'claude-code' as const,
            workingDir: '~/projects', workingDirs: ['~/projects'],
            triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'] }) ?? undefined,
          },
        })) as any);
        try {
          const deps = makeDeps(makeLegacyLarkSession({ chatType: 'p2p' }));
          await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), deps, LARK_APP_ID);

          const text = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
          expect(text).toContain(t('cmd.login.lark_title', undefined, 'zh'));
          expect(text).toContain(t('cmd.login.lark_step2', undefined, 'zh'));
        } finally {
          if (prevGetBot) vi.mocked(getBot).mockImplementation(prevGetBot as any);
        }
      });
    });

    it('should show token status with "status" subcommand', async () => {
      const ds = makeDaemonSession({ chatType: 'p2p' });
      const deps = makeDeps(ds);

      await handleCommand('/login', ROOT_ID, makeLarkMessage('/login status'), deps, LARK_APP_ID);

      expect(getTokenStatus).toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('User token: active');
    });
  });

  // ─── /adopt ─────────────────────────────────────────────────────────────

  describe('/adopt', () => {
    function mockQoderLiveBot(overrides: { readIsolation?: boolean; assistantMode?: boolean; wrapperCli?: string } = {}): void {
      const previous = vi.mocked(getBot).getMockImplementation();
      vi.mocked(getBot).mockImplementation(((id?: string) => {
        const bot = defaultGetBot(id);
        return {
          ...bot,
          config: { ...bot.config, cliId: 'qodercli', readIsolation: true, ...overrides },
        };
      }) as any);
      onTestFinished(() => {
        if (previous) vi.mocked(getBot).mockImplementation(previous);
      });
    }

    async function writeQoderTargetFixture(configDir: string, cwd: string, id: string): Promise<void> {
      const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      const projectDir = join(configDir, 'projects', qoderProjectSlug(cwd));
      realFs.mkdirSync(cwd, { recursive: true });
      realFs.mkdirSync(projectDir, { recursive: true });
      realFs.writeFileSync(
        join(projectDir, `${id}.jsonl`),
        `${JSON.stringify({ type: 'workspace-directories', directories: [cwd] })}\n`
        + `${JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: id } })}\n`,
      );
    }

    async function startDeferredQoderImport(input: {
      assistantMode: boolean;
      targetScope: 'owner' | 'shared';
    }): Promise<{
      ds: DaemonSession;
      deps: CommandHandlerDeps;
      targetCwd: string;
      targetId: string;
      options: () => NonNullable<Parameters<typeof forkWorker>[3]>;
      validateAtLaunch: () => boolean;
      setAssistantMode: (value: boolean) => void;
    }> {
      const root = mkdtempSync(join(tmpdir(), `botmux-qoder-deferred-${input.targetScope}-`));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
      const previousGetBot = vi.mocked(getBot).getMockImplementation();
      const ownerOpenId = 'ou_0123456789abcdef0123456789abcdef';
      const botHome = join(root, 'bots', LARK_APP_ID);
      const targetCwd = input.targetScope === 'owner'
        ? assistantWorkDir(assistantUserHome(botHome, ownerOpenId))
        : join(root, 'project-shared');
      const targetId = `deferred-${input.targetScope}-target`;
      await writeQoderTargetFixture(
        input.targetScope === 'owner'
          ? join(botHome, 'users', ownerOpenId, 'qoder')
          : join(botHome, 'qoder'),
        targetCwd,
        targetId,
      );
      let liveAssistantMode = input.assistantMode;
      vi.mocked(getBot).mockImplementation(((id?: string) => {
        const bot = defaultGetBot(id);
        return {
          ...bot,
          config: {
            ...bot.config,
            cliId: 'qodercli', readIsolation: true, assistantMode: liveAssistantMode,
          },
        };
      }) as any);
      process.env.SESSION_DATA_DIR = join(root, 'data');
      delete process.env.BOTMUX_SANDBOX;
      onTestFinished(() => {
        if (previousGetBot) vi.mocked(getBot).mockImplementation(previousGetBot);
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
        else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
        rmSync(root, { recursive: true, force: true });
      });

      const ds = makeDaemonSession({
        workingDir: targetCwd,
        hasHistory: false,
        initConfig: {
          cliId: 'qodercli', readIsolation: true, sandbox: true, backendType: 'pty', assistantOwnerOpenId: ownerOpenId,
        } as DaemonSession['initConfig'],
        session: makeSession({
          cliId: 'qodercli', workingDir: targetCwd, cliSessionId: 'qoder-current', projectRouteRevision: 7,
          assistantOwnerOpenId: ownerOpenId, sandbox: true, agentFrozen: true,
        }),
      });
      const deps = makeDeps(ds);
      let captured: NonNullable<Parameters<typeof forkWorker>[3]> | undefined;
      vi.mocked(forkWorker).mockImplementation((_forkDs, _prompt, _resume, opts) => {
        captured = opts ?? {};
        captured.onAdmission?.('deferred');
        return true;
      });
      vi.mocked(sessionStore.updateSession).mockClear();
      await startResumeImportSession({
        cliSessionId: targetId, cwd: targetCwd, title: 'Deferred import', lastActivityAt: 1,
      }, ds, deps, LARK_APP_ID);
      return {
        ds, deps, targetCwd, targetId,
        options: () => {
          if (!captured) throw new Error('fork options were not captured');
          return captured;
        },
        setAssistantMode: value => { liveAssistantMode = value; },
        validateAtLaunch: () => {
          const botConfig = getBot(LARK_APP_ID).config;
          return !isIsolatedResumeImportTargetUnavailable({
            larkAppId: LARK_APP_ID,
            session: ds.session,
            initConfig: ds.initConfig,
            cliId: botConfig.cliId,
            botReadIsolation: botConfig.readIsolation,
            botAssistantMode: botConfig.assistantMode,
            botWrapperCli: botConfig.wrapperCli,
            target: { cliSessionId: targetId, cwd: ds.session.workingDir },
          });
        },
      };
    }

    function makeLiveRiffSession(): DaemonSession {
      return makeDaemonSession({
        workingDir: '/remote/riff',
        worker: { killed: false } as any,
        initConfig: { backendType: 'riff' } as any,
        session: makeSession({
          cliId: 'riff',
          backendType: 'riff',
          riffParentTaskId: 'task-live',
          workingDir: '/remote/riff',
        }),
      });
    }

    it('refuses adopt over a live Riff generation before mutating ownership', async () => {
      const ds = makeLiveRiffSession();
      const deps = makeDeps(ds);
      const target = {
        source: 'tmux' as const,
        tmuxTarget: '0:1.0',
        cliPid: 4242,
        sessionId: 'host-cli',
        cliId: 'claude-code' as const,
        cwd: '/local/adopt',
        paneCols: 80,
        paneRows: 24,
      };

      await startAdoptSession(target, ds, deps, LARK_APP_ID);

      expect(validateAdoptTarget).not.toHaveBeenCalled();
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(forkAdoptWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe('/remote/riff');
      expect(ds.session.workingDir).toBe('/remote/riff');
      expect(ds.adoptedFrom).toBeUndefined();
      expect(ds.session.riffParentTaskId).toBe('task-live');
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('/close'),
        undefined,
        LARK_APP_ID,
      );
    });

    it('refuses resume import over a live Riff generation before mutating lineage', async () => {
      const ds = makeLiveRiffSession();
      const deps = makeDeps(ds);

      await startResumeImportSession({
        cliSessionId: 'native-resume-id', cwd: '/local/resume', title: 'Imported task', lastActivityAt: 1,
      }, ds, deps, LARK_APP_ID);

      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe('/remote/riff');
      expect(ds.session.workingDir).toBe('/remote/riff');
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(ds.session.riffParentTaskId).toBe('task-live');
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('/close'),
        undefined,
        LARK_APP_ID,
      );
    });

    it('refuses a Codex App thread takeover over a live Riff generation', async () => {
      const ds = makeLiveRiffSession();
      const deps = makeDeps(ds);

      await startCodexAppThreadSession({
        threadId: 'codex-thread-id',
        name: 'Imported Codex thread',
        preview: 'preview',
        cwd: '/local/codex-app',
      }, ds, deps, LARK_APP_ID);

      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe('/remote/riff');
      expect(ds.session.workingDir).toBe('/remote/riff');
      expect(ds.session.cliId).toBe('riff');
      expect(ds.session.cliSessionId).toBeUndefined();
      expect(ds.session.riffParentTaskId).toBe('task-live');
      expect(deps.sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('/close'),
        undefined,
        LARK_APP_ID,
      );
    });

    it('refuses adopt while the session is still on the pendingRepo gate and posts a close-session card', async () => {
      const ds = makeDaemonSession({
        pendingRepo: true,
        pendingPrompt: 'buffered while picking repo',
        pendingFollowUps: ['second buffered line'],
        repoCardMessageId: 'om_repo_card',
      });
      const deps = makeDeps(ds);
      const target = {
        source: 'tmux' as const,
        tmuxTarget: '0:1.0',
        cliPid: 4242,
        sessionId: 'host-cli',
        cliId: 'claude-code' as const,
        cwd: '/repo',
        paneCols: 80,
        paneRows: 24,
      };

      await startAdoptSession(target, ds, deps, LARK_APP_ID);

      // Refused: no takeover, no state mutation — the pending gate is untouched
      // so the session can still finish via /repo (or the card's close button).
      expect(forkAdoptWorker).not.toHaveBeenCalled();
      expect(ds.adoptedFrom).toBeUndefined();
      expect(ds.pendingRepo).toBe(true);
      expect(ds.pendingPrompt).toBe('buffered while picking repo');
      expect(ds.pendingFollowUps).toEqual(['second buffered line']);

      // Posted an interactive card carrying a close-session button bound to this session.
      const replyArgs = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1)!;
      expect(replyArgs[2]).toBe('interactive');
      const card = JSON.parse(replyArgs[1] as string);
      const buttons = card.elements.flatMap((el: any) => el.actions ?? []);
      const closeBtn = buttons.find((b: any) => b.value?.action === 'close');
      expect(closeBtn).toBeDefined();
      expect(closeBtn.value.session_id).toBe(ds.session.sessionId);
    });

    it('revalidates a selected custom Codex process with the same executable identity', async () => {
      vi.mocked(getBot).mockImplementation((() => ({
        botName: 'Vendor Codex',
        config: {
          larkAppId: LARK_APP_ID,
          larkAppSecret: 'secret-1',
          cliId: 'codex' as const,
          cliRuntime: {
            id: 'vendor-codex',
            displayName: 'Vendor Codex',
            executable: '/opt/vendorCodex',
            update: { provider: 'none' as const },
          },
          cliPathOverride: '/opt/vendorCodex',
          workingDir: '~/projects',
          workingDirs: ['~/projects'],
        },
      })) as any);
      const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
      const deps = makeDeps(ds);
      const target = {
        source: 'tmux' as const,
        tmuxTarget: 'fork:0.0',
        cliPid: 4242,
        cliId: 'codex' as const,
        cwd: '/repo',
        paneCols: 80,
        paneRows: 24,
      };

      try {
        await startAdoptSession(target, ds, deps, LARK_APP_ID);

        expect(validateAdoptTarget).toHaveBeenCalledWith(target, '/opt/vendorCodex');
        expect(forkAdoptWorker).toHaveBeenCalledWith(ds);
        const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as string;
        expect(reply).toContain('Vendor Codex');
      } finally {
        vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      }
    });

    it('consumes an unstarted Antigravity opening for process adopt and restores it on rejection', async () => {
      const bot = defaultGetBot();
      vi.mocked(getBot).mockReturnValue({
        ...bot,
        config: { ...bot.config, cliId: 'antigravity', existingAppServer: undefined },
      } as any);
      vi.mocked(validateAdoptTarget).mockReturnValue(true);
      const opening = {
        serverFile: '~/.gemini/antigravity-cli/daemon/cli-server.json',
        home: '/home/test', cwd: '/repo', title: 'Unstarted opening', projectRouteRevision: 1,
      };
      const target = {
        source: 'tmux' as const,
        tmuxTarget: 'fork:0.0',
        cliPid: 4242,
        sessionId: 'native-process-target',
        cliId: 'antigravity' as const,
        cwd: '/repo',
        paneCols: 80,
        paneRows: 24,
      };
      const makeOpeningDs = () => makeDaemonSession({
        workingDir: '/repo', hasHistory: false,
        session: makeSession({
          cliId: 'antigravity', workingDir: '/repo', antigravitySharedOpening: structuredClone(opening),
        }),
      });

      try {
        const ds = makeOpeningDs();
        const deps = makeDeps(ds);
        vi.mocked(sessionStore.updateSession).mockClear();
        await startAdoptSession(target, ds, deps, LARK_APP_ID);

        expect(forkAdoptWorker).toHaveBeenCalledWith(ds);
        expect(ds.session.cliSessionId).toBe('native-process-target');
        expect(ds.session.antigravitySharedOpening).toBeUndefined();
        expect(vi.mocked(sessionStore.updateSession).mock.calls[0]?.[1]).toEqual({
          antigravitySharedBindingTransition: expect.objectContaining({ expectedCliSessionId: undefined }),
        });

        const rejected = makeOpeningDs();
        const rejectedDeps = makeDeps(rejected);
        vi.mocked(forkAdoptWorker).mockReturnValueOnce('rejected');
        vi.mocked(sessionStore.updateSession).mockClear();
        await startAdoptSession(target, rejected, rejectedDeps, LARK_APP_ID);

        expect(rejected.session.cliSessionId).toBeUndefined();
        expect(rejected.session.antigravitySharedOpening).toEqual(opening);
        expect(rejected.session.adoptedFrom).toBeUndefined();
        expect(rejected.adoptedFrom).toBeUndefined();
        expect(vi.mocked(sessionStore.updateSession).mock.calls.at(-1)?.[1]).toEqual({
          antigravitySharedBindingTransition: expect.objectContaining({ expectedCliSessionId: 'native-process-target' }),
        });

        const failed = makeOpeningDs();
        const failedDeps = makeDeps(failed);
        vi.mocked(forkAdoptWorker).mockImplementationOnce(() => { throw new Error('adopt spawn failed'); });
        vi.mocked(sessionStore.updateSession)
          .mockImplementationOnce(() => {})
          .mockImplementationOnce(() => { throw new Error('rollback write failed'); });
        await expect(startAdoptSession(target, failed, failedDeps, LARK_APP_ID)).rejects.toThrow(
          /adopt spawn failed[\s\S]*rollback write failed/,
        );
        expect(failed.session.cliSessionId).toBe('native-process-target');
        expect(failed.session.antigravitySharedOpening).toBeUndefined();
      } finally {
        vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      }
    });

    it('refuses a host-only AtomCode import before mutating a sandboxed session or announcing success', async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-adopt-isolated-missing-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      process.env.SESSION_DATA_DIR = join(root, 'data');
      const ds = makeDaemonSession({
        initConfig: { cliId: 'atomcode', sandbox: true, backendType: 'pty' } as DaemonSession['initConfig'],
        session: makeSession({ cliId: 'atomcode', sandbox: true, workingDir: '/repo', cliSessionId: 'acp-current' }),
      });
      const deps = makeDeps(ds);
      vi.mocked(forkWorker).mockClear();
      vi.mocked(sessionStore.updateSession).mockClear();
      try {
        await startResumeImportSession({
          cliSessionId: 'acp-host-only', cwd: root, title: 'Host only', lastActivityAt: 1,
        }, ds, deps, LARK_APP_ID);

        expect(forkWorker).not.toHaveBeenCalled();
        expect(sessionStore.updateSession).not.toHaveBeenCalled();
        expect(ds.session.cliSessionId).toBe('acp-current');
        expect(ds.session.workingDir).toBe('/repo');
        expect(ds.session.projectImportSource).toBeUndefined();
        const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] as string;
        expect(reply).toContain('atomcode');
        expect(reply).toContain('已取消导入');
        expect(reply).not.toContain('已恢复 AtomCode 历史会话');
      } finally {
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('applies live bot readIsolation when a restored legacy AtomCode row has no launch facts', async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-adopt-legacy-read-isolation-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const previousGetBot = vi.mocked(getBot).getMockImplementation();
      process.env.SESSION_DATA_DIR = join(root, 'data');
      vi.mocked(getBot).mockImplementation(((id?: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, cliId: 'atomcode', readIsolation: true } };
      }) as any);
      const ds = makeDaemonSession({
        initConfig: undefined,
        session: makeSession({ cliId: 'atomcode', sandbox: undefined, workingDir: '/repo', cliSessionId: 'acp-current' }),
      });
      const deps = makeDeps(ds);
      vi.mocked(forkWorker).mockClear();
      try {
        await startResumeImportSession({
          cliSessionId: 'acp-host-only', cwd: root, title: 'Host only', lastActivityAt: 1,
        }, ds, deps, LARK_APP_ID);
        expect(forkWorker).not.toHaveBeenCalled();
        expect(ds.session.cliSessionId).toBe('acp-current');
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toContain('已取消导入');
      } finally {
        if (previousGetBot) vi.mocked(getBot).mockImplementation(previousGetBot);
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('refuses an AtomCode import before mutation when the isolated home cannot be constructed', async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-adopt-invalid-app-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const unsafeAppId = '../escape';
      process.env.SESSION_DATA_DIR = join(root, 'data');
      const ds = makeDaemonSession({
        larkAppId: unsafeAppId,
        workingDir: '/repo',
        initConfig: { cliId: 'atomcode', sandbox: true, backendType: 'pty' } as DaemonSession['initConfig'],
        session: makeSession({
          cliId: 'atomcode',
          sandbox: true,
          workingDir: '/repo',
          cliSessionId: 'acp-current',
          projectRouteRevision: 7,
        }),
      });
      const deps = makeDeps(ds);
      vi.mocked(forkWorker).mockClear();
      vi.mocked(sessionStore.updateSession).mockClear();
      try {
        let importError: unknown;
        try {
          await startResumeImportSession({
            cliSessionId: 'acp-missing', cwd: root, title: 'Missing isolated session', lastActivityAt: 1,
          }, ds, deps, unsafeAppId);
        } catch (error) {
          importError = error;
        }

        expect(forkWorker).not.toHaveBeenCalled();
        expect(sessionStore.updateSession).not.toHaveBeenCalled();
        expect(ds.workingDir).toBe('/repo');
        expect(ds.session.workingDir).toBe('/repo');
        expect(ds.session.cliSessionId).toBe('acp-current');
        expect(ds.session.projectRouteRevision).toBe(7);
        expect(ds.session.projectImportSource).toBeUndefined();
        expect(ds.session.pendingSharedResumeImport).toBeUndefined();
        expect(importError).toBeInstanceOf(Error);
      } finally {
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('allows an AtomCode import only after the isolated index and events pass preflight', async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-adopt-isolated-ok-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      process.env.SESSION_DATA_DIR = join(root, 'data');
      const nativeId = 'isolated-ok';
      const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
      const bucket = join(root, 'bots', LARK_APP_ID, 'atomcode', 'sessions', 'bucket-test');
      realFs.mkdirSync(bucket, { recursive: true });
      realFs.writeFileSync(join(bucket, `${nativeId}.index`), JSON.stringify({ v: 1, id: nativeId, working_dir: root }));
      realFs.writeFileSync(join(bucket, `${nativeId}.events`), `${JSON.stringify({ header: { version: 15, id: nativeId, created_at: 1700000000 } })}\n`);
      const ds = makeDaemonSession({
        initConfig: { cliId: 'atomcode', sandbox: true, backendType: 'pty' } as DaemonSession['initConfig'],
        session: makeSession({ cliId: 'atomcode', sandbox: true, workingDir: '/repo', cliSessionId: 'acp-current' }),
      });
      const deps = makeDeps(ds);
      vi.mocked(forkWorker).mockClear();
      try {
        await startResumeImportSession({
          cliSessionId: `acp-${nativeId}`, cwd: root, title: 'Isolated session', lastActivityAt: 1,
        }, ds, deps, LARK_APP_ID);

        expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
        expect(ds.session.cliSessionId).toBe(`acp-${nativeId}`);
        expect(ds.session.projectImportSource).toBe('resume_import');
      } finally {
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        rmSync(root, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform === 'win32')(
      'refuses an AtomCode import when the isolated BOT_HOME/atomcode root is a symlink, with zero writes and zero fork',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-adopt-symlink-root-'));
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        const targetCwd = join(root, 'project-symlink-root');
        const nativeId = 'atomcode-symlink-root-target';
        const wireId = `acp-${nativeId}`;
        const realAtomcodeRoot = join(root, 'real-atomcode-root');
        const botHome = join(root, 'bots', LARK_APP_ID);
        const linkedAtomcodeRoot = join(botHome, 'atomcode');

        realFs.mkdirSync(targetCwd, { recursive: true });
        const realBucket = join(realAtomcodeRoot, 'sessions', 'bucket-symlink-root');
        realFs.mkdirSync(realBucket, { recursive: true });
        realFs.writeFileSync(
          join(realBucket, `${nativeId}.index`),
          JSON.stringify({ v: 1, id: nativeId, working_dir: targetCwd }),
        );
        realFs.writeFileSync(
          join(realBucket, `${nativeId}.events`),
          `${JSON.stringify({ header: { version: 15, id: nativeId, created_at: 1700000000 } })}\n`,
        );
        // <BOT_HOME>/atomcode itself is a symlink to a real AtomCode data dir
        // holding valid .index + .events. The bare target probe follows the link;
        // the worker's secureAtomcodeHome rejects this root.
        realFs.mkdirSync(botHome, { recursive: true });
        realFs.symlinkSync(realAtomcodeRoot, linkedAtomcodeRoot);
        process.env.SESSION_DATA_DIR = join(root, 'data');
        delete process.env.BOTMUX_SANDBOX;

        const ds = makeDaemonSession({
          workingDir: '/repo',
          initConfig: { cliId: 'atomcode', sandbox: true, backendType: 'pty' } as DaemonSession['initConfig'],
          session: makeSession({
            cliId: 'atomcode',
            sandbox: true,
            workingDir: '/repo',
            cliSessionId: 'acp-current',
            projectRouteRevision: 7,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          // Positive control: bare atomcodeResumeTargetExists follows the symlinked root.
          expect(atomcodeResumeTargetExists({
            cliSessionId: wireId,
            workingDir: targetCwd,
            dataDir: linkedAtomcodeRoot,
          })).toBe(true);

          await startResumeImportSession({
            cliSessionId: wireId, cwd: targetCwd, title: 'Symlink root AtomCode', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).not.toHaveBeenCalled();
          expect(sessionStore.updateSession).not.toHaveBeenCalled();
          expect(ds.workingDir).toBe('/repo');
          expect(ds.session.workingDir).toBe('/repo');
          expect(ds.session.cliSessionId).toBe('acp-current');
          expect(ds.session.projectRouteRevision).toBe(7);
          expect(ds.session.projectImportSource).toBeUndefined();
          expect(ds.session.pendingSharedResumeImport).toBeUndefined();
          const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] as string;
          expect(reply).toContain('atomcode');
          expect(reply).toContain('已取消导入');
          expect(reply).not.toContain('已恢复 AtomCode 历史会话');
        } finally {
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform === 'win32')(
      'refuses an AtomCode assistantMode import when BOT_HOME/users/<owner> or BOT_HOME/users is a symlink, with zero writes and zero fork',
      async () => {
        const ownerOpenId = 'ou_0123456789abcdef0123456789abcdef';
        const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        const previousGetBot = vi.mocked(getBot).getMockImplementation();
        vi.mocked(getBot).mockImplementation(((id?: string) => {
          const bot = defaultGetBot(id);
          return {
            ...bot,
            config: { ...bot.config, cliId: 'atomcode', readIsolation: true, assistantMode: true },
          };
        }) as any);
        onTestFinished(() => {
          if (previousGetBot) vi.mocked(getBot).mockImplementation(previousGetBot);
        });

        for (const variant of ['owner-link', 'users-link'] as const) {
          const root = mkdtempSync(join(tmpdir(), `botmux-atomcode-adopt-assistant-${variant}-`));
          const previousDataDir = process.env.SESSION_DATA_DIR;
          const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
          const botHome = join(root, 'bots', LARK_APP_ID);
          const ownerHome = assistantUserHome(botHome, ownerOpenId);
          const targetCwd = assistantWorkDir(ownerHome);
          const nativeId = `atomcode-assistant-${variant}`;
          const wireId = `acp-${nativeId}`;

          try {
            if (variant === 'owner-link') {
              const realOwnerHome = join(root, 'real-owner-home');
              const realBucket = join(realOwnerHome, 'atomcode', 'sessions', 'bucket-owner');
              realFs.mkdirSync(realBucket, { recursive: true });
              realFs.writeFileSync(
                join(realBucket, `${nativeId}.index`),
                JSON.stringify({ v: 1, id: nativeId, working_dir: targetCwd }),
              );
              realFs.writeFileSync(
                join(realBucket, `${nativeId}.events`),
                `${JSON.stringify({ header: { version: 15, id: nativeId, created_at: 1700000000 } })}\n`,
              );
              realFs.mkdirSync(join(botHome, 'users'), { recursive: true });
              realFs.symlinkSync(realOwnerHome, ownerHome);
            } else {
              const realUsersDir = join(root, 'real-users-dir');
              const realBucket = join(realUsersDir, ownerOpenId, 'atomcode', 'sessions', 'bucket-users');
              realFs.mkdirSync(realBucket, { recursive: true });
              realFs.writeFileSync(
                join(realBucket, `${nativeId}.index`),
                JSON.stringify({ v: 1, id: nativeId, working_dir: targetCwd }),
              );
              realFs.writeFileSync(
                join(realBucket, `${nativeId}.events`),
                `${JSON.stringify({ header: { version: 15, id: nativeId, created_at: 1700000000 } })}\n`,
              );
              realFs.mkdirSync(botHome, { recursive: true });
              realFs.symlinkSync(realUsersDir, join(botHome, 'users'));
            }

            process.env.SESSION_DATA_DIR = join(root, 'data');
            delete process.env.BOTMUX_SANDBOX;

            // Positive control: bare atomcodeResumeTargetExists follows the symlinked chain.
            expect(atomcodeResumeTargetExists({
              cliSessionId: wireId,
              workingDir: targetCwd,
              dataDir: join(ownerHome, 'atomcode'),
            })).toBe(true);

            const ds = makeDaemonSession({
              workingDir: targetCwd,
              initConfig: {
                cliId: 'atomcode',
                backendType: 'pty',
                assistantOwnerOpenId: ownerOpenId,
              } as DaemonSession['initConfig'],
              session: makeSession({
                cliId: 'atomcode',
                workingDir: targetCwd,
                cliSessionId: 'acp-assistant-current',
                projectRouteRevision: 5,
                assistantOwnerOpenId: ownerOpenId,
              }),
            });
            const deps = makeDeps(ds);
            vi.mocked(forkWorker).mockClear();
            vi.mocked(sessionStore.updateSession).mockClear();

            await startResumeImportSession({
              cliSessionId: wireId, cwd: targetCwd, title: `Assistant ${variant}`, lastActivityAt: 1,
            }, ds, deps, LARK_APP_ID);

            expect(forkWorker).not.toHaveBeenCalled();
            expect(sessionStore.updateSession).not.toHaveBeenCalled();
            expect(ds.workingDir).toBe(targetCwd);
            expect(ds.session.workingDir).toBe(targetCwd);
            expect(ds.session.cliSessionId).toBe('acp-assistant-current');
            expect(ds.session.projectRouteRevision).toBe(5);
            expect(ds.session.projectImportSource).toBeUndefined();
            expect(ds.session.pendingSharedResumeImport).toBeUndefined();
            const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] as string;
            expect(reply).toContain('已取消导入');
          } finally {
            if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
            else process.env.SESSION_DATA_DIR = previousDataDir;
            if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
            else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
            rmSync(root, { recursive: true, force: true });
          }
        }
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'refuses a host-only Qoder CLI import before mutating durable session state or calling forkWorker',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-isolated-missing-'));
        mockQoderLiveBot();
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousHome = process.env.HOME;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        const hostHome = join(root, 'host-home');
        const targetCwd = join(root, 'project-a');
        const hostOnlyId = '11111111-2222-4333-8444-555555555555';
        realFs.mkdirSync(targetCwd, { recursive: true });
        const hostProjDir = join(hostHome, '.qoder', 'projects', qoderProjectSlug(targetCwd));
        realFs.mkdirSync(hostProjDir, { recursive: true });
        realFs.writeFileSync(
          join(hostProjDir, `${hostOnlyId}.jsonl`),
          `${JSON.stringify({ type: 'workspace-directories', directories: [targetCwd] })}\n`
          + `${JSON.stringify({ type: 'user', cwd: targetCwd, message: { role: 'user', content: 'host only' } })}\n`,
        );
        process.env.SESSION_DATA_DIR = join(root, 'data');
        process.env.HOME = hostHome;
        delete process.env.BOTMUX_SANDBOX;

        const ds = makeDaemonSession({
          workingDir: '/repo',
          initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as DaemonSession['initConfig'],
          session: makeSession({
            cliId: 'qodercli',
            workingDir: '/repo',
            cliSessionId: 'qoder-current',
            projectRouteRevision: 7,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          await startResumeImportSession({
            cliSessionId: hostOnlyId, cwd: targetCwd, title: 'Host only Qoder', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).not.toHaveBeenCalled();
          expect(sessionStore.updateSession).not.toHaveBeenCalled();
          expect(ds.workingDir).toBe('/repo');
          expect(ds.session.workingDir).toBe('/repo');
          expect(ds.session.cliSessionId).toBe('qoder-current');
          expect(ds.session.projectRouteRevision).toBe(7);
          expect(ds.session.projectImportSource).toBeUndefined();
          const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] as string;
          expect(reply).toContain('qodercli');
          expect(reply).not.toContain('AtomCode');
          expect(reply).toContain('已取消导入');
        } finally {
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousHome === undefined) delete process.env.HOME;
          else process.env.HOME = previousHome;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'refuses a Qoder import when the isolated BOT_HOME/qoder root is a symlink, with zero writes and zero fork',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-symlink-root-'));
        mockQoderLiveBot();
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        const targetCwd = join(root, 'project-symlink-root');
        const symlinkRootId = '77777777-8888-4999-aaaa-bbbbbbbbbbbb';
        const realQoderRoot = join(root, 'real-qoder-root');
        const botHome = join(root, 'bots', LARK_APP_ID);
        realFs.mkdirSync(targetCwd, { recursive: true });
        const realProjDir = join(realQoderRoot, 'projects', qoderProjectSlug(targetCwd));
        realFs.mkdirSync(realProjDir, { recursive: true });
        realFs.writeFileSync(
          join(realProjDir, `${symlinkRootId}.jsonl`),
          `${JSON.stringify({ type: 'workspace-directories', directories: [targetCwd] })}\n`
          + `${JSON.stringify({ type: 'user', cwd: targetCwd, message: { role: 'user', content: 'behind root symlink' } })}\n`,
        );
        // <BOT_HOME>/qoder itself is a symlink to a real Qoder root that holds
        // a valid matching transcript. The raw target probe follows the link;
        // the worker's secureQoderHome rejects this root.
        realFs.mkdirSync(botHome, { recursive: true });
        realFs.symlinkSync(realQoderRoot, join(botHome, 'qoder'));
        process.env.SESSION_DATA_DIR = join(root, 'data');
        delete process.env.BOTMUX_SANDBOX;

        const ds = makeDaemonSession({
          workingDir: '/repo',
          initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as DaemonSession['initConfig'],
          session: makeSession({
            cliId: 'qodercli',
            workingDir: '/repo',
            cliSessionId: 'qoder-current',
            projectRouteRevision: 7,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          await startResumeImportSession({
            cliSessionId: symlinkRootId, cwd: targetCwd, title: 'Symlink root Qoder', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).not.toHaveBeenCalled();
          expect(sessionStore.updateSession).not.toHaveBeenCalled();
          expect(ds.workingDir).toBe('/repo');
          expect(ds.session.workingDir).toBe('/repo');
          expect(ds.session.cliSessionId).toBe('qoder-current');
          expect(ds.session.projectRouteRevision).toBe(7);
          expect(ds.session.projectImportSource).toBeUndefined();
          const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] as string;
          expect(reply).toContain('qodercli');
          expect(reply).not.toContain('AtomCode');
          expect(reply).toContain('已取消导入');
        } finally {
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'allows a read-isolated Qoder CLI import when the target exists in BOT_HOME/qoder with matching cwd',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-isolated-ok-'));
        mockQoderLiveBot();
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        const targetCwd = join(root, 'project-ok');
        const isolatedId = '22222222-3333-4444-8555-666666666666';
        realFs.mkdirSync(targetCwd, { recursive: true });
        const isolatedProjDir = join(root, 'bots', LARK_APP_ID, 'qoder', 'projects', qoderProjectSlug(targetCwd));
        realFs.mkdirSync(isolatedProjDir, { recursive: true });
        realFs.writeFileSync(
          join(isolatedProjDir, `${isolatedId}.jsonl`),
          `${JSON.stringify({ type: 'workspace-directories', directories: [targetCwd] })}\n`
          + `${JSON.stringify({ type: 'user', cwd: targetCwd, message: { role: 'user', content: 'isolated ok' } })}\n`,
        );
        process.env.SESSION_DATA_DIR = join(root, 'data');
        delete process.env.BOTMUX_SANDBOX;

        const ds = makeDaemonSession({
          workingDir: '/repo',
          initConfig: { cliId: 'qodercli', readIsolation: true, backendType: 'pty' } as DaemonSession['initConfig'],
          session: makeSession({
            cliId: 'qodercli',
            workingDir: '/repo',
            cliSessionId: 'qoder-current',
            projectRouteRevision: 3,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          await startResumeImportSession({
            cliSessionId: isolatedId, cwd: targetCwd, title: 'Isolated Qoder', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
          expect(sessionStore.updateSession).toHaveBeenCalledTimes(1);
          expect(ds.workingDir).toBe(targetCwd);
          expect(ds.session.workingDir).toBe(targetCwd);
          expect(ds.session.cliSessionId).toBe(isolatedId);
          expect(ds.session.projectRouteRevision).toBe(4);
          expect(ds.session.projectImportSource).toBe('resume_import');
          const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] as string;
          expect(reply).toContain('qodercli');
          expect(reply).not.toContain('已取消导入');
        } finally {
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'validates Qoder CLI assistantMode imports against the owner-scoped isolated dir, not host or shared BOT_HOME/qoder',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-assistant-'));
        mockQoderLiveBot({ assistantMode: true });
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousHome = process.env.HOME;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
        const ownerOpenId = 'ou_0123456789abcdef0123456789abcdef';
        const hostHome = join(root, 'host-home');
        const botHome = join(root, 'bots', LARK_APP_ID);
        const ownerHome = assistantUserHome(botHome, ownerOpenId);
        const targetCwd = assistantWorkDir(ownerHome);
        const sharedOnlyId = '33333333-4444-4555-8666-777777777777';
        const ownerScopedId = '44444444-5555-4666-8777-888888888888';
        const slug = qoderProjectSlug(targetCwd);
        realFs.mkdirSync(targetCwd, { recursive: true });

        const writeFixture = (configDir: string, id: string) => {
          const projDir = join(configDir, 'projects', slug);
          realFs.mkdirSync(projDir, { recursive: true });
          realFs.writeFileSync(
            join(projDir, `${id}.jsonl`),
            `${JSON.stringify({ type: 'workspace-directories', directories: [targetCwd] })}\n`
            + `${JSON.stringify({ type: 'user', cwd: targetCwd, message: { role: 'user', content: id } })}\n`,
          );
        };
        // Present in BOTH host ~/.qoder AND shared <BOT_HOME>/qoder, but NOT in owner-scoped dir.
        writeFixture(join(hostHome, '.qoder'), sharedOnlyId);
        writeFixture(join(botHome, 'qoder'), sharedOnlyId);
        // Present ONLY in owner-scoped <BOT_HOME>/users/<owner>/qoder.
        writeFixture(join(ownerHome, 'qoder'), ownerScopedId);

        process.env.SESSION_DATA_DIR = join(root, 'data');
        process.env.HOME = hostHome;
        delete process.env.BOTMUX_SANDBOX;

        const ds = makeDaemonSession({
          workingDir: targetCwd,
          initConfig: {
            cliId: 'qodercli',
            backendType: 'pty',
            assistantOwnerOpenId: ownerOpenId,
          } as DaemonSession['initConfig'],
          session: makeSession({
            cliId: 'qodercli',
            workingDir: targetCwd,
            cliSessionId: 'qoder-assistant-current',
            projectRouteRevision: 5,
            assistantOwnerOpenId: ownerOpenId,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          // 1. Target in host + shared BOT_HOME/qoder must be rejected.
          await startResumeImportSession({
            cliSessionId: sharedOnlyId, cwd: targetCwd, title: 'Shared only', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).not.toHaveBeenCalled();
          expect(sessionStore.updateSession).not.toHaveBeenCalled();
          expect(ds.workingDir).toBe(targetCwd);
          expect(ds.session.cliSessionId).toBe('qoder-assistant-current');
          expect(ds.session.projectRouteRevision).toBe(5);
          expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toContain('已取消导入');

          // 2. Target in owner-scoped <BOT_HOME>/users/<owner>/qoder must succeed.
          await startResumeImportSession({
            cliSessionId: ownerScopedId, cwd: targetCwd, title: 'Owner scoped', lastActivityAt: 2,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
          expect(sessionStore.updateSession).toHaveBeenCalledTimes(1);
          expect(ds.workingDir).toBe(targetCwd);
          expect(ds.session.cliSessionId).toBe(ownerScopedId);
          expect(ds.session.projectRouteRevision).toBe(6);
        } finally {
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousHome === undefined) delete process.env.HOME;
          else process.env.HOME = previousHome;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'uses the shared Qoder root for a persisted owner session after live assistantMode is disabled',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-live-assistant-off-'));
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const ownerOpenId = 'ou_0123456789abcdef0123456789abcdef';
        const targetCwd = join(root, 'project-shared');
        const sharedId = 'shared-after-assistant-off';
        mockQoderLiveBot({ assistantMode: false });
        await writeQoderTargetFixture(join(root, 'bots', LARK_APP_ID, 'qoder'), targetCwd, sharedId);
        process.env.SESSION_DATA_DIR = join(root, 'data');
        delete process.env.BOTMUX_SANDBOX;
        const ds = makeDaemonSession({
          workingDir: '/repo',
          initConfig: {
            cliId: 'qodercli', readIsolation: true, sandbox: true, backendType: 'pty', assistantOwnerOpenId: ownerOpenId,
          } as DaemonSession['initConfig'],
          session: makeSession({
            cliId: 'qodercli', workingDir: '/repo', cliSessionId: 'qoder-current', projectRouteRevision: 7,
            assistantOwnerOpenId: ownerOpenId, sandbox: true,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          await startResumeImportSession({
            cliSessionId: sharedId, cwd: targetCwd, title: 'Shared after assistant off', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
          expect(sessionStore.updateSession).toHaveBeenCalledTimes(1);
          expect(ds.session.cliSessionId).toBe(sharedId);
          expect(ds.session.workingDir).toBe(targetCwd);
          expect(ds.session.projectRouteRevision).toBe(8);
          expect(ds.session.projectImportSource).toBe('resume_import');
        } finally {
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'rejects a host-only Qoder target when stale init readIsolation is false but the next fork uses live true',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-live-read-isolation-'));
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const targetCwd = join(root, 'project-host-only');
        const hostOnlyId = 'host-stale-read-isolation';
        mockQoderLiveBot({ readIsolation: true });
        await writeQoderTargetFixture(join(root, 'host-qoder'), targetCwd, hostOnlyId);
        process.env.SESSION_DATA_DIR = join(root, 'data');
        delete process.env.BOTMUX_SANDBOX;
        const ds = makeDaemonSession({
          workingDir: '/repo',
          initConfig: { cliId: 'qodercli', readIsolation: false, sandbox: false, backendType: 'pty' } as DaemonSession['initConfig'],
          session: makeSession({
            cliId: 'qodercli', workingDir: '/repo', cliSessionId: 'qoder-current', projectRouteRevision: 7,
            sandbox: false, agentFrozen: true,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          await startResumeImportSession({
            cliSessionId: hostOnlyId, cwd: targetCwd, title: 'Host only', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).not.toHaveBeenCalled();
          expect(sessionStore.updateSession).not.toHaveBeenCalled();
          expect(ds.workingDir).toBe('/repo');
          expect(ds.session.cliSessionId).toBe('qoder-current');
          expect(ds.session.projectRouteRevision).toBe(7);
          expect(ds.session.projectImportSource).toBeUndefined();
        } finally {
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'does not inherit a live wrapper for a frozen no-wrapper Qoder session during import preflight',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-frozen-wrapper-'));
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const targetCwd = join(root, 'project-host-only');
        const hostOnlyId = 'host-frozen-no-wrapper';
        mockQoderLiveBot({ wrapperCli: 'live-wrapper' });
        await writeQoderTargetFixture(join(root, 'host-qoder'), targetCwd, hostOnlyId);
        process.env.SESSION_DATA_DIR = join(root, 'data');
        delete process.env.BOTMUX_SANDBOX;
        const ds = makeDaemonSession({
          workingDir: '/repo',
          initConfig: { cliId: 'qodercli', readIsolation: true, sandbox: true, backendType: 'pty' } as DaemonSession['initConfig'],
          session: makeSession({
            cliId: 'qodercli', workingDir: '/repo', cliSessionId: 'qoder-current', projectRouteRevision: 7,
            sandbox: true, agentFrozen: true, wrapperCli: undefined,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          await startResumeImportSession({
            cliSessionId: hostOnlyId, cwd: targetCwd, title: 'Host only', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).not.toHaveBeenCalled();
          expect(sessionStore.updateSession).not.toHaveBeenCalled();
          expect(ds.workingDir).toBe('/repo');
          expect(ds.session.cliSessionId).toBe('qoder-current');
          expect(ds.session.projectRouteRevision).toBe(7);
          expect(ds.session.projectImportSource).toBeUndefined();
        } finally {
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'rolls back a deferred owner-only import when assistantMode turns off before the actual launch',
      async () => {
        const probe = await startDeferredQoderImport({ assistantMode: true, targetScope: 'owner' });
        const opts = probe.options();
        expect(probe.validateAtLaunch()).toBe(true);
        expect(vi.mocked(probe.deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(
          t('cmd.adopt.resume_pending', { cliName: 'qodercli' }, 'zh'),
        );

        probe.setAssistantMode(false);
        expect(probe.validateAtLaunch()).toBe(false);
        opts.onAdmission?.('rejected');
        await vi.waitFor(() => {
          expect(vi.mocked(probe.deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(
            t('cmd.adopt.resume_start_failed', { cliName: 'qodercli' }, 'zh'),
          );
        });

        expect(probe.ds.session.cliSessionId).toBe('qoder-current');
        expect(probe.ds.session.projectRouteRevision).toBe(7);
        expect(probe.ds.session.projectImportSource).toBeUndefined();
        expect(probe.ds.session.pendingSharedResumeImport).toBeUndefined();
        expect(probe.ds.session.title).toBe('Test Session');
        expect(probe.ds.hasHistory).toBe(false);
        expect(sessionStore.updateSession).toHaveBeenCalledTimes(2);
        expect(vi.mocked(probe.deps.sessionReply).mock.calls.some(call =>
          call[1] === t('cmd.adopt.resume_success', { cliName: 'qodercli', project: 'work', title: 'Deferred import' }, 'zh')
        )).toBe(false);
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'rolls back a deferred shared-root import when assistantMode turns on before the actual launch',
      async () => {
        const probe = await startDeferredQoderImport({ assistantMode: false, targetScope: 'shared' });
        const opts = probe.options();
        expect(probe.validateAtLaunch()).toBe(true);

        probe.setAssistantMode(true);
        expect(probe.validateAtLaunch()).toBe(false);
        opts.onAdmission?.('rejected');
        await vi.waitFor(() => {
          expect(vi.mocked(probe.deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(
            t('cmd.adopt.resume_start_failed', { cliName: 'qodercli' }, 'zh'),
          );
        });

        expect(probe.ds.session.cliSessionId).toBe('qoder-current');
        expect(probe.ds.session.projectRouteRevision).toBe(7);
        expect(probe.ds.session.projectImportSource).toBeUndefined();
        expect(probe.ds.session.pendingSharedResumeImport).toBeUndefined();
        expect(probe.ds.hasHistory).toBe(false);
        expect(sessionStore.updateSession).toHaveBeenCalledTimes(2);
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'announces a deferred import as resumed only after the actual launch is admitted',
      async () => {
        const probe = await startDeferredQoderImport({ assistantMode: false, targetScope: 'shared' });
        const opts = probe.options();
        expect(probe.validateAtLaunch()).toBe(true);
        expect(vi.mocked(probe.deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(
          t('cmd.adopt.resume_pending', { cliName: 'qodercli' }, 'zh'),
        );

        opts.onAdmission?.('accepted');
        await vi.waitFor(() => {
          expect(vi.mocked(probe.deps.sessionReply).mock.calls.at(-1)?.[1]).toContain('Deferred import');
        });
        expect(probe.ds.session.cliSessionId).toBe(probe.targetId);
        expect(probe.ds.session.pendingSharedResumeImport).toBe(probe.targetId);
        expect(probe.ds.session.projectRouteRevision).toBe(8);
        expect(probe.ds.hasHistory).toBe(true);
        expect(sessionStore.updateSession).toHaveBeenCalledTimes(1);
      },
    );

    it.skipIf(process.platform !== 'linux')(
      'keeps the durable imported state and reports failure when the rollback write itself fails',
      async () => {
        const probe = await startDeferredQoderImport({ assistantMode: false, targetScope: 'shared' });
        const opts = probe.options();
        probe.setAssistantMode(true);
        expect(probe.validateAtLaunch()).toBe(false);
        vi.mocked(sessionStore.updateSession).mockImplementationOnce(() => {
          throw new Error('rollback disk full');
        });

        opts.onAdmission?.('rejected');
        await vi.waitFor(() => {
          expect(vi.mocked(probe.deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(
            t('cmd.adopt.resume_rollback_failed', { cliName: 'qodercli' }, 'zh'),
          );
        });

        expect(probe.ds.session.cliSessionId).toBe(probe.targetId);
        expect(probe.ds.session.pendingSharedResumeImport).toBe(probe.targetId);
        expect(probe.ds.session.projectRouteRevision).toBe(8);
        expect(probe.ds.hasHistory).toBe(true);
        expect(sessionStore.updateSession).toHaveBeenCalledTimes(2);
      },
    );

    it('rolls back the import and reports failure when forkWorker throws synchronously', async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-resume-import-sync-throw-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
      mockQoderLiveBot({ readIsolation: false });
      process.env.SESSION_DATA_DIR = join(root, 'data');
      delete process.env.BOTMUX_SANDBOX;
      const ds = makeDaemonSession({
        hasHistory: false,
        initConfig: { cliId: 'qodercli', readIsolation: false, backendType: 'pty' } as DaemonSession['initConfig'],
        session: makeSession({
          cliId: 'qodercli', workingDir: '/repo', cliSessionId: 'qoder-current', projectRouteRevision: 7,
        }),
      });
      const deps = makeDeps(ds);
      vi.mocked(forkWorker).mockImplementation(() => { throw new Error('synchronous spawn failure'); });
      vi.mocked(sessionStore.updateSession).mockClear();
      try {
        await startResumeImportSession({
          cliSessionId: 'sync-throw-target', cwd: root, title: 'Sync throw', lastActivityAt: 1,
        }, ds, deps, LARK_APP_ID);

        expect(ds.session.cliSessionId).toBe('qoder-current');
        expect(ds.session.projectRouteRevision).toBe(7);
        expect(ds.session.pendingSharedResumeImport).toBeUndefined();
        expect(ds.session.projectImportSource).toBeUndefined();
        expect(ds.hasHistory).toBe(false);
        expect(sessionStore.updateSession).toHaveBeenCalledTimes(2);
        expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toBe(
          t('cmd.adopt.resume_start_failed', { cliName: 'qodercli' }, 'zh'),
        );
      } finally {
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
        else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
        rmSync(root, { recursive: true, force: true });
      }
    });

    it.skipIf(process.platform !== 'linux')(
      'applies live bot readIsolation when a restored legacy Qoder CLI row has no launch facts',
      async () => {
        const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-legacy-read-isolation-'));
        const previousDataDir = process.env.SESSION_DATA_DIR;
        const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
        const previousGetBot = vi.mocked(getBot).getMockImplementation();
        process.env.SESSION_DATA_DIR = join(root, 'data');
        delete process.env.BOTMUX_SANDBOX;
        vi.mocked(getBot).mockImplementation(((id?: string) => {
          const bot = defaultGetBot(id);
          return { ...bot, config: { ...bot.config, cliId: 'qodercli', readIsolation: true } };
        }) as any);
        const ds = makeDaemonSession({
          workingDir: '/repo',
          initConfig: undefined,
          session: makeSession({
            cliId: 'qodercli',
            sandbox: undefined,
            workingDir: '/repo',
            cliSessionId: 'qoder-current',
            projectRouteRevision: 2,
          }),
        });
        const deps = makeDeps(ds);
        vi.mocked(forkWorker).mockClear();
        vi.mocked(sessionStore.updateSession).mockClear();
        try {
          await startResumeImportSession({
            cliSessionId: '55555555-6666-4777-8888-999999999999', cwd: root, title: 'Host only', lastActivityAt: 1,
          }, ds, deps, LARK_APP_ID);

          expect(forkWorker).not.toHaveBeenCalled();
          expect(sessionStore.updateSession).not.toHaveBeenCalled();
          expect(ds.session.cliSessionId).toBe('qoder-current');
          expect(ds.session.projectRouteRevision).toBe(2);
          const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1] as string;
          expect(reply).toContain('qodercli');
          expect(reply).not.toContain('AtomCode');
          expect(reply).toContain('已取消导入');
        } finally {
          if (previousGetBot) vi.mocked(getBot).mockImplementation(previousGetBot);
          if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
          else process.env.SESSION_DATA_DIR = previousDataDir;
          if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
          else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
          rmSync(root, { recursive: true, force: true });
        }
      },
    );

    it('allows a non-isolated Qoder CLI import without blocking on BOT_HOME/qoder', async () => {
      const root = mkdtempSync(join(tmpdir(), 'botmux-qoder-adopt-non-isolated-'));
      const previousDataDir = process.env.SESSION_DATA_DIR;
      const previousBotmuxSandbox = process.env.BOTMUX_SANDBOX;
      const previousGetBot = vi.mocked(getBot).getMockImplementation();
      process.env.SESSION_DATA_DIR = join(root, 'data');
      delete process.env.BOTMUX_SANDBOX;
      vi.mocked(getBot).mockImplementation(((id?: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, cliId: 'qodercli', readIsolation: false } };
      }) as any);
      const ds = makeDaemonSession({
        workingDir: '/repo',
        initConfig: { cliId: 'qodercli', readIsolation: false, backendType: 'pty' } as DaemonSession['initConfig'],
        session: makeSession({
          cliId: 'qodercli',
          sandbox: undefined,
          workingDir: '/repo',
          cliSessionId: 'qoder-current',
          projectRouteRevision: 4,
        }),
      });
      const deps = makeDeps(ds);
      vi.mocked(forkWorker).mockClear();
      vi.mocked(sessionStore.updateSession).mockClear();
      try {
        await startResumeImportSession({
          cliSessionId: '66666666-7777-4888-8999-aaaaaaaaaaaa', cwd: root, title: 'Non-isolated Qoder', lastActivityAt: 1,
        }, ds, deps, LARK_APP_ID);

        expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
        expect(sessionStore.updateSession).toHaveBeenCalledTimes(1);
        expect(ds.workingDir).toBe(root);
        expect(ds.session.cliSessionId).toBe('66666666-7777-4888-8999-aaaaaaaaaaaa');
        expect(ds.session.projectRouteRevision).toBe(5);
        expect(ds.session.projectImportSource).toBe('resume_import');
      } finally {
        if (previousGetBot) vi.mocked(getBot).mockImplementation(previousGetBot);
        if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = previousDataDir;
        if (previousBotmuxSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
        else process.env.BOTMUX_SANDBOX = previousBotmuxSandbox;
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('uses the frozen configured runtime name in resume-import feedback', async () => {
      const ds = makeDaemonSession({
        session: makeSession({
          cliId: 'codex', agentFrozen: true,
          cliRuntime: {
            id: 'vendor-codex', displayName: 'Vendor Codex', executable: 'vendor-codex',
            source: 'configured', update: { provider: 'none' },
          },
        }),
      });
      const deps = makeDeps(ds);

      await startResumeImportSession({
        cliSessionId: 'native-resume-id', cwd: '/repo', title: 'Imported task', lastActivityAt: 1,
      }, ds, deps, LARK_APP_ID);

      expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as string;
      expect(reply).toContain('Vendor Codex');
    });

    it('resets a previous A binding when a continuous A→B import is admitted', async () => {
      const ds = makeDaemonSession({
        initConfig: { forkSession: true } as DaemonSession['initConfig'],
        session: makeSession({
          cliSessionId: 'native-a',
          pendingSharedResumeImport: 'native-a',
          pendingSharedResumeImportGeneration: 4,
          pendingForkSession: true,
        }),
      });
      const deps = makeDeps(ds);

      await startResumeImportSession({
        cliSessionId: 'native-b', cwd: '/repo', title: 'Imported B', lastActivityAt: 1,
      }, ds, deps, LARK_APP_ID);

      expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
      expect(ds.session.cliSessionId).toBe('native-b');
      expect(ds.session.pendingSharedResumeImport).toBe('native-b');
      expect(ds.session.pendingSharedResumeImportGeneration).toBeUndefined();
      expect(ds.session.pendingForkSession).toBeUndefined();
      expect(ds.initConfig?.forkSession).toBe(false);
    });

    it('does not announce a successful association or retain an import notification after adopt admission is rejected', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      const association = vi.fn();
      setProjectAssociationConsumer(association);
      vi.mocked(forkAdoptWorker).mockImplementationOnce(current => {
        // Model an import eligible for notification before the final worker
        // admission rejects it; the caller must clear that pending marker.
        current.session.projectImportPending = true;
        return 'rejected';
      });
      const target = {
        source: 'tmux' as const, tmuxTarget: 'rejected-pane:0.0',
        cliPid: 4242, cliId: 'claude-code' as const, cwd: '/repo',
        paneCols: 80, paneRows: 24,
      };
      try {
        await startAdoptSession(target, ds, deps, LARK_APP_ID);
        expect(forkAdoptWorker).toHaveBeenCalledWith(ds);
        expect(association).not.toHaveBeenCalled();
        expect(ds.session.projectImportPending).toBe(false);
        expect(sessionStore.updateSession).toHaveBeenLastCalledWith(ds.session);
        expect(deps.sessionReply).toHaveBeenCalledTimes(1);
        const reply = vi.mocked(deps.sessionReply).mock.calls[0]![1];
        // The success response identifies the adopted pane. Refusal must not
        // present that success receipt to the user.
        expect(reply).not.toContain(target.tmuxTarget);
      } finally {
        setProjectAssociationConsumer(undefined);
      }
    });

    it('keeps the durable post-bind managed image when rollback persistence fails', async () => {
      const adoptedFrom = {
        source: 'tmux' as const, tmuxTarget: 'old-adopt:0.0', cliId: 'traex' as const,
        sessionId: 'native-a', cwd: '/repo',
      };
      const ds = makeDaemonSession({
        adoptedFrom,
        confirmedTraeHome: '/old/trae',
        initConfig: { cliId: 'traex', cliSessionId: 'native-a', adoptMode: true } as any,
        session: makeSession({ cliSessionId: 'native-a', cliId: 'traex', adoptedFrom }),
      });
      const deps = makeDeps(ds);
      const durableWrites: any[] = [];
      vi.mocked(sessionStore.updateSession).mockImplementation(session => {
        if (session.title === 'Test Session') throw new Error('rollback disk full');
        durableWrites.push(structuredClone(session));
      });
      onTestFinished(() => vi.mocked(sessionStore.updateSession).mockImplementation(() => undefined));
      vi.mocked(forkWorker).mockImplementationOnce((current, _prompt, _resume, opts) => {
        // Model the real durable generation handoff before a later launch refusal.
        current.adoptedFrom = undefined;
        current.session.adoptedFrom = undefined;
        current.confirmedTraeHome = undefined;
        current.session.pendingSharedResumeImportGeneration = 9;
        sessionStore.updateSession(current.session);
        opts?.onAdmission?.('rejected');
        return false;
      });

      await startResumeImportSession({
        cliSessionId: 'native-b', cwd: '/repo', title: 'Imported B', lastActivityAt: 1,
      }, ds, deps, LARK_APP_ID);

      const durable = durableWrites.at(-1);
      expect(durable.adoptedFrom).toBeUndefined();
      expect(durable.pendingSharedResumeImportGeneration).toBe(9);
      expect(ds.session.adoptedFrom).toBe(durable.adoptedFrom);
      expect(ds.adoptedFrom).toBeUndefined();
      expect(ds.confirmedTraeHome).toBeUndefined();
      expect(ds.session.pendingSharedResumeImportGeneration).toBe(durable.pendingSharedResumeImportGeneration);
      expect(ds.session.cliSessionId).toBe(durable.cliSessionId);
    });

    it('preserves an earlier undelivered import notification across rejected adopt', async () => {
      const ds = makeDaemonSession({
        session: makeSession({
          projectImportPending: true,
          projectImportSource: 'resume_import',
          pendingSharedResumeImport: 'native-previous',
          cliSessionId: 'native-previous',
        }),
      });
      const deps = makeDeps(ds);
      vi.mocked(forkAdoptWorker).mockReturnValueOnce('rejected');

      await startAdoptSession({
        source: 'tmux', tmuxTarget: 'rejected-pane:0.0', cliPid: 4242,
        sessionId: 'external-native', cliId: 'traex', cwd: '/repo', paneCols: 80, paneRows: 24,
      }, ds, deps, LARK_APP_ID);

      expect(ds.session.projectImportPending).toBe(true);
      expect(ds.session.projectImportSource).toBe('resume_import');
      expect(ds.session.pendingSharedResumeImport).toBe('native-previous');
      expect(vi.mocked(sessionStore.updateSession).mock.calls.at(-1)?.[0].projectImportPending).toBe(true);
    });

    it('should refuse re-adopt and prompt 断开 when ds.adoptedFrom is already set', async () => {
      const ds = makeDaemonSession({
        adoptedFrom: {
          tmuxTarget: 'mysession:0.0',
          originalCliPid: 12345,
          cliId: 'coco',
          cwd: '/home/testuser/fanxuehui.fe',
          paneCols: 200,
          paneRows: 50,
        },
        session: {
          ...makeSession(),
          title: 'Adopt: fanxuehui.fe',
          adoptedFrom: {
            tmuxTarget: 'mysession:0.0',
            originalCliPid: 12345,
            cliId: 'coco',
            cwd: '/home/testuser/fanxuehui.fe',
            paneCols: 200,
            paneRows: 50,
          },
        },
      });
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), deps, LARK_APP_ID);

      // Must NOT scan tmux when we already know the answer ("you're already adopted")
      expect(discoverAdoptableSessions).not.toHaveBeenCalled();

      const replyArgs = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0];
      const replyContent = replyArgs[1] as string;
      // Should mention current adoption AND tell user how to release it.
      // Critically: must NOT show the misleading "未发现可接入" message.
      expect(replyContent).not.toContain('未发现可接入');
      expect(replyContent).toContain('已接入');
      expect(replyContent).toContain('断开');
      // Surface the pane target so the user knows which session they're on
      expect(replyContent).toContain('mysession:0.0');
    });

    it('should also refuse direct-target form (/adopt <pane>) when already adopted', async () => {
      // Even if the user passes an explicit pane, the bridge worker would
      // clobber the current TmuxPipeBackend without user confirmation. Force
      // the user to 断开 first so they make the swap intentionally.
      const ds = makeDaemonSession({
        adoptedFrom: {
          tmuxTarget: 'mysession:0.0',
          originalCliPid: 12345,
          cliId: 'coco',
          cwd: '/home/testuser/fanxuehui.fe',
          paneCols: 200,
          paneRows: 50,
        },
      });
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt 0:2.0'), deps, LARK_APP_ID);

      expect(discoverAdoptableSessions).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已接入');
      expect(replyContent).toContain('断开');
    });

    it('should still show "未发现可接入" when no adoption and tmux scan returns empty', async () => {
      // Sanity: existing behavior preserved for the legitimate "nothing to adopt" case.
      vi.mocked(discoverAdoptableSessions).mockReturnValueOnce([]);
      const ds = makeDaemonSession(); // no adoptedFrom
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), deps, LARK_APP_ID);

      expect(discoverAdoptableSessions).toHaveBeenCalledWith('claude-code');
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('未发现可接入');
    });

    it('resumes an exact closed Botmux session id instead of treating it as a tmux pane', async () => {
      const scratch = makeDaemonSession({
        hasHistory: false,
        session: makeSession({ sessionId: 'scratch-session', cliId: undefined }),
      });
      const restored = makeDaemonSession({
        session: makeSession({
          sessionId: 'ad24e30d-25fa-4450-8e84-9e108cb74c92',
          status: 'active',
          cliId: 'claude-code',
          cliSessionId: 'ad24e30d-25fa-4450-8e84-9e108cb74c92',
        }),
      });
      const closed = {
        ...restored.session,
        status: 'closed' as const,
      };
      vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
      vi.mocked(resumeSession).mockResolvedValueOnce({ ok: true, ds: restored });
      const deps = makeDeps(scratch);

      await handleCommand(
        '/adopt',
        ROOT_ID,
        makeLarkMessage('/adopt ad24e30d-25fa-4450-8e84-9e108cb74c92'),
        deps,
        LARK_APP_ID,
      );

      expect(resumeSession).toHaveBeenCalledWith(closed.sessionId, deps.activeSessions);
      expect(discoverAdoptableSessions).not.toHaveBeenCalled();
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('会话已恢复');
      expect(reply).not.toContain('tmux pane');
    });

    it.each(['/adopt', '/resume'])('%s closes the exact restoration when readonly revalidation fails', async command => {
      const scratch = makeDaemonSession({
        hasHistory: false,
        session: makeSession({ sessionId: 'scratch-session', cliId: undefined }),
      });
      const restored = makeDaemonSession({
        session: makeSession({
          sessionId: 'ad24e30d-25fa-4450-8e84-9e108cb74c92',
          status: 'active', cliId: 'claude-code', cliSessionId: 'ad24e30d-25fa-4450-8e84-9e108cb74c92',
        }),
      });
      const closed = { ...restored.session, status: 'closed' as const, rootMessageId: ROOT_ID };
      vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
      vi.mocked(resumeSession).mockResolvedValueOnce({ ok: true, ds: restored });
      const deps = {
        ...makeDeps(command === '/adopt' ? scratch : undefined),
        revalidateReadOnly: vi.fn(() => 'bot_readonly_session_lane_mismatch'),
      };

      await handleCommand(command, ROOT_ID, makeLarkMessage(`${command} ${closed.sessionId}`), deps, LARK_APP_ID);

      expect(resumeSession).toHaveBeenCalledWith(closed.sessionId, deps.activeSessions);
      expect(closeWorkerPoolSession).toHaveBeenCalledWith(closed.sessionId);
      const replies = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[1]));
      expect(replies.every(reply => !reply.includes('会话已恢复'))).toBe(true);
    });

    it('/adopt <id> suppresses the ordinary resume receipt when the bot opted in', async () => {
      const previousGetBot = vi.mocked(getBot).getMockImplementation()!;
      vi.mocked(getBot).mockImplementation(((id?: string) => {
        const bot = defaultGetBot(id ?? LARK_APP_ID);
        return { ...bot, config: { ...bot.config, suppressResumeSuccessNotice: true } } as any;
      }) as any);
      onTestFinished(() => { vi.mocked(getBot).mockImplementation(previousGetBot); });
      const scratch = makeDaemonSession({
        hasHistory: false,
        session: makeSession({ sessionId: 'scratch-session', cliId: undefined }),
      });
      const closed = makeSession({
        sessionId: 'adopt-quiet-id',
        status: 'closed',
        cliId: 'claude-code',
        cliSessionId: 'adopt-quiet-native-id',
      });
      const restored = makeDaemonSession({ session: { ...closed, status: 'active' } });
      vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
      vi.mocked(resumeSession).mockResolvedValueOnce({ ok: true, ds: restored });
      const deps = makeDeps(scratch);

      await handleCommand(
        '/adopt',
        ROOT_ID,
        makeLarkMessage('/adopt adopt-quiet-id'),
        deps,
        LARK_APP_ID,
      );

      expect(resumeSession).toHaveBeenCalledWith(closed.sessionId, deps.activeSessions);
      expect(deps.sessionReply).not.toHaveBeenCalled();
    });

    it('resolves a closed Botmux session by its CLI-native id without duplicating ownership', async () => {
      const scratch = makeDaemonSession({
        hasHistory: false,
        session: makeSession({ sessionId: 'scratch-session', cliId: undefined }),
      });
      const closed = makeSession({
        sessionId: 'botmux-session-id',
        status: 'closed',
        cliId: 'codex',
        cliSessionId: 'native-thread-id',
      });
      const restored = makeDaemonSession({ session: { ...closed, status: 'active' } });
      vi.mocked(sessionStore.listSessions).mockReturnValueOnce([closed]);
      vi.mocked(resumeSession).mockResolvedValueOnce({ ok: true, ds: restored });
      const deps = makeDeps(scratch);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt native-thread-id'), deps, LARK_APP_ID);

      expect(resumeSession).toHaveBeenCalledWith('botmux-session-id', deps.activeSessions);
      expect(forkWorker).not.toHaveBeenCalled();
      expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).not.toContain('tmux pane');
    });

    it('does not move a managed session from another topic through /adopt', async () => {
      const scratch = makeDaemonSession({
        hasHistory: false,
        session: makeSession({ sessionId: 'scratch-session', cliId: undefined }),
      });
      const closed = makeSession({
        sessionId: 'other-topic-session',
        status: 'closed',
        rootMessageId: 'om_other_topic',
        cliSessionId: 'native-other-topic',
      });
      vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
      const deps = makeDeps(scratch);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt other-topic-session'), deps, LARK_APP_ID);

      expect(resumeSession).not.toHaveBeenCalled();
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('另一个话题');
      expect(reply).toContain('botmux resume other-topic-session');
      expect(reply).not.toContain('tmux pane');
    });

    it('does not resume a materialized scheduled run from the containing chat anchor', async () => {
      const scratch = makeDaemonSession({
        scope: 'chat',
        chatId: CHAT_ID,
        hasHistory: false,
        session: makeSession({
          sessionId: 'scratch-session',
          scope: 'chat',
          chatId: CHAT_ID,
          cliId: undefined,
        }),
      });
      const closed = makeSession({
        sessionId: 'materialized-schedule-run',
        status: 'closed',
        scope: 'chat',
        chatId: CHAT_ID,
        rootMessageId: 'om_materialized_root',
        deferredScheduleRun: {
          taskId: 'task-1',
          turnId: 'schedule:task-1:run-1',
          routingAnchor: 'schedule-run:task-1:run-1',
          createdAt: '2026-08-27T00:00:00.000Z',
        },
      });
      vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
      const deps = makeDeps(scratch);

      await handleCommand(
        '/adopt',
        ROOT_ID,
        makeLarkMessage('/adopt materialized-schedule-run'),
        deps,
        LARK_APP_ID,
      );

      expect(resumeSession).not.toHaveBeenCalled();
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('另一个话题');
    });

    it('says when an exact managed session will resume as a fresh CLI session', async () => {
      const scratch = makeDaemonSession({
        hasHistory: false,
        session: makeSession({ sessionId: 'scratch-session', cliId: undefined }),
      });
      const closed = makeSession({
        sessionId: 'cursor-without-native-id',
        status: 'closed',
        cliId: 'cursor',
        cliSessionId: undefined,
      });
      const restored = makeDaemonSession({ session: { ...closed, status: 'active' } });
      vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
      vi.mocked(resumeSession).mockResolvedValueOnce({ ok: true, ds: restored });
      const deps = makeDeps(scratch);

      await handleCommand(
        '/adopt',
        ROOT_ID,
        makeLarkMessage('/adopt cursor-without-native-id'),
        deps,
        LARK_APP_ID,
      );

      expect(resumeSession).toHaveBeenCalledWith(closed.sessionId, deps.activeSessions);
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('新起干净会话');
      expect(reply).toContain('旧上下文不会带回');
    });

    // Regression: the worker spawns the dsh-tui adapter for a bot with
    // `cliId='dsh' + dshRuntime='tui'`, but the persisted session row only
    // records cliId='dsh'. The receipt must resolve the LIVE runtime, or it
    // describes the headless dsh adapter and claims a restored history the TUI
    // can never deliver (it records no native id).
    it('says a configured dsh-tui bot will resume as a fresh CLI session', async () => {
      const scratch = makeDaemonSession({
        hasHistory: false,
        session: makeSession({ sessionId: 'scratch-session', cliId: undefined }),
      });
      const closed = makeSession({
        sessionId: 'dsh-tui-without-native-id',
        status: 'closed',
        cliId: 'dsh',
        cliSessionId: undefined,
      });
      const restored = makeDaemonSession({ session: { ...closed, status: 'active' } });
      vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
      vi.mocked(resumeSession).mockResolvedValueOnce({ ok: true, ds: restored });
      // The live per-bot toggle (worker-pool's dshRuntimeForSession).
      vi.mocked(dshRuntimeForSession).mockReturnValueOnce('tui');
      const deps = makeDeps(scratch);

      await handleCommand(
        '/adopt',
        ROOT_ID,
        makeLarkMessage('/adopt dsh-tui-without-native-id'),
        deps,
        LARK_APP_ID,
      );

      expect(resumeSession).toHaveBeenCalledWith(closed.sessionId, deps.activeSessions);
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('新起干净会话');
      expect(reply).not.toContain('会话已恢复');
    });

    it('keeps the restored wording for headless dsh (dshRuntime official / unset)', async () => {
      const scratch = makeDaemonSession({
        hasHistory: false,
        session: makeSession({ sessionId: 'scratch-session', cliId: undefined }),
      });
      const closed = makeSession({
        sessionId: 'dsh-headless-without-native-id',
        status: 'closed',
        cliId: 'dsh',
        cliSessionId: undefined,
      });
      const restored = makeDaemonSession({ session: { ...closed, status: 'active' } });
      vi.mocked(sessionStore.getOwnedSession).mockReturnValueOnce(closed);
      vi.mocked(resumeSession).mockResolvedValueOnce({ ok: true, ds: restored });
      // Default mock = undefined (official / unconfigured runtime).
      const deps = makeDeps(scratch);

      await handleCommand(
        '/adopt',
        ROOT_ID,
        makeLarkMessage('/adopt dsh-headless-without-native-id'),
        deps,
        LARK_APP_ID,
      );

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('会话已恢复');
      expect(reply).not.toContain('新起干净会话');
    });

    it('passes the bot current custom Codex executable into live adopt discovery', async () => {
      vi.mocked(getBot).mockImplementation((() => ({
        botName: 'Vendor Codex',
        config: {
          larkAppId: LARK_APP_ID,
          larkAppSecret: 'secret-1',
          cliId: 'codex' as const,
          cliRuntime: {
            id: 'vendor-codex',
            displayName: 'Vendor Codex',
            executable: '/opt/Vendor Codex/vendorCodex',
            update: { provider: 'none' as const },
          },
          cliPathOverride: '/opt/Vendor Codex/vendorCodex',
          workingDir: '~/projects',
          workingDirs: ['~/projects'],
        },
      })) as any);
      vi.mocked(discoverAdoptableSessions).mockReturnValueOnce([]);
      const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
      const deps = makeDeps(ds);

      try {
        await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), deps, LARK_APP_ID);

        expect(discoverAdoptableSessions).toHaveBeenCalledWith(
          'codex',
          '/opt/Vendor Codex/vendorCodex',
        );
      } finally {
        vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      }
    });

    it('does not relabel a frozen official adopt picker after a runtime hot switch', async () => {
      vi.mocked(getBot).mockImplementation((() => ({
        botName: 'Vendor Codex',
        config: {
          larkAppId: LARK_APP_ID,
          larkAppSecret: 'secret-1',
          cliId: 'codex' as const,
          cliRuntime: {
            id: 'vendor-codex', displayName: 'Vendor Codex', executable: 'vendor-codex',
            update: { provider: 'none' as const },
          },
          workingDir: '~/projects',
          workingDirs: ['~/projects'],
        },
      })) as any);
      vi.mocked(discoverAdoptableSessions).mockReturnValueOnce([{
        tmuxTarget: '0:1.0', panePid: 1000, cliPid: 1001, cliId: 'codex',
        cwd: '/repo', paneCols: 80, paneRows: 24,
      }]);
      const ds = makeDaemonSession({
        session: makeSession({
          cliId: 'codex', agentFrozen: true,
          cliRuntime: {
            id: 'codex', displayName: 'Codex', executable: 'codex',
            source: 'official', update: { provider: 'internal' },
          },
        }),
      });

      try {
        await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), makeDeps(ds), LARK_APP_ID);
        const pickerArgs = vi.mocked(buildAdoptSelectCard).mock.calls.at(-1)!;
        expect(pickerArgs[8]).toBeUndefined();
      } finally {
        vi.mocked(getBot).mockImplementation(defaultGetBot as any);
      }
    });

    it('should show the picker card when not adopted and discovery returns sessions', async () => {
      vi.mocked(discoverAdoptableSessions).mockReturnValueOnce([
        {
          tmuxTarget: '0:1.0',
          panePid: 1000,
          cliPid: 1001,
          cliId: 'claude-code',
          cwd: '/home/testuser/projectA',
          paneCols: 200,
          paneRows: 50,
        },
      ]);
      const ds = makeDaemonSession(); // no adoptedFrom
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), deps, LARK_APP_ID);

      const replyArgs = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(replyArgs[2]).toBe('interactive');
      expect(replyArgs[1] as string).toContain('adopt-select');
    });

    it('should not adopt a managed Herdr agent that already has an active owner', async () => {
      vi.mocked(discoverAdoptableSessions).mockReturnValue([
        {
          source: 'herdr',
          herdrSessionName: 'botmux',
          herdrTarget: 'w1:p1',
          herdrPaneId: 'w1:p1',
          herdrAgentName: 'botmux-owned',
          cliId: 'claude-code',
          cwd: '/home/testuser/projectA',
          paneCols: 200,
          paneRows: 50,
        },
      ]);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      const owner = makeDaemonSession({
        session: makeSession({
          sessionId: 'owned-session',
          status: 'active',
          persistentBackendTarget: {
            backendType: 'herdr',
            sessionName: 'botmux',
            agentName: 'botmux-owned',
          },
        }),
      });
      deps.activeSessions.set('owned-session', owner);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt botmux:w1:p1'), deps, LARK_APP_ID);

      expect(ds.adoptedFrom).toBeUndefined();
      expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatch(/未发现|未找到/);
    });

    it('should list Codex App threads instead of scanning tmux for codex-app bots', async () => {
      mockCodexAppBot();
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([
        {
          threadId: 'thread-abc',
          name: 'Existing App Thread',
          preview: 'hello',
          cwd: '/repo/app',
          updatedAtMs: 1780000000000,
        },
      ]);
      const ds = makeDaemonSession({
        larkAppId: CODEX_APP_ID,
        session: makeSession({ cliId: 'codex-app' as any }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), deps, CODEX_APP_ID);

      expect(discoverAdoptableSessions).not.toHaveBeenCalled();
      expect(listCodexAppThreads).toHaveBeenCalledWith(expect.objectContaining({
        codexBin: '/opt/codex',
        cwd: '/home/testuser/projects',
      }));
      const replyArgs = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(replyArgs[2]).toBe('interactive');
      expect(replyArgs[1] as string).toContain('codex-app-thread-select');
    });

    it.each([
      ['搜索 (2) + filters', 'current'],
      ['filters', 'current'],
      ['搜索', 'picker'],
      ['missing', 'none'],
    ])('routes /adopt by project and title (%s) on an existing App Server', async (title, expected) => {
      const endpoint = 'unix:///tmp/test-app-server.sock';
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => id === CODEX_APP_ID
        ? { botName: 'Codex Remote', config: { larkAppId: id, cliId: 'codex', workingDir: '/tmp', existingAppServer: { endpoint } } }
        : defaultGetBot(id)) as any);
      const ds = makeDaemonSession({ larkAppId: CODEX_APP_ID, session: makeSession({ cliId: 'codex' }) });
      const deps = makeDeps(ds);
      const cwd = process.cwd();
      vi.mocked(readFileSync).mockReturnValueOnce(JSON.stringify([{ name: 'demo', path: cwd }]));
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([
        { threadId: 'other-project', name: title, preview: '', cwd: '/not-the-same-project' },
        { threadId: 'older', name: '搜索 (1)', preview: '', cwd },
        { threadId: 'current', name: '搜索 (2) + filters', preview: '', cwd },
      ]);
      await handleCommand('/adopt', ROOT_ID, makeLarkMessage(`/adopt demo ${title}`), deps, CODEX_APP_ID);
      expect(listCodexAppThreads).toHaveBeenCalledWith(expect.objectContaining({ projectCwd: cwd }));
      if (expected === 'current') {
        expect(ds.session.cliSessionId).toBe(expected);
        expect(ds.session.existingAppServerEndpoint).toBe(endpoint);
        expect(forkWorker).toHaveBeenCalledWith(ds, '', true);
      } else {
        expect(forkWorker).not.toHaveBeenCalled();
        expect(deps.sessionReply).toHaveBeenCalledTimes(1);
        const reply = vi.mocked(deps.sessionReply).mock.calls[0];
        expect(reply[2] === 'interactive').toBe(expected === 'picker');
      }
    });

    it('rechecks a named adoption inside the mutation gate after a competing switch', async () => {
      mockCodexAppBot();
      const ds = makeDaemonSession({ larkAppId: CODEX_APP_ID, session: makeSession({ cliId: 'codex-app' as any }) });
      const deps = makeDeps(ds);
      const cwd = process.cwd();
      const row = { threadId: 'queried-thread', name: 'Search', preview: '', cwd };
      vi.mocked(readFileSync).mockReturnValueOnce(JSON.stringify([{ name: 'demo', path: cwd }]));
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([row]);

      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      let entered!: () => void;
      const ready = new Promise<void>(resolve => { entered = resolve; });
      const peer = withBotTurnMutation(CODEX_APP_ID, async () => {
        entered();
        await held;
        await startCodexAppThreadSession({ ...row, threadId: 'newer-thread' }, ds, deps, CODEX_APP_ID);
      });
      await ready;
      const pending = handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt demo Search'), deps, CODEX_APP_ID);
      // Let the completed lookup drain its microtasks and queue behind the peer.
      await new Promise<void>(resolve => setImmediate(resolve));
      release();
      await Promise.all([peer, pending]);

      expect(listCodexAppThreads).toHaveBeenCalledTimes(1);
      expect(ds.session.cliSessionId).toBe('newer-thread');
      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(sessionStore.updateSession).toHaveBeenCalledTimes(1);
    });

    it('keeps a newer Codex App adoption when a named lookup finishes late', async () => {
      mockCodexAppBot();
      const ds = makeDaemonSession({ larkAppId: CODEX_APP_ID, session: makeSession({ cliId: 'codex-app' as any }) });
      const deps = makeDeps(ds);
      const cwd = process.cwd();
      vi.mocked(readFileSync).mockReturnValueOnce(JSON.stringify([{ name: 'demo', path: cwd }]));
      const old = { threadId: 'queried-thread', name: 'Search', preview: '', cwd };
      vi.mocked(listCodexAppThreads).mockImplementationOnce(async () => {
        await startCodexAppThreadSession({ ...old, threadId: 'newer-thread' }, ds, deps, CODEX_APP_ID);
        return [old];
      });

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt demo Search'), deps, CODEX_APP_ID);

      expect(ds.session.cliSessionId).toBe('newer-thread');
      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(sessionStore.updateSession).toHaveBeenCalledTimes(1);
    });

    it.each([
      { reason: 'missing sender', senderId: undefined, allowed: true },
      { reason: 'non-operator', senderId: 'ou_stranger', allowed: false },
    ])('refuses an unauthorized named adoption before discovery ($reason)', async ({ senderId, allowed }) => {
      mockCodexAppBot();
      const ds = makeDaemonSession({ larkAppId: CODEX_APP_ID, session: makeSession({ cliId: 'codex-app' as any }) });
      const deps = makeDeps(ds);
      const mapping = JSON.stringify([{ name: 'demo', path: process.cwd() }]);
      await vi.mocked(readFileSync).withImplementation(() => mapping, async () => {
        await vi.mocked(canOperate).withImplementation(() => allowed, async () => {
          await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt demo 搜索', { senderId }), deps, CODEX_APP_ID);
        });
      });
      expect(listCodexAppThreads).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
    });

    it('should resume a selected Codex App thread directly', async () => {
      mockCodexAppBot();
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([
        {
          threadId: '019e-thread-full',
          name: 'Fix botmux',
          preview: 'fallback preview',
          cwd: '/repo/botmux',
          updatedAtMs: 1780000000000,
        },
      ]);
      const ds = makeDaemonSession({
        larkAppId: CODEX_APP_ID,
        session: makeSession({ cliId: 'codex-app' as any }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt 019e-thread'), deps, CODEX_APP_ID);

      expect(discoverAdoptableSessions).not.toHaveBeenCalled();
      expect(ds.adoptedFrom).toBeUndefined();
      expect(ds.workingDir).toBe('/repo/botmux');
      expect(ds.session.workingDir).toBe('/repo/botmux');
      expect(ds.session.cliId).toBe('codex-app');
      expect(ds.session.cliSessionId).toBe('019e-thread-full');
      expect(ds.session.adoptedFrom).toBeUndefined();
      expect(sessionStore.updateSession).toHaveBeenCalledWith(ds.session);
      expect(forkWorker).toHaveBeenCalledWith(ds, '', true);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已继续 Codex App 对话');
      expect(replyContent).toContain('Fix botmux');
    });

    it('rejects a zero-injection session before switching to the unsupported Codex App adapter', async () => {
      mockCodexAppBot();
      const ds = makeDaemonSession({
        larkAppId: CODEX_APP_ID,
        session: makeSession({ cliId: 'codex', promptInjection: 'none' }),
      });
      const deps = makeDeps(ds);
      const before = structuredClone(ds.session);
      await expect(startCodexAppThreadSession({
        threadId: 'unsupported-app-thread', name: 'external', preview: '', cwd: '/repo/external',
      }, ds, deps, CODEX_APP_ID)).rejects.toThrow(/zero prompt injection/);
      expect(ds.session).toEqual(before);
      expect(sessionStore.updateSession).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
    });

    it('replies with localized actionable copy when the /adopt text entry hits the zero-injection guard', async () => {
      mockCodexAppBot();
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([
        {
          threadId: 'unsupported-app-thread',
          name: 'external',
          preview: '',
          cwd: '/repo/external',
          updatedAtMs: 1780000000000,
        },
      ]);
      const ds = makeDaemonSession({
        larkAppId: CODEX_APP_ID,
        session: makeSession({ cliId: 'codex', promptInjection: 'none' }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt unsupported-app-thread'), deps, CODEX_APP_ID);

      expect(forkWorker).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as string;
      expect(replyContent).toContain('零提示词注入');
      expect(replyContent).not.toContain('Adopt rejected');
    });

    it.each(['default', 'none'] as const)('attaches a %s session to an existing App Server thread without changing its default runtime', async mode => {
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => {
        if (id === CODEX_APP_ID) {
          return {
            botName: 'Codex Remote',
            config: {
              larkAppId: CODEX_APP_ID,
              larkAppSecret: 'secret-1',
              // Existing BotMux Codex App topics keep this default. Only the
              // explicitly selected /adopt thread switches to the official
              // `codex --remote` client below.
              cliId: 'codex-app' as const,
              existingAppServer: {
                endpoint: 'unix:///home/testuser/.codex/app-server-control/app-server-control.sock',
              },
              workingDir: '~/projects',
              workingDirs: ['~/projects'],
            },
          };
        }
        return defaultGetBot(id);
      }) as any);
      vi.mocked(listCodexAppThreads).mockResolvedValueOnce([
        {
          threadId: '019e-remote-thread',
          name: 'Continue GUI thread',
          preview: 'fallback preview',
          cwd: '/repo/remote-codex',
          updatedAtMs: 1780000000000,
        },
      ]);
      const ds = makeDaemonSession({
        larkAppId: CODEX_APP_ID,
        session: makeSession({
          cliId: 'codex-app' as any,
          promptInjection: mode,
          // A temporary topic shell might have frozen an old launcher; the
          // remote attach must clear it before the new fork.
          wrapperCli: 'old-wrapper codex',
          agentFrozen: true,
          serviceTier: 'priority',
        }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt 019e-remote-thread'), deps, CODEX_APP_ID);

      expect(discoverAdoptableSessions).not.toHaveBeenCalled();
      expect(ds.session.cliId).toBe('codex');
      expect(ds.session.promptInjection).toBe(mode);
      expect(ds.session.cliSessionId).toBe('019e-remote-thread');
      expect(ds.session.existingAppServerEndpoint)
        .toBe('unix:///home/testuser/.codex/app-server-control/app-server-control.sock');
      expect(ds.session.wrapperCli).toBeUndefined();
      expect(ds.session.serviceTier).toBe('inherit');
      expect(ds.session.agentFrozen).toBeUndefined();
      expect(forkWorker).toHaveBeenCalledWith(ds, '', true);
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已共享接入现有 Codex App 对话');
      expect(replyContent).toContain('不会新建或停止开发机 App Server');
    });

    it('does not let an existing App Server shared topic adopt a second thread', async () => {
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => {
        if (id === CODEX_APP_ID) {
          return {
            botName: 'Codex Remote',
            config: {
              larkAppId: CODEX_APP_ID,
              larkAppSecret: 'secret-1',
              cliId: 'codex-app' as const,
              existingAppServer: {
                endpoint: 'unix:///home/testuser/.codex/app-server-control/app-server-control.sock',
              },
              workingDir: '~/projects',
              workingDirs: ['~/projects'],
            },
          };
        }
        return defaultGetBot(id);
      }) as any);
      const ds = makeDaemonSession({
        larkAppId: CODEX_APP_ID,
        session: makeSession({
          cliId: 'codex' as any,
          cliSessionId: '019e-already-attached',
          existingAppServerEndpoint: 'unix:///home/testuser/.codex/app-server-control/app-server-control.sock',
        }),
      });
      const deps = makeDeps(ds);

      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), deps, CODEX_APP_ID);

      expect(listCodexAppThreads).not.toHaveBeenCalled();
      expect(forkWorker).not.toHaveBeenCalled();
      expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1])
        .toContain('本话题已共享接入一条 Codex App 对话');
    });

    describe('resume history dedup', () => {
      const history = (cliSessionId: string, n: number) => ({
        cliSessionId, cwd: '/work/demo', title: `示例会话 ${n}`, lastActivityAt: 1_000 - n,
      });
      // Mirrors the real adapters: exclusion first, truncation second.
      function fakeResumeStore(rows: Array<ReturnType<typeof history>>) {
        const list = vi.fn(async ({ limit, exclude }: { limit: number; exclude?: ReadonlySet<string> }) =>
          rows.filter(r => !exclude?.has(r.cliSessionId)).slice(0, limit));
        resumeStore.list = list;
        return list;
      }
      const lastExclude = (list: ReturnType<typeof fakeResumeStore>) => new Set(list.mock.calls.at(-1)![0].exclude);

      afterEach(() => { resumeStore.list = undefined; });

      it('lists and imports only the bot Codex home for /adopt and /adopt <id>', async () => {
        const { codexAdoptHomes } = await import('./helpers/codex-adopt-home.js');
        const { bot, daemon, cleanup } = await codexAdoptHomes();
        const previous = vi.mocked(getBot).getMockImplementation();
        const config = defaultGetBot(LARK_APP_ID);
        vi.mocked(getBot).mockReturnValue({
          ...config, config: { ...config.config, cliId: 'codex', cliConfigDir: bot.home },
        });
        try {
          const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
          const deps = makeDeps(ds);
          await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), deps, LARK_APP_ID);
          const rows = vi.mocked(buildAdoptSelectCard).mock.calls.at(-1)?.[3];
          expect(rows?.map(row => row.cliSessionId)).toEqual([bot.id]);
          await handleCommand('/adopt', ROOT_ID, makeLarkMessage(`/adopt ${daemon.id}`), deps, LARK_APP_ID);
          expect(forkWorker).not.toHaveBeenCalled();
          await handleCommand('/adopt', ROOT_ID, makeLarkMessage(`/adopt ${bot.id}`), deps, LARK_APP_ID);
          expect(ds.session.cliSessionId).toBe(bot.id);
          expect(ds.workingDir).toBe(bot.home);
          expect(process.env.CODEX_HOME).toBe(daemon.home);
        } finally {
          if (previous) vi.mocked(getBot).mockImplementation(previous);
          else vi.mocked(getBot).mockReset();
          cleanup();
        }
      });

      it('folds extraExclude into the adapter exclude set; without it the set is unchanged', async () => {
        const list = fakeResumeStore([]);
        const activeSessions = new Map<string, DaemonSession>([
          ['k1', makeDaemonSession({ session: makeSession({ sessionId: 'bm-1', cliSessionId: 'cli-1' }) })],
          ['k2', makeDaemonSession({ session: makeSession({ sessionId: 'bm-2' }) })],
        ]);

        vi.mocked(sessionStore.collectBotmuxSessionIdentities).mockReturnValueOnce(new Set(['store-1', 'store-2']));
        await discoverResumableSessionsForBot('claude-code', undefined, activeSessions, 20);
        expect(list.mock.calls[0][0]).toEqual({
          limit: 20,
          exclude: new Set(['store-1', 'store-2', 'bm-1', 'cli-1', 'bm-2']),
        });

        vi.mocked(sessionStore.collectBotmuxSessionIdentities).mockReturnValueOnce(new Set(['store-1', 'store-2']));
        await discoverResumableSessionsForBot('claude-code', undefined, activeSessions, 20, new Set(['live-1', 'live-2']));
        expect(list.mock.calls[1][0]).toEqual({
          limit: 20,
          exclude: new Set(['store-1', 'store-2', 'bm-1', 'cli-1', 'bm-2', 'live-1', 'live-2']),
        });
      });

      it.each([
        { where: 'ds.adoptedFrom', dsOverrides: { adoptedFrom: { source: 'herdr' as const, cwd: '/work/demo', sessionId: 'ext-claude-1' } }, sessionOverrides: {} },
        { where: 'ds.session.adoptedFrom', dsOverrides: {}, sessionOverrides: { adoptedFrom: { source: 'herdr' as const, cwd: '/work/demo', sessionId: 'ext-claude-1' } } },
      ])('excludes an in-progress adopt by its CLI session id ($where)', async ({ dsOverrides, sessionOverrides }) => {
        const list = fakeResumeStore([history('ext-claude-1', 1), history('ext-other', 2)]);
        const adopting = makeDaemonSession({
          ...dsOverrides,
          session: makeSession({ sessionId: 'bm-adopt', ...sessionOverrides }),
        });

        const result = await discoverResumableSessionsForBot('claude-code', undefined, new Map([['k', adopting]]), 20);

        expect(lastExclude(list).has('ext-claude-1')).toBe(true);
        expect(result.map(r => r.cliSessionId)).toEqual(['ext-other']);
      });

      it('hides an adopted Claude session only while the adopt is in progress', async () => {
        const list = fakeResumeStore([history('ext-claude-1', 1), history('ext-other', 2)]);
        // A Claude adopt records adoptedFrom.sessionId on both objects and never sets cliSessionId.
        const adoptedFrom = {
          source: 'herdr' as const, herdrPaneId: 'w1:p1', cwd: '/work/demo',
          sessionId: 'ext-claude-1', cliId: 'claude-code' as const,
        };
        const adopting = makeDaemonSession({
          adoptedFrom,
          session: makeSession({ sessionId: 'bm-adopt', adoptedFrom }),
        });
        const activeSessions = new Map<string, DaemonSession>([['k', adopting]]);
        // The real store identity set reads only sessionId / cliSessionId, so the
        // adopt row contributes just its botmux id (a fresh Set per call, as in prod).
        vi.mocked(sessionStore.collectBotmuxSessionIdentities).mockImplementation(() => new Set(['bm-adopt']));
        try {
          const during = await discoverResumableSessionsForBot('claude-code', undefined, activeSessions, 20);
          expect(during.map(r => r.cliSessionId)).toEqual(['ext-other']);

          // Disconnected and the CLI exited: the worker leaves activeSessions,
          // only the closed adopt row stays in the store.
          activeSessions.delete('k');
          adopting.session.status = 'closed';
          const after = await discoverResumableSessionsForBot('claude-code', undefined, activeSessions, 20);
          expect(lastExclude(list)).toEqual(new Set(['bm-adopt']));
          expect(after.map(r => r.cliSessionId)).toEqual(['ext-claude-1', 'ext-other']);
        } finally {
          vi.mocked(sessionStore.collectBotmuxSessionIdentities).mockImplementation(() => new Set<string>());
        }
      });

      it('/adopt <live session id> replies not-found instead of resume-importing the running session', async () => {
        vi.mocked(discoverAdoptableSessions).mockReturnValueOnce([{
          source: 'herdr',
          herdrSessionName: 'default',
          herdrTarget: 'w1:p2',
          herdrPaneId: 'w1:p2',
          herdrAgentName: 'demo-agent',
          cliId: 'claude-code',
          cwd: '/work/demo',
          paneCols: 200,
          paneRows: 50,
          sessionId: 'live-sid',
        }]);
        // The running session's transcript is also on disk (newest first).
        fakeResumeStore([history('live-sid', 1), history('ext-other', 2)]);
        const ds = makeDaemonSession();
        const deps = makeDeps(ds);

        await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt live-sid'), deps, LARK_APP_ID);

        expect(forkWorker).not.toHaveBeenCalled();
        expect(ds.session.cliSessionId).toBeUndefined();
        expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('未找到');
      });

      it('/adopt <bare atomcode id> matches acp-<id> resumable session and rejects already-managed other-topic sessions', async () => {
        const prevGetBot = vi.mocked(getBot).getMockImplementation();
        const botEnv = { ATOMCODE_HOME: '/tmp/custom-atomcode-bot-home' };
        vi.mocked(getBot).mockReturnValue({
          config: { larkAppId: LARK_APP_ID, larkAppSecret: 'sec', cliId: 'atomcode', env: botEnv },
          resolvedAllowedUsers: [],
          resolvedBlockedUsers: [],
          botOpenId: 'ou_bot',
        } as any);
        try {
          const list = fakeResumeStore([history('acp-768dcd96-0438-470a-a4f8-557d90bf450b', 1)]);
          const ds = makeDaemonSession({ session: makeSession({ cliId: 'atomcode' }) });
          const deps = makeDeps(ds);

          await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt 768dcd96-0438-470a-a4f8-557d90bf450b'), deps, LARK_APP_ID);

          expect((list.mock.calls[0][0] as { env?: NodeJS.ProcessEnv }).env?.ATOMCODE_HOME).toBe(botEnv.ATOMCODE_HOME);
          expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
          expect(ds.session.cliSessionId).toBe('acp-768dcd96-0438-470a-a4f8-557d90bf450b');

          // Bare id already managed in another topic (with cliId, cliLaunchSnapshot, or legacy missing cliId)
          // must hit managed_other_topic rather than pane_not_found.
          for (const managedRow of [
            makeSession({
              sessionId: 'bm-other-1',
              rootMessageId: 'om_other_root_1',
              cliId: 'atomcode',
              cliSessionId: 'acp-99999999-0438-470a-a4f8-557d90bf450b',
              status: 'closed',
            }),
            makeSession({
              sessionId: 'bm-other-2',
              rootMessageId: 'om_other_root_2',
              cliId: 'claude-code',
              cliLaunchSnapshot: { cliId: 'atomcode', state: 'active' } as any,
              cliSessionId: 'acp-88888888-0438-470a-a4f8-557d90bf450b',
              status: 'closed',
            }),
            makeSession({
              sessionId: 'bm-other-3',
              rootMessageId: 'om_other_root_3',
              cliId: undefined,
              cliSessionId: 'acp-77777777-0438-470a-a4f8-557d90bf450b',
              status: 'closed',
            }),
          ]) {
            vi.mocked(forkWorker).mockClear();
            vi.mocked(sessionStore.listSessions).mockReturnValueOnce([managedRow]);
            const ds2 = makeDaemonSession({ session: makeSession({ cliId: 'atomcode' }) });
            const deps2 = makeDeps(ds2);
            const bareId = managedRow.cliSessionId!.slice(4);
            await handleCommand('/adopt', ROOT_ID, makeLarkMessage(`/adopt ${bareId}`), deps2, LARK_APP_ID);
            expect(forkWorker).not.toHaveBeenCalled();
            expect((deps2.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain(managedRow.sessionId);
          }

          // Topic with /cli cliLaunchSnapshot honors skipBotSet so /adopt scans the same env forkWorker uses.
          const listSnap = fakeResumeStore([history('acp-66666666-0438-470a-a4f8-557d90bf450b', 1)]);
          const dsSnap = makeDaemonSession({
            session: makeSession({
              cliId: 'atomcode',
              cliLaunchSnapshot: { cliId: 'atomcode', state: 'pending' } as any,
            }),
          });
          await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt 66666666-0438-470a-a4f8-557d90bf450b'), makeDeps(dsSnap), LARK_APP_ID);
          expect((listSnap.mock.calls[0][0] as { env?: NodeJS.ProcessEnv }).env?.ATOMCODE_HOME).not.toBe(botEnv.ATOMCODE_HOME);
        } finally {
          if (prevGetBot) vi.mocked(getBot).mockImplementation(prevGetBot);
          else vi.mocked(getBot).mockReset();
        }
      });

      it('/adopt <bare atomcode id> reaches a session beyond the 20-entry display cap via a single ID-targeted query', async () => {
        const prevGetBot = vi.mocked(getBot).getMockImplementation();
        vi.mocked(getBot).mockReturnValue({
          config: { larkAppId: LARK_APP_ID, larkAppSecret: 'sec', cliId: 'atomcode', env: { ATOMCODE_HOME: '/tmp/custom-atomcode-bot-home' } },
          resolvedAllowedUsers: [],
          resolvedBlockedUsers: [],
          botOpenId: 'ou_bot',
        } as any);
        try {
          // The display page holds 20 newer sessions; the explicit target is the 21st (cut by the cap).
          const rows = [
            ...Array.from({ length: 20 }, (_, i) => history(`acp-new-${String(i).padStart(2, '0')}`, 100 - i)),
            history('acp-old-native', 1),
          ];
          // Mirrors the real atomcode adapter: default calls exclude-then-slice(limit);
          // an explicit targetId narrows to that one id and is not bounded by the display cap.
          const list = vi.fn(async (opts: {
            limit: number;
            exclude?: ReadonlySet<string>;
            env?: NodeJS.ProcessEnv;
            targetId?: string;
          }) => {
            const visible = rows.filter(r => !opts.exclude?.has(r.cliSessionId));
            if (opts.targetId) {
              const want = opts.targetId.startsWith('acp-') ? opts.targetId : `acp-${opts.targetId}`;
              return visible.filter(r => r.cliSessionId === want);
            }
            return visible.slice(0, opts.limit);
          });
          resumeStore.list = list as any;

          const ds = makeDaemonSession({ session: makeSession({ cliId: 'atomcode' }) });
          const deps = makeDeps(ds);
          await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt old-native'), deps, LARK_APP_ID);

          expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
          expect(ds.session.cliSessionId).toBe('acp-old-native');
          // Direct `/adopt <id>` on AtomCode narrows straight to targetId in one call
          // without paying an upfront full-store capped scan.
          expect(list).toHaveBeenCalledTimes(1);
          expect(list.mock.calls[0]![0].limit).toBe(20);
          expect(list.mock.calls[0]![0].targetId).toBe('old-native');
        } finally {
          resumeStore.list = undefined;
          if (prevGetBot) vi.mocked(getBot).mockImplementation(prevGetBot);
          else vi.mocked(getBot).mockReset();
        }
      });

      it('/adopt <bare atomcode id> keeps the live-pane exclusion on the targeted query (no second import of a running pane)', async () => {
        const prevGetBot = vi.mocked(getBot).getMockImplementation();
        vi.mocked(getBot).mockReturnValue({
          config: { larkAppId: LARK_APP_ID, larkAppSecret: 'sec', cliId: 'atomcode', env: { ATOMCODE_HOME: '/tmp/custom-atomcode-bot-home' } },
          resolvedAllowedUsers: [],
          resolvedBlockedUsers: [],
          botOpenId: 'ou_bot',
        } as any);
        // A live herdr AtomCode pane whose native id is the bare UUID (the shape
        // `atomcode resume` prints); its on-disk history is the `acp-<uuid>` row.
        const liveNative = '11111111-1111-4111-8111-111111111111';
        vi.mocked(discoverAdoptableSessions).mockReturnValueOnce([{
          source: 'herdr',
          herdrSessionName: 'default',
          herdrTarget: 'default:w1.p1',
          herdrPaneId: 'w1.p1',
          herdrAgentName: 'atomcode',
          cliId: 'atomcode',
          cwd: '/work/demo',
          paneCols: 120,
          paneRows: 40,
          sessionId: liveNative,
        }] as any);
        try {
          const rows = [history(`acp-${liveNative}`, 1), history('acp-other-old', 2)];
          // Mirror the real atomcode adapter's dual-shape exclude (wire id + bare native).
          const list = vi.fn(async (opts: {
            limit: number;
            exclude?: ReadonlySet<string>;
            targetId?: string;
          }) => {
            const visible = rows.filter((r) => {
              if (!opts.exclude) return true;
              const bare = r.cliSessionId.replace(/^acp-/, '');
              return !opts.exclude.has(r.cliSessionId) && !opts.exclude.has(bare);
            });
            if (opts.targetId) {
              const want = opts.targetId.startsWith('acp-') ? opts.targetId : `acp-${opts.targetId}`;
              return visible.filter(r => r.cliSessionId === want);
            }
            return visible.slice(0, opts.limit);
          });
          resumeStore.list = list as any;

          const ds = makeDaemonSession({ session: makeSession({ cliId: 'atomcode' }) });
          const deps = makeDeps(ds);
          await handleCommand('/adopt', ROOT_ID, makeLarkMessage(`/adopt ${liveNative}`), deps, LARK_APP_ID);

          // The running live pane must not be resume-imported a second time.
          expect(forkWorker).not.toHaveBeenCalled();
          expect(ds.session.cliSessionId).toBeUndefined();
          const precise = list.mock.calls.find(call => call[0].targetId === liveNative);
          expect(precise).toBeTruthy();
          // The single targeted collection call carries both the target id and
          // the same live-pane exclusion set the rendered picker used.
          expect(list.mock.calls[0]![0].exclude?.has(liveNative)).toBe(true);
          expect(precise?.[0].exclude?.has(liveNative)).toBe(true);
        } finally {
          resumeStore.list = undefined;
          if (prevGetBot) vi.mocked(getBot).mockImplementation(prevGetBot);
          else vi.mocked(getBot).mockReset();
        }
      });

      it('/adopt <atomcode id> runs the ID-targeted query directly when a capped listing would be empty', async () => {
        const prevGetBot = vi.mocked(getBot).getMockImplementation();
        vi.mocked(getBot).mockReturnValue({
          config: { larkAppId: LARK_APP_ID, larkAppSecret: 'sec', cliId: 'atomcode', env: { ATOMCODE_HOME: '/tmp/custom-atomcode-bot-home' } },
          resolvedAllowedUsers: [],
          resolvedBlockedUsers: [],
          botOpenId: 'ou_bot',
        } as any);
        try {
          // A non-targeted bounded listing returns nothing (newer candidates
          // starve the scan caps); the single ID-targeted query sees the older session.
          const list = vi.fn(async (opts: { limit: number; targetId?: string }) =>
            opts.targetId ? [history('acp-old-target', 1)] : []);
          resumeStore.list = list as any;

          const ds = makeDaemonSession({ session: makeSession({ cliId: 'atomcode' }) });
          const deps = makeDeps(ds);
          await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt old-target'), deps, LARK_APP_ID);

          expect(forkWorker).toHaveBeenCalledWith(ds, '', true, expect.objectContaining({
        onAdmission: expect.any(Function),
      }));
          expect(ds.session.cliSessionId).toBe('acp-old-target');
          expect(list.mock.calls.some(call => call[0].targetId === 'old-target')).toBe(true);
        } finally {
          resumeStore.list = undefined;
          if (prevGetBot) vi.mocked(getBot).mockImplementation(prevGetBot);
          else vi.mocked(getBot).mockReset();
        }
      });
    });
  });

  // ─── /oncall ────────────────────────────────────────────────────────────

  describe('/oncall', () => {
    it.each(['status', 'bind', 'rejected bind', 'failed bind'] as const)('hides the host path in the /oncall %s group receipt', async kind => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      if (kind === 'status') vi.mocked(getOncallStatus).mockReturnValueOnce({ chatId: CHAT_ID, workingDir: receiptDir });
      vi.mocked(existsSync).mockReturnValue(true);
      if (kind === 'rejected bind') vi.mocked(statSync).mockReturnValueOnce({ isDirectory: () => false } as any);
      if (kind === 'failed bind') vi.mocked(bindOncall).mockResolvedValueOnce({ ok: false, reason: `Invalid directory: ${receiptDir}` });
      const deps = makeDeps(makeDaemonSession());
      const command = kind === 'status' ? '/oncall status' : `/oncall bind ${receiptDir}`;

      await handleCommand('/oncall', ROOT_ID, makeLarkMessage(command), deps, LARK_APP_ID);

      expectReceiptPath(vi.mocked(deps.sessionReply).mock.calls[0]![1], true);
      if (kind !== 'status') expect(bindOncall).toHaveBeenCalledTimes(kind === 'rejected bind' ? 0 : 1);
    });

    it('should bind when path is under home directory', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand(
        '/oncall',
        ROOT_ID,
        makeLarkMessage('/oncall bind /home/testuser/projects/foo'),
        deps,
        LARK_APP_ID,
      );

      expect(bindOncall).toHaveBeenCalledWith(
        LARK_APP_ID,
        CHAT_ID,
        '/home/testuser/projects/foo',
      );
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已绑定 oncall');
    });

    it('should bind any existing directory regardless of location', async () => {
      // No allowlist — owner is trusted to choose the working directory.
      vi.mocked(existsSync).mockReturnValue(true);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand(
        '/oncall',
        ROOT_ID,
        makeLarkMessage('/oncall bind /data00/home/wanghao.muchen/ai-workspace/marketing_insight'),
        deps,
        LARK_APP_ID,
      );

      expect(bindOncall).toHaveBeenCalledWith(
        LARK_APP_ID,
        CHAT_ID,
        '/data00/home/wanghao.muchen/ai-workspace/marketing_insight',
      );
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已绑定 oncall');
    });

    it('should auto-create a non-existent path on /oncall bind and note it', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand(
        '/oncall',
        ROOT_ID,
        makeLarkMessage('/oncall bind /brand-new/oncall-dir'),
        deps,
        LARK_APP_ID,
      );

      expect(mkdirSync).toHaveBeenCalledWith('/brand-new/oncall-dir', { recursive: true });
      expect(bindOncall).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, '/brand-new/oncall-dir');
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('已自动创建');
    });

    it('should reject /oncall bind when auto-create fails', async () => {
      vi.mocked(existsSync).mockReturnValue(false);
      vi.mocked(mkdirSync).mockImplementationOnce(() => { throw new Error('EACCES: permission denied'); });
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand(
        '/oncall',
        ROOT_ID,
        makeLarkMessage('/oncall bind /brand-new/denied'),
        deps,
        LARK_APP_ID,
      );

      expect(bindOncall).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('无法创建目录');
    });

    it('should reject /oncall bind path that exists but is not a directory', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(statSync).mockReturnValueOnce({ isDirectory: () => false } as any);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand(
        '/oncall',
        ROOT_ID,
        makeLarkMessage('/oncall bind /tmp/some-file.txt'),
        deps,
        LARK_APP_ID,
      );

      expect(bindOncall).not.toHaveBeenCalled();
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('路径不是目录');
    });

    it.each([
      { action: 'bind', code: 'lock_timeout', key: 'cmd.oncall.lock_timeout' },
      { action: 'unbind', code: 'lock_timeout', key: 'cmd.oncall.lock_timeout' },
      { action: 'bind', code: 'state_write_failed', key: 'cmd.oncall.state_write_unknown' },
      { action: 'unbind', code: 'state_write_failed', key: 'cmd.oncall.state_write_unknown' },
      { action: 'bind', code: 'compile_aborted', key: 'cmd.oncall.bind_failed' },
      { action: 'unbind', code: 'compile_aborted', key: 'cmd.oncall.unbind_failed' },
    ] as const)('maps /oncall $action BotMemoryError($code) to the stable receipt key (#5680)', async ({ action, code, key }) => {
      vi.mocked(existsSync).mockReturnValue(true);
      const status = code === 'lock_timeout' || code === 'state_write_failed' ? (code === 'lock_timeout' ? 409 : 500) : 409;
      const failure = new BotMemoryError(status, code);
      if (action === 'bind') vi.mocked(bindOncall).mockRejectedValueOnce(failure);
      else vi.mocked(unbindOncall).mockRejectedValueOnce(failure);
      const deps = makeDeps(makeDaemonSession());
      const command = action === 'bind' ? '/oncall bind /home/testuser/projects/foo' : '/oncall unbind';

      await handleCommand('/oncall', ROOT_ID, makeLarkMessage(command), deps, LARK_APP_ID);

      // Exactly one receipt, generated from the same i18n table so the test
      // pins the error-code -> message-key mapping rather than wording.
      const expected = key === 'cmd.oncall.bind_failed' || key === 'cmd.oncall.unbind_failed'
        ? t(key, { reason: code }, 'zh')
        : t(key, undefined, 'zh');
      const replies = vi.mocked(deps.sessionReply).mock.calls;
      expect(replies).toHaveLength(1);
      expect(replies[0]![1]).toBe(expected);
      expect(replies[0]![1]).not.toContain('已绑定 oncall');
      expect(replies[0]![1]).not.toContain('已解除 oncall 绑定');
      // Outcome-unknown receipts must never claim the operation definitively failed.
      if (key !== 'cmd.oncall.bind_failed' && key !== 'cmd.oncall.unbind_failed') {
        expect(replies[0]![1]).toContain('/oncall status');
        expect(replies[0]![1]).not.toMatch(/绑定失败|解绑失败/);
      }
    });

    it('maps a raw FileLockTimeoutError from the coordinator-less bind path to the outcome-unknown receipt', async () => {
      vi.mocked(existsSync).mockReturnValue(true);
      vi.mocked(bindOncall).mockRejectedValueOnce(new FileLockTimeoutError('/tmp/retention.lock', 1234, 5000));
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/oncall', ROOT_ID, makeLarkMessage('/oncall bind /home/testuser/projects/foo'), deps, LARK_APP_ID);

      const replies = vi.mocked(deps.sessionReply).mock.calls;
      expect(replies).toHaveLength(1);
      expect(replies[0]![1]).toBe(t('cmd.oncall.lock_timeout', undefined, 'zh'));
    });

    it('does not map an unrelated error into the oncall receipt (outer catch sends generic internal error)', async () => {
      vi.mocked(unbindOncall).mockRejectedValueOnce(new Error('boom'));
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/oncall', ROOT_ID, makeLarkMessage('/oncall unbind'), deps, LARK_APP_ID);
      // The structural guard must not swallow ordinary errors into the oncall lock-timeout receipt;
      // handleCommand's outer catch logs the error and replies with a sanitized generic internal error.
      const replies = vi.mocked(deps.sessionReply).mock.calls;
      expect(replies).toHaveLength(1);
      expect(replies[0]![1]).toBe(t('cmd.internal_error', { cmd: '/oncall' }, 'zh'));
      expect(replies[0]![1]).not.toBe(t('cmd.oncall.lock_timeout', undefined, 'zh'));
      expect(String(replies[0]![1])).not.toContain('boom');
    });
  });

  // ─── Unknown command (no-op / falls through switch) ─────────────────────

  describe('unknown command', () => {
    it('should not reply for commands not in switch cases', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/unknown', ROOT_ID, makeLarkMessage('/unknown'), deps, LARK_APP_ID);

      // The switch has no default case, so nothing should be called
      expect(deps.sessionReply).not.toHaveBeenCalled();
    });
  });

  // ─── Error handling ─────────────────────────────────────────────────────

  describe('error handling', () => {
    it('should catch and log errors without throwing', async () => {
      const { logger } = await import('../src/utils/logger.js');
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      // Make sessionReply throw
      vi.mocked(deps.sessionReply).mockRejectedValue(new Error('network error'));

      // Should not throw
      await handleCommand('/close', ROOT_ID, makeLarkMessage('/close'), deps, LARK_APP_ID);

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Command /close error'));
    });
  });

  it('dispatches a Codex App side question to the live worker with its own Feishu message id', async () => {
    const { sendCodexAppBtw } = await import('../src/core/worker-pool.js');
    const ds = makeLegacyLarkSession({ session: makeSession({ cliId: 'codex-app', cliSessionId: 'native-parent' }) });
    const admitTaskPrompt = vi.fn(async () => true);
    const deps = { ...makeDeps(ds), admitTaskPrompt };
    const question = '<ref> 是什么？\n/compact 也是问题的一部分。';
    const message = makeLarkMessage('/btw ' + question, { chatId: CHAT_ID, messageId: 'om_side_command' });
    vi.mocked(addReaction).mockReturnValueOnce(new Promise(() => {}));
    await handleCommand('/btw', ROOT_ID, message, deps, LARK_APP_ID);
    expect(sendCodexAppBtw).toHaveBeenCalledExactlyOnceWith(ds, {
      type: 'codex_app_btw', question, messageId: message.messageId, nativeSessionId: 'native-parent',
    });
    expect(canTalk).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, message.senderId, undefined, message.senderUnionId, ds.chatType);
    expect(canOperate).not.toHaveBeenCalled();
    expect(admitTaskPrompt).toHaveBeenCalledExactlyOnceWith({
      larkAppId: LARK_APP_ID, message: { ...message, chatType: ds.chatType }, anchor: message.messageId, content: question,
      deferredQuota: 'codex-app-btw',
    });
    expect(admitTaskPrompt.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(sendCodexAppBtw).mock.invocationCallOrder[0]!);
    expect(addReaction).toHaveBeenCalledExactlyOnceWith(LARK_APP_ID, message.messageId, expect.any(String));
    expect(vi.mocked(sendCodexAppBtw).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(addReaction).mock.invocationCallOrder[0]!);
    expect(deps.sessionReply).not.toHaveBeenCalled();

    const withoutSession = makeDeps();
    await handleCommand('/btw', ROOT_ID, message, withoutSession, LARK_APP_ID);
    expect(withoutSession.activeSessions.size).toBe(0);
    expect(withoutSession.sessionReply).toHaveBeenCalledWith(ROOT_ID, expect.any(String), 'text', LARK_APP_ID,
      message.messageId, { replyTarget: { mode: 'thread', rootMessageId: message.messageId } });
    expect(sendCodexAppBtw).toHaveBeenCalledTimes(1);
    expect(addReaction).toHaveBeenCalledTimes(1);
  });

  it('keeps /btw behind talk access in its source chat', async () => {
    const { sendCodexAppBtw } = await import('../src/core/worker-pool.js');
    const ds = makeLegacyLarkSession({ session: makeSession({ cliId: 'codex-app', cliSessionId: 'native-parent' }) });
    const admitTaskPrompt = vi.fn(async () => true);
    const deps = { ...makeDeps(ds), admitTaskPrompt };
    const message = makeLarkMessage('/btw Where is the report?', { chatId: CHAT_ID, messageId: 'om_side_command' });

    vi.mocked(canTalk).mockReturnValueOnce(false);
    await handleCommand('/btw', ROOT_ID, message, deps, LARK_APP_ID);
    await handleCommand('/btw', ROOT_ID, { ...message, chatId: 'oc_other' }, deps, LARK_APP_ID);
    await handleCommand('/btw', ROOT_ID, { ...message, senderType: 'app' }, deps, LARK_APP_ID);
    vi.mocked(isKnownPeerBot).mockReturnValueOnce(true);
    await handleCommand('/btw', ROOT_ID, { ...message, senderId: 'ou_peer_bot' }, deps, LARK_APP_ID);

    expect(sendCodexAppBtw).not.toHaveBeenCalled();
    expect(admitTaskPrompt).not.toHaveBeenCalled();
    expect(canTalk).toHaveBeenCalledTimes(1);
    expect(deps.sessionReply).toHaveBeenCalledTimes(4);
  });

  it('does not send /btw when ordinary prompt admission refuses it or its worker changes during admission', async () => {
    const { sendCodexAppBtw } = await import('../src/core/worker-pool.js');
    const ds = makeLegacyLarkSession({ session: makeSession({ cliId: 'codex-app', cliSessionId: 'native-parent' }) });
    const message = makeLarkMessage('/btw Where is the report?', { chatId: CHAT_ID, messageId: 'om_side_command' });
    const admitTaskPrompt = vi.fn(async () => false);
    const deps = { ...makeDeps(ds), admitTaskPrompt };

    await handleCommand('/btw', ROOT_ID, message, deps, LARK_APP_ID);
    expect(admitTaskPrompt).toHaveBeenCalledTimes(1);
    expect(deps.sessionReply).not.toHaveBeenCalled();

    admitTaskPrompt.mockImplementationOnce(async () => {
      ds.worker = makeLegacyLarkSession().worker;
      return true;
    });
    await handleCommand('/btw', ROOT_ID, { ...message, messageId: 'om_side_during_restart' }, deps, LARK_APP_ID);
    expect(sendCodexAppBtw).not.toHaveBeenCalled();
    expect(addReaction).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenCalledTimes(1);
  });

  it('does not react to a Codex App side question when worker dispatch is refused', async () => {
    const { sendCodexAppBtw } = await import('../src/core/worker-pool.js');
    const ds = makeLegacyLarkSession({ session: makeSession({ cliId: 'codex-app', cliSessionId: 'native-parent' }) });
    const deps = { ...makeDeps(ds), admitTaskPrompt: vi.fn(async () => true) };
    const message = makeLarkMessage('/btw Where is the report?', { chatId: CHAT_ID, messageId: 'om_side_undelivered' });
    vi.mocked(sendCodexAppBtw).mockReturnValueOnce(false);

    await handleCommand('/btw', ROOT_ID, message, deps, LARK_APP_ID);

    expect(addReaction).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenCalledTimes(1);
  });

  it('does not add the /btw receipt reaction when the bot disables status reactions', async () => {
    const { sendCodexAppBtw } = await import('../src/core/worker-pool.js');
    const previousGetBot = vi.mocked(getBot).getMockImplementation()!;
    vi.mocked(getBot).mockImplementation(((id?: string) => {
      const bot = previousGetBot(id as any) as any;
      return { ...bot, config: { ...bot.config, silentTurnReactions: true } };
    }) as any);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(previousGetBot); });
    const ds = makeLegacyLarkSession({ session: makeSession({ cliId: 'codex-app', cliSessionId: 'native-parent' }) });
    const deps = { ...makeDeps(ds), admitTaskPrompt: vi.fn(async () => true) };
    const message = makeLarkMessage('/btw Where is the report?', { chatId: CHAT_ID, messageId: 'om_side_silent_reactions' });

    await handleCommand('/btw', ROOT_ID, message, deps, LARK_APP_ID);

    expect(sendCodexAppBtw).toHaveBeenCalledTimes(1);
    expect(addReaction).not.toHaveBeenCalled();
  });

  it('warns with actionable feedback when /btw receipt reaction is rejected with 231001 without blocking side-question dispatch', async () => {
    const { sendCodexAppBtw } = await import('../src/core/worker-pool.js');
    const { logger } = await import('../src/utils/logger.js');
    const { LarkInvalidReactionError } = await import('../src/im/lark/lark-errors.js');
    const previousGetBot = vi.mocked(getBot).getMockImplementation()!;
    vi.mocked(getBot).mockImplementation(((id?: string) => {
      const bot = previousGetBot(id as any) as any;
      return { ...bot, config: { ...bot.config, receivedReactionEmoji: 'THUMBSDOWN' } };
    }) as any);
    onTestFinished(() => { vi.mocked(getBot).mockImplementation(previousGetBot); });
    vi.mocked(logger.warn).mockClear();
    vi.mocked(addReaction).mockRejectedValueOnce(new LarkInvalidReactionError('THUMBSDOWN', { httpStatus: 400 }));

    const ds = makeLegacyLarkSession({ session: makeSession({ cliId: 'codex-app', cliSessionId: 'native-parent' }) });
    const deps = { ...makeDeps(ds), admitTaskPrompt: vi.fn(async () => true) };
    const message = makeLarkMessage('/btw Check the logs', { chatId: CHAT_ID, messageId: 'om_side_bad_emoji' });

    await handleCommand('/btw', ROOT_ID, message, deps, LARK_APP_ID);
    await Promise.resolve();
    await Promise.resolve();

    expect(sendCodexAppBtw).toHaveBeenCalledTimes(1);
    expect(addReaction).toHaveBeenCalledWith(LARK_APP_ID, 'om_side_bad_emoji', 'THUMBSDOWN');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('231001'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('receivedReactionEmoji'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('THUMBSDOWN'));
  });

  it('rejects a /btw post that includes an embedded image', async () => {
    const { sendCodexAppBtw } = await import('../src/core/worker-pool.js');
    const { parseApiMessage } = await import('../src/im/lark/message-parser.js');
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex-app', cliSessionId: 'native-parent' }) });
    const deps = makeDeps(ds);
    const message = parseApiMessage({
      message_id: 'om_side_post',
      msg_type: 'post',
      sender: { id: 'ou_operator', sender_type: 'user' },
      body: {
        content: JSON.stringify({ en_us: { title: '', content: [[
          { tag: 'text', text: '/btw What is in this screenshot?' },
          { tag: 'img', image_key: 'img_example' },
        ]] } }),
      },
    });

    await handleCommand('/btw', ROOT_ID, { ...message, chatId: CHAT_ID }, deps, LARK_APP_ID);

    expect(sendCodexAppBtw).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, expect.any(String), 'text', LARK_APP_ID,
      message.messageId, { replyTarget: { mode: 'thread', rootMessageId: message.messageId } });
  });

  // ─── /group ───────────────────────────────────────────────────────────────

  describe('/group', () => {
    const mockedCreate = vi.mocked(createGroupWithBots);
    const mockedListBots = vi.mocked(listChatBotMembers);
    const mockedSend = vi.mocked(sendMessage);

    it('applies opt-in defaults using the deployment registry, even without a source-chat peer', async () => {
      vi.mocked(getBot).mockImplementation(((id: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, groupCreation: { agents: ['Codex'], tag: 'Work', avatar: 'name' } } };
      }) as any);
      const deps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g Project'), deps, LARK_APP_ID);
      expect(mockedCreate.mock.calls[0][0]).toMatchObject({
        larkAppIds: ['app-1', 'app-2'], name: 'Project',
        customization: { tag: 'Work', avatar: 'name', userOpenId: 'ou_sender' },
      });
      expect(mockedListBots).not.toHaveBeenCalled();
    });

    it.each([
      { flag: '', expected: ['app-1', 'app-2'] },
      { flag: ' --no-agents', expected: ['app-1'] },
      { flag: ' --agents app-1', expected: ['app-1'] },
    ])('completes the default team when only its creator is mentioned: $flag', async ({ flag, expected }) => {
      vi.mocked(getBot).mockImplementation(((id: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, groupCreation: { agents: ['app-1', 'app-2'] } } };
      }) as any);
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
      ]);
      const deps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g @Claude Project' + flag, {
        chatId: CHAT_ID, mentions: [{ key: '@_user_1', name: 'Claude', openId: 'ou_claude' }],
      }), deps, LARK_APP_ID);
      expect(mockedCreate).toHaveBeenCalledTimes(1);
      expect(mockedCreate.mock.calls[0][0].larkAppIds).toEqual(expected);
    });

    it('rejects cached removed or core-only agents before creating a group', async () => {
      vi.mocked(loadBotConfigs).mockReturnValueOnce([{ larkAppId: 'app-1' }] as any);
      const removed = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g Project --agents app-2'), removed, LARK_APP_ID);
      expect(mockedCreate).not.toHaveBeenCalled();
      expect(vi.mocked(removed.sessionReply).mock.calls[0][1]).toContain('Unknown agent');
      vi.mocked(loadBotConfigs).mockReturnValueOnce([{ larkAppId: 'app-1' }, { larkAppId: 'app-2', apiOnly: true }] as any);
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g Project --agents Codex'), makeDeps(), LARK_APP_ID);
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    it.each(['{broken', '{}', '[]'])('resolves configured app IDs with an unavailable name cache: %s', async cache => {
      const original = vi.mocked(readFileSync).getMockImplementation()!;
      vi.mocked(readFileSync).mockImplementation(((path: any, ...rest: any[]) =>
        typeof path === 'string' && path.includes('bots-info.json') ? cache : original(path, ...rest)) as any);
      try {
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g Project --agents app-2'), makeDeps(), LARK_APP_ID);
        expect(mockedCreate.mock.calls[0][0].larkAppIds).toEqual(['app-1', 'app-2']);
      } finally { vi.mocked(readFileSync).mockImplementation(original); }
    });

    it('invites a configured app ID before it has appeared in the probe cache', async () => {
      vi.mocked(loadBotConfigs).mockReturnValueOnce([{ larkAppId: 'app-1' }, { larkAppId: 'app-new' }] as any);
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g Project --agents app-new'), makeDeps(), LARK_APP_ID);
      expect(mockedCreate.mock.calls[0][0].larkAppIds).toEqual(['app-1', 'app-new']);
    });

    it('rejects unresolved configured agents before creating any group', async () => {
      const deps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g Project --agents Missing'), deps, LARK_APP_ID);
      expect(mockedCreate).not.toHaveBeenCalled();
      expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('Missing');
    });

    it('creates a solo group (creator only) when no bots are @-mentioned', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/group', ROOT_ID, makeLarkMessage('/group My Project'), deps, LARK_APP_ID);

      expect(mockedCreate).toHaveBeenCalledTimes(1);
      const opts = mockedCreate.mock.calls[0][0];
      expect(opts.larkAppIds).toEqual([LARK_APP_ID]);
      expect(opts.name).toBe('My Project');
      expect(opts.transferOwnerTo).toBe('ou_sender');

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('My Project');
      expect(reply).toContain('oc_new_group');
    });

    it('applies the configured global prefix to /group and reports the final name', async () => {
      vi.mocked(readGlobalConfig).mockReturnValue({ groupNamePrefix: '[AI] ' });
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/group', ROOT_ID, makeLarkMessage('/group My Project'), deps, LARK_APP_ID);

      expect(mockedCreate.mock.calls[0][0].name).toBe('[AI] My Project');
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('[AI] My Project');
    });

    it('applies the configured global prefix through the /g alias', async () => {
      vi.mocked(readGlobalConfig).mockReturnValue({ groupNamePrefix: 'AI讨论·' });
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g Project'), deps, LARK_APP_ID);

      expect(mockedCreate.mock.calls[0][0].name).toBe('AI讨论·Project');
    });

    it('does not duplicate a prefix already present in the requested name', async () => {
      vi.mocked(readGlobalConfig).mockReturnValue({ groupNamePrefix: 'AI讨论·' });
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/group', ROOT_ID, makeLarkMessage('/group AI讨论·Project'), deps, LARK_APP_ID);

      expect(mockedCreate.mock.calls[0][0].name).toBe('AI讨论·Project');
    });

    it('prefixes the existing timestamp fallback when /group has no name', async () => {
      vi.mocked(readGlobalConfig).mockReturnValue({ groupNamePrefix: 'AI讨论·' });
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/group', ROOT_ID, makeLarkMessage('/group'), deps, LARK_APP_ID);

      expect(mockedCreate.mock.calls[0][0].name).toMatch(/^AI讨论·新会话 \d{2}\/\d{2} \d{2}:\d{2}$/);
    });

    it('keeps the legacy UTF-16 limit without splitting emoji', async () => {
      vi.mocked(readGlobalConfig).mockReturnValue({ groupNamePrefix: 'AI讨论·' });
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/group', ROOT_ID, makeLarkMessage(`/group ${'😀'.repeat(60)}`), deps, LARK_APP_ID);

      const name = mockedCreate.mock.calls[0][0].name!;
      expect(name.length).toBeLessThanOrEqual(51);
      expect(name).toBe(`AI讨论·${'😀'.repeat(22)}…`);
      expect(name).not.toContain('\uFFFD');
    });

    it('/g without a name registers the placeholder for AI titling as soon as the chat exists', async () => {
      vi.mocked(readGlobalConfig).mockReturnValue({ groupNamePrefix: 'AI·' });
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g'), deps, LARK_APP_ID);

      const opts = mockedCreate.mock.calls[0][0];
      expect(opts.name).toMatch(/^AI·新会话 \d{2}\/\d{2} \d{2}:\d{2}$/);
      // Session-group logo by default, like the DM 专属群.
      expect(opts.customization).toEqual({ tag: undefined, avatar: 'logo', userOpenId: 'ou_sender' });
      // Registration rides the chat.create boundary, not the end of the call.
      expect(registerGroupAutoTitle).not.toHaveBeenCalled();
      opts.onChatCreated!('oc_new_group');
      expect(registerGroupAutoTitle).toHaveBeenCalledWith(LARK_APP_ID, 'oc_new_group', {
        placeholderName: opts.name, namePrefix: 'AI·', nameAvatar: undefined,
      }, expect.any(Promise));
      // The decoration gate settles once createGroupWithBots has returned.
      await expect(vi.mocked(registerGroupAutoTitle).mock.calls[0][3]).resolves.toBeUndefined();
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('自动更新');
    });

    it('/g with a name keeps it and does not register AI titling', async () => {
      const deps = makeDeps(makeDaemonSession());

      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 支付排障'), deps, LARK_APP_ID);

      const opts = mockedCreate.mock.calls[0][0];
      expect(opts.name).toBe('支付排障');
      expect(opts.customization?.avatar).toBe('logo');
      expect(opts.onChatCreated).toBeUndefined();
      expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).not.toContain('自动更新');
    });

    it('a configured name avatar is re-rendered after titling', async () => {
      vi.mocked(getBot).mockImplementation(((id: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, groupCreation: { avatar: 'name' } } };
      }) as any);

      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g'), makeDeps(), LARK_APP_ID);
      const opts = mockedCreate.mock.calls[0][0];
      expect(opts.customization?.avatar).toBe('name');
      opts.onChatCreated!('oc_new_group');
      expect(registerGroupAutoTitle).toHaveBeenCalledWith(LARK_APP_ID, 'oc_new_group', expect.objectContaining({ nameAvatar: true }), expect.any(Promise));
    });

    it('a CLI without a one-shot mode silently keeps the placeholder', async () => {
      vi.mocked(getBot).mockImplementation(((id: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, cliId: 'aiden' } };
      }) as any);
      const deps = makeDeps();

      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g'), deps, LARK_APP_ID);

      expect(mockedCreate.mock.calls[0][0].onChatCreated).toBeUndefined();
      expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).not.toContain('自动更新');
    });

    it('a sandboxed bot keeps the placeholder: the one-shot title would run outside its sandbox', async () => {
      vi.mocked(getBot).mockImplementation(((id: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, sandbox: true } };
      }) as any);
      const deps = makeDeps();

      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g'), deps, LARK_APP_ID);

      expect(mockedCreate.mock.calls[0][0].onChatCreated).toBeUndefined();
      expect(mockedCreate.mock.calls[0][0].customization?.avatar).toBe('logo');
    });

    describe('task mode (opt-in: --start / groupCreation.autoStart: true; --no-start overrides)', () => {
      const spawn = () => vi.mocked(spawnDashboardSession);
      const activate = () => vi.mocked(activateQueuedSession);
      const withAutoStart = (autoStart: boolean) => vi.mocked(getBot).mockImplementation(((id: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, groupCreation: { autoStart } } };
      }) as any);

      it('without opt-in, /g <text> keeps its released meaning: a plain named group, nothing admitted, started, forwarded or titled', async () => {
        const admitTaskPrompt = vi.fn(async () => true);
        const deps = { ...makeDeps(), admitTaskPrompt };
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 支付排障', { chatId: CHAT_ID, parentId: 'om_quote' }), deps, LARK_APP_ID);
        const opts = mockedCreate.mock.calls[0][0];
        expect(opts.name).toBe('支付排障');
        expect(opts.ensureBotCollaboration).toBeUndefined();
        expect(opts.onChatCreated).toBeUndefined();
        expect(admitTaskPrompt).not.toHaveBeenCalled();
        expect(spawn()).not.toHaveBeenCalled();
        expect(forwardMessage).not.toHaveBeenCalled();
        expect(scheduleGroupAutoTitle).not.toHaveBeenCalled();
        expect(vi.mocked(deps.sessionReply).mock.calls[0][1]).toContain('直接在新群里开聊');
      });

      it('autoStart: true names the chat from the task, starts this bot there with the source locators, and titles from the task', async () => {
        withAutoStart(true);
        vi.mocked(getChatName).mockResolvedValueOnce('Team');
        const deps = makeDeps();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 修复价格展示\n第二行细节', { chatId: CHAT_ID, threadId: 'omt_src' }), deps, LARK_APP_ID);

        const opts = mockedCreate.mock.calls[0][0];
        expect(opts.name).toBe('修复价格展示');
        expect(opts.deferUserInvites).toBe(true);
        expect(typeof opts.ensureBotCollaboration).toBe('function');
        expect(spawn()).toHaveBeenCalledTimes(1);
        const reserved = lastMadeActiveSessions?.get('oc_new_group::app-1');
        expect(reserved?.session.sessionId).toBe('sess-task');
        expect(activate()).toHaveBeenCalledTimes(1);
        expect(activate()).toHaveBeenCalledWith(reserved);
        const args = spawn().mock.calls[0][2];
        expect(args).toMatchObject({ larkAppId: LARK_APP_ID, chatId: 'oc_new_group', column: 'backlog', ownerOpenId: 'ou_sender' });
        for (const part of ['修复价格展示\n第二行细节', CHAT_ID, 'Team', 'msg_001', 'omt_src']) expect(args.content).toContain(part);
        expect(scheduleGroupAutoTitle).toHaveBeenCalledWith({ larkAppId: LARK_APP_ID, chatId: 'oc_new_group', userText: '修复价格展示\n第二行细节' });
        expect(forwardMessage).not.toHaveBeenCalled();
        const reply = vi.mocked(deps.sessionReply).mock.calls[0][1];
        expect(reply).toContain('任务群');
        expect(reply).not.toContain('直接在新群里开聊');
      });

      it('--start opts a single command in on a bot without autoStart', async () => {
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start 修复价格展示', { chatId: CHAT_ID }), makeDeps(), LARK_APP_ID);
        expect(mockedCreate.mock.calls[0][0].name).toBe('修复价格展示');
        expect(spawn()).toHaveBeenCalledTimes(1);
        expect(spawn().mock.calls[0][2].content).toContain('修复价格展示');
        expect(spawn().mock.calls[0][2].content).not.toContain('--start');
      });

      it('--no-start overrides autoStart: true and keeps a plain named group', async () => {
        withAutoStart(true);
        const deps = makeDeps();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --no-start 项目群', { parentId: 'om_quote' }), deps, LARK_APP_ID);
        expect(mockedCreate.mock.calls[0][0].name).toBe('项目群');
        expect(mockedCreate.mock.calls[0][0].ensureBotCollaboration).toBeUndefined();
        expect(spawn()).not.toHaveBeenCalled();
        expect(forwardMessage).not.toHaveBeenCalled();
        expect(vi.mocked(deps.sessionReply).mock.calls[0][1]).toContain('直接在新群里开聊');
      });

      it('a bare /g with no text and no quote stays a plain group titled from its first message', async () => {
        withAutoStart(true);
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g'), makeDeps(), LARK_APP_ID);
        expect(mockedCreate).toHaveBeenCalledTimes(1);
        expect(spawn()).not.toHaveBeenCalled();
        expect(scheduleGroupAutoTitle).not.toHaveBeenCalled();
      });

      it('a quoted message carries the task: it names the chat and is forwarded in', async () => {
        vi.mocked(getMessageDetail).mockResolvedValueOnce({ items: [{
          message_id: 'om_quote', msg_type: 'text', body: { content: JSON.stringify({ text: '线上告警排查' }) },
          sender: { id: 'ou_other', sender_type: 'user' }, create_time: '1',
        }] });
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start', { chatId: CHAT_ID, parentId: 'om_quote' }), makeDeps(), LARK_APP_ID);
        expect(mockedCreate.mock.calls[0][0].name).toBe('线上告警排查');
        expect(forwardMessage).toHaveBeenCalledWith(LARK_APP_ID, 'om_quote', 'oc_new_group');
        expect(spawn().mock.calls[0][2].content).toContain('om_quote');
      });

      it('admission resolves the complete quote plus command and quote attachment metadata once', async () => {
        const commandPost = JSON.stringify({ title: '', content: [[
          { tag: 'text', text: '/g --start' },
          { tag: 'file', file_key: 'file_command', file_name: 'command.pdf' },
        ]] });
        const quotedPost = JSON.stringify({ title: '', content: [[
          { tag: 'text', text: '机密任务' },
          { tag: 'file', file_key: 'file_quote', file_name: 'prod.env' },
        ]] });
        vi.mocked(getMessageDetail).mockResolvedValueOnce({ items: [{
          message_id: 'om_quote', msg_type: 'post', body: { content: quotedPost },
          sender: { id: 'ou_other', sender_type: 'user' }, create_time: '1',
        }] });
        let resolved: any;
        const admitTaskPrompt = vi.fn(async (input: any) => {
          resolved = await input.resolvePrompt();
          return true;
        });
        const deps = { ...makeDeps(), admitTaskPrompt };
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start', {
          chatId: CHAT_ID, parentId: 'om_quote', msgType: 'post', rawPostContent: commandPost,
        }), deps, LARK_APP_ID);

        expect(resolved).toEqual({
          promptContent: '机密任务[文件: prod.env]',
          promptAttachments: [{ type: 'file', name: 'command.pdf' }, { type: 'file', name: 'prod.env' }],
        });
        expect(getMessageDetail).toHaveBeenCalledTimes(1);
        expect(mockedCreate).toHaveBeenCalledTimes(1);
        expect(spawn()).toHaveBeenCalledTimes(1);
      });

      it('fails before group creation when the quote cannot be read', async () => {
        vi.mocked(getMessageDetail).mockRejectedValueOnce(new Error('denied'));
        const admitTaskPrompt = vi.fn(async (input: any) => {
          await input.resolvePrompt();
          return true;
        });
        const deps = { ...makeDeps(), admitTaskPrompt };
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start', {
          chatId: CHAT_ID, parentId: 'om_quote',
        }), deps, LARK_APP_ID);

        expect(mockedCreate).not.toHaveBeenCalled();
        expect(spawn()).not.toHaveBeenCalled();
        expect(scheduleGroupAutoTitle).not.toHaveBeenCalled();
        expect(vi.mocked(deps.sessionReply).mock.calls[0][1]).toContain('无法读取引用');
      });

      it('does not repeat forwarding or activation when the source receipt fails after startup', async () => {
        const deps = makeDeps();
        vi.mocked(deps.sessionReply).mockRejectedValue(new Error('source_reply_failed'));
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start 原任务', { msgType: 'image' }), deps, LARK_APP_ID);

        expect(vi.mocked(forwardMessage)).toHaveBeenCalledTimes(1);
        expect(activate()).toHaveBeenCalledTimes(1);
        // Interactive card attempt + plain-text fallback attempt; neither re-runs startup.
        expect(vi.mocked(deps.sessionReply)).toHaveBeenCalledTimes(2);
      });

      it('activates the same reserved session and reports setup failure after the chat exists', async () => {
        mockedCreate.mockImplementationOnce(async (opts: any) => {
          await opts.onChatCreated('oc_new_group');
          throw new Error('later_setup_failed');
        });
        const deps = makeDeps();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start 原任务'), deps, LARK_APP_ID);

        expect(spawn()).toHaveBeenCalledTimes(1);
        expect(activate()).toHaveBeenCalledTimes(1);
        const reply = vi.mocked(deps.sessionReply).mock.calls[0][1];
        expect(reply).toContain('原任务');
        expect(reply).toContain('later_setup_failed');
        expect(reply).toContain('原始任务均已保留');
        expect(reply).toContain('oc_new_group');
      });

      it('does not spawn a replacement when a different session generation wins during forwarding', async () => {
        vi.mocked(forwardMessage).mockImplementationOnce(async () => {
          lastMadeActiveSessions?.set('oc_new_group::app-1', {
            session: { sessionId: 'sess_other', queued: false, status: 'active' }, worker: null,
          } as any);
          return 'om_forwarded';
        });
        const deps = makeDeps();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start 原任务', { msgType: 'image' }), deps, LARK_APP_ID);

        expect(spawn()).toHaveBeenCalledTimes(1);
        expect(activate()).not.toHaveBeenCalled();
        expect(vi.mocked(deps.sessionReply).mock.calls[0][1]).toContain('session_exists');
      });

      it('reports automatic worktree setup without asking the user to pick a repository', async () => {
        activate().mockImplementationOnce(async (ds: any) => {
          ds.pendingRepo = true;
          ds.session.pendingRepoSetup = { mode: 'auto_worktree' };
          return { ok: true };
        });
        const deps = makeDeps();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start 自动建仓任务'), deps, LARK_APP_ID);

        const reply = vi.mocked(deps.sessionReply).mock.calls[0][1];
        expect(reply).toContain('自动创建 worktree');
        expect(reply).not.toContain('等你选择仓库');
      });

      it('keeps a bot-originated opening explicitly ownerless but preserves its creator', async () => {
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start delegated task', {
          senderType: 'app', senderId: 'ou_sender_bot', senderUnionId: 'on_sender_bot',
        }), makeDeps(), LARK_APP_ID);

        expect(spawn().mock.calls[0][2]).toMatchObject({
          ownerOpenId: null,
          creatorOpenId: 'ou_sender_bot',
          column: 'backlog',
        });
        expect(spawn().mock.calls[0][2].ownerUnionId).toBeUndefined();
      });

      it('inside a topic the root in parent_id is not a quote', async () => {
        withAutoStart(true);
        const deps = makeDeps();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g', { threadId: 'omt_1', rootId: 'om_root', parentId: 'om_root' }), deps, LARK_APP_ID);
        expect(spawn()).not.toHaveBeenCalled();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 任务', { threadId: 'omt_1', rootId: 'om_root', parentId: 'om_root' }), deps, LARK_APP_ID);
        expect(forwardMessage).not.toHaveBeenCalled();
        expect(spawn().mock.calls[0][2].content).not.toContain('引用：om_root');
      });

      it('a refused task (talk/gate/quota) creates nothing', async () => {
        const admitTaskPrompt = vi.fn(async () => false);
        const deps = { ...makeDeps(), admitTaskPrompt };
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start 任务'), deps, LARK_APP_ID);
        expect(admitTaskPrompt).toHaveBeenCalledWith(expect.objectContaining({ larkAppId: LARK_APP_ID, content: '任务' }));
        expect(mockedCreate).not.toHaveBeenCalled();
        expect(spawn()).not.toHaveBeenCalled();
      });

      it('keeps the chat and reports when the session cannot start', async () => {
        activate().mockResolvedValueOnce({ ok: false, error: 'session_exists' });
        vi.mocked(forwardMessage).mockRejectedValueOnce(new Error('denied'));
        const deps = makeDeps();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start 任务', { msgType: 'image' }), deps, LARK_APP_ID);
        const reply = vi.mocked(deps.sessionReply).mock.calls[0][1];
        expect(reply).toContain('session_exists');
        expect(reply).toContain('转发');
        expect(reply).toContain('oc_new_group');
      });
    });

    it('/g --avatar off keeps Feishu\'s default avatar', async () => {
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g Project --avatar off'), makeDeps(), LARK_APP_ID);
      expect(mockedCreate.mock.calls[0][0].customization).toBeUndefined();
    });

    it.each([false, true])('hides the /g directory in a group receipt (text fallback: %s)', async fallback => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      vi.mocked(existsSync).mockReturnValue(true);
      const deps = makeDeps();
      mockedCreate.mockImplementationOnce(async opts => {
        await opts.onChatCreated?.('oc_path_receipt');
        return { ok: true, chatId: 'oc_path_receipt', invalidBotIds: [], invalidUserIds: [] } as Awaited<ReturnType<typeof createGroupWithBots>>;
      });
      if (fallback) vi.mocked(deps.sessionReply).mockRejectedValueOnce(new Error('Card unavailable'));

      await handleCommand('/g', ROOT_ID, makeLarkMessage(`/g Project --dir "${receiptDir}"`, { chatType: 'group' }), deps, LARK_APP_ID);

      const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)!;
      expect(reply[2]).toBe(fallback ? undefined : 'interactive');
      expectReceiptPath(reply[1], true);
      expect(recordCreatedGroup).toHaveBeenCalledWith(expect.objectContaining({ workingDir: receiptDir }));
    });

    it('sends unified interactive result and error cards on /g, falling back to text if card send fails', async () => {
      const okDeps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 统一卡片'), okDeps, LARK_APP_ID);
      expect(vi.mocked(okDeps.sessionReply).mock.calls[0][2]).toBe('interactive');
      const okCard = JSON.parse(vi.mocked(okDeps.sessionReply).mock.calls[0][1] as string);
      expect(okCard.header.template).toBe('green');
      expect(okCard.header.title.content).toContain('统一卡片');

      const errDeps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --avatar bad 项目'), errDeps, LARK_APP_ID);
      expect(vi.mocked(errDeps.sessionReply).mock.calls[0][2]).toBe('interactive');
      const errCard = JSON.parse(vi.mocked(errDeps.sessionReply).mock.calls[0][1] as string);
      expect(errCard.header.template).toBe('red');

      const fbDeps = makeDeps();
      vi.mocked(fbDeps.sessionReply).mockRejectedValueOnce(new Error('card_send_failed'));
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 降级回执'), fbDeps, LARK_APP_ID);
      expect(vi.mocked(fbDeps.sessionReply)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(fbDeps.sessionReply).mock.calls[1][2]).toBeUndefined();
      expect(vi.mocked(fbDeps.sessionReply).mock.calls[1][1]).toContain('降级回执');
    });

    it('opens the interactive form card on --card or opt-in groupCreation.card: true, without breaking default bare /g', async () => {
      // Explicit --card opens the form card and prefills name.
      const explicitDeps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --card 预填群名'), explicitDeps, LARK_APP_ID);
      expect(mockedCreate).not.toHaveBeenCalled();
      expect(vi.mocked(explicitDeps.sessionReply).mock.calls[0][2]).toBe('interactive');
      const formCard = JSON.parse(vi.mocked(explicitDeps.sessionReply).mock.calls[0][1] as string);
      expect(formCard.header.template).toBe('blue');
      expect(JSON.stringify(formCard)).toContain('预填群名');

      // Opt-in groupCreation.card: true makes bare /g open the form card; --no-card or explicit name stays direct.
      vi.mocked(getBot).mockImplementation(((id: string) => {
        const bot = defaultGetBot(id);
        return { ...bot, config: { ...bot.config, groupCreation: { card: true } } };
      }) as any);
      const bareOptInDeps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g'), bareOptInDeps, LARK_APP_ID);
      expect(mockedCreate).not.toHaveBeenCalled();
      expect(JSON.parse(vi.mocked(bareOptInDeps.sessionReply).mock.calls[0][1] as string).header.template).toBe('blue');

      const skipCardDeps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --no-card'), skipCardDeps, LARK_APP_ID);
      expect(mockedCreate).toHaveBeenCalledTimes(1);

      const namedDeps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 直接建群'), namedDeps, LARK_APP_ID);
      expect(mockedCreate).toHaveBeenCalledTimes(2);

      // Explicit --card combined with an auto-starting task is rejected cleanly.
      const conflictDeps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --card --start 冲突任务'), conflictDeps, LARK_APP_ID);
      expect(mockedCreate).toHaveBeenCalledTimes(2);
      const conflictCard = JSON.parse(vi.mocked(conflictDeps.sessionReply).mock.calls[0][1] as string);
      expect(conflictCard.header.template).toBe('red');
      expect(conflictCard.elements[0].text.content).toContain('--card');
    });

    it('redacts the /g --card form prefill in a group while keeping callback values', async () => {
      onTestFinished(setHideLocalAddressesResolver(() => true));
      vi.mocked(existsSync).mockReturnValue(true);
      const secret = '/srv/work/Card Prefill SecretSuffix';
      const deps = makeDeps();
      await handleCommand('/g', ROOT_ID,
        makeLarkMessage(`/g 预填群 --dir "${secret}" --card`, { chatType: 'group' }), deps, LARK_APP_ID);
      const [, body, type] = vi.mocked(deps.sessionReply).mock.calls[0]!;
      expect(type).toBe('interactive');
      const card = JSON.parse(body as string);
      // Strip opaque callback value references; everything rendered/default must be clean.
      const rendered = JSON.stringify(card, (key, value) =>
        (key === 'value' || key === 'initial_option') ? undefined : value);
      expect(rendered).not.toContain(secret);
      expect(rendered).not.toContain('SecretSuffix');
      expect(rendered).toContain(t('card.local_address.internal_file', undefined, 'zh'));
      const formEl = card.elements.find((el: any) => el.tag === 'form');
      expect(formEl.elements.find((el: any) => el.name === 'group_dir').default_value).toBeUndefined();
    });

    it('P2-1: in primary coordination mode --card is refused with a downgrade card and creates no group', async () => {
      // Form state lives in one process's Map while primary delivers a card
      // callback to a random replica; fail closed instead of random "expired".
      vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
      try {
        const deps = makeDeps();
        await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --card 预填群名'), deps, LARK_APP_ID);
        expect(mockedCreate).not.toHaveBeenCalled();
        const reply = vi.mocked(deps.sessionReply).mock.calls[0]!;
        expect(reply[2]).toBe('interactive');
        const card = JSON.parse(reply[1] as string);
        expect(card.header.template).toBe('red');
        expect(card.elements[0].text.content).toContain('primary');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('binds --dir and creates a worktree for --branch, recording the created group directory', async () => {
      vi.mocked(existsSync).mockImplementation((p: any) => String(p) === '/home/testuser/my-repo' || String(p).includes('bots-info.json'));
      vi.mocked(statSync).mockImplementation((() => ({ isDirectory: () => true })) as any);
      vi.mocked(createRepoWorktree).mockResolvedValueOnce({
        path: '/home/testuser/my-repo-feat-x',
        branch: 'feat/x',
        baseRef: 'origin/master',
      });
      mockedCreate.mockImplementationOnce(async (opts: any) => {
        await opts.onChatCreated?.('oc_dir_group');
        return {
          ok: true,
          chatId: 'oc_dir_group',
          creator: opts.creatorLarkAppId,
          invalidBotIds: [],
          invalidUserIds: [],
          ownerTransferredTo: opts.transferOwnerTo ?? null,
          shareLink: 'https://applink.feishu.cn/oc_dir_group',
        } as any;
      });
      const deps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 项目群 --dir /home/testuser/my-repo --branch feat/x'), deps, LARK_APP_ID);

      expect(createRepoWorktree).toHaveBeenCalledWith('/home/testuser/my-repo', { branch: 'feat/x' });
      expect(recordCreatedGroup).toHaveBeenCalledWith(expect.objectContaining({
        chatId: 'oc_dir_group',
        creatorAppId: LARK_APP_ID,
        ownerOpenId: 'ou_sender',
        workingDir: '/home/testuser/my-repo-feat-x',
        repository: '/home/testuser/my-repo',
        branch: 'feat/x',
      }));
      const card = JSON.parse(vi.mocked(deps.sessionReply).mock.calls[0][1] as string);
      expect(card.header.template).toBe('green');
      expect(card.elements[0].text.content).toContain('/home/testuser/my-repo-feat-x');
      expect(card.elements[0].text.content).toContain('feat/x');

      // --branch without --dir fails before group creation.
      const missingDirDeps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 项目群 --branch feat/y'), missingDirDeps, LARK_APP_ID);
      expect(mockedCreate).toHaveBeenCalledTimes(1);
      expect(JSON.parse(vi.mocked(missingDirDeps.sessionReply).mock.calls[0][1] as string).header.template).toBe('red');
    });

    it.each([
      { kind: 'failure', enabled: true }, { kind: 'failure', enabled: false },
      { kind: 'binding hint', enabled: true }, { kind: 'binding hint', enabled: false },
      { kind: 'reservation failure', enabled: true }, { kind: 'reservation failure', enabled: false },
      { kind: 'invalid directory', enabled: true }, { kind: 'invalid directory', enabled: false },
      { kind: 'invalid prefill', enabled: true }, { kind: 'invalid prefill', enabled: false },
    ])('formats /g $kind in the card and text fallback with path privacy $enabled', async ({ kind, enabled }) => {
      onTestFinished(setHideLocalAddressesResolver(() => enabled));
      const link = 'https://example.test/oc_group';
      const task = kind === 'reservation failure';
      const failurePath = '/srv/work/Failed FailureSuffix';
      const lockPath = '/srv/config/Lock LockSuffix/created-groups.json.lock';
      const invalid = kind.startsWith('invalid');
      if (invalid) vi.mocked(existsSync).mockImplementation(path => String(path) !== receiptDir);
      if (kind === 'binding hint') vi.mocked(recordCreatedGroup).mockImplementationOnce(() => {
        throw new FileLockTimeoutError(lockPath, 42, 1000);
      });
      if (!invalid) mockedCreate.mockImplementationOnce(async opts => {
        if (kind === 'failure') throw Object.assign(new Error(`EACCES at ${failurePath}`), { path: failurePath });
        if (task) vi.mocked(spawnDashboardSession).mockResolvedValueOnce({ ok: false, error: `EACCES at ${receiptDir}` });
        await opts.onChatCreated?.('oc_group');
        return { ok: true, chatId: 'oc_group', invalidBotIds: [], invalidUserIds: [], shareLink: link } as Awaited<ReturnType<typeof createGroupWithBots>>;
      });
      const deps = makeDeps();
      vi.mocked(deps.sessionReply).mockRejectedValueOnce(new Error('Card unavailable'));
      const userText = 'My group /srv/keep-title';
      const flags = task ? ' --start' : kind === 'invalid prefill' ? ' --card' : '';
      await handleCommand('/g', ROOT_ID, makeLarkMessage(`/g${flags} ${userText} --dir "${receiptDir}"`, { chatType: 'group' }), deps, LARK_APP_ID);
      const path = kind === 'binding hint' ? lockPath : kind === 'failure' ? failurePath : receiptDir;
      expect(vi.mocked(deps.sessionReply).mock.calls).toHaveLength(2);
      for (const [, text] of vi.mocked(deps.sessionReply).mock.calls) {
        if (enabled) {
          expect(text).not.toContain(path);
          expect(text).not.toContain(path.split(' ')[1]);
          expect(text).toContain(t('card.local_address.internal_file', undefined, 'zh'));
        } else expect(text).toContain(path);
        if (kind === 'binding hint') {
          expect(text).toContain(link);
          expect(text).toContain(userText);
        }
      }
    });

    it('P2-5 plain /g --dir: a created-groups.json write failure keeps the green success card, chat link and binding hint', async () => {
      vi.mocked(existsSync).mockImplementation((p: any) => String(p) === '/home/testuser/bind-repo' || String(p).includes('bots-info.json'));
      vi.mocked(statSync).mockImplementation((() => ({ isDirectory: () => true })) as any);
      mockedCreate.mockImplementationOnce(async (opts: any) => {
        await opts.onChatCreated?.('oc_bind_fail');
        return {
          ok: true, chatId: 'oc_bind_fail', creator: opts.creatorLarkAppId,
          invalidBotIds: [], invalidUserIds: [], ownerTransferredTo: opts.transferOwnerTo ?? null,
          shareLink: 'https://applink.feishu.cn/oc_bind_fail',
        } as any;
      });
      vi.mocked(recordCreatedGroup).mockImplementationOnce(() => { throw new Error('review_disk_full'); });
      const deps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g 绑定群 --dir /home/testuser/bind-repo'), deps, LARK_APP_ID);

      expect(mockedCreate).toHaveBeenCalledTimes(1);
      const card = JSON.parse(vi.mocked(deps.sessionReply).mock.calls[0][1] as string);
      const text = JSON.stringify(card);
      expect(card.header.template).toBe('green');
      expect(text).toContain('oc_bind_fail');
      expect(text).toContain('review_disk_full');
    });

    it('P2-5 /g --start --dir: a binding write failure does not abort the task reservation and still returns a green card', async () => {
      vi.mocked(existsSync).mockImplementation((p: any) => String(p) === '/home/testuser/bind-repo' || String(p).includes('bots-info.json'));
      vi.mocked(statSync).mockImplementation((() => ({ isDirectory: () => true })) as any);
      vi.mocked(recordCreatedGroup).mockImplementationOnce(() => { throw new Error('review_disk_full_task'); });
      const deps = makeDeps();
      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --start 任务 --dir /home/testuser/bind-repo'), deps, LARK_APP_ID);

      // The task reservation still ran despite the binding failure.
      expect(spawnDashboardSession).toHaveBeenCalledTimes(1);
      const card = JSON.parse(vi.mocked(deps.sessionReply).mock.calls[0][1] as string);
      const text = JSON.stringify(card);
      expect(card.header.template).toBe('green');
      expect(text).toContain('review_disk_full_task');
    });

    it('passes /group --role-profile through and strips it from the group name', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/g', ROOT_ID, makeLarkMessage('/g --role-profile collab-main My Project'), deps, LARK_APP_ID);

      expect(mockedCreate).toHaveBeenCalledTimes(1);
      const opts = mockedCreate.mock.calls[0][0];
      expect(opts.name).toBe('My Project');
      expect(opts.roleProfileId).toBe('collab-main');
    });

    it('does NOT auto-post a repo-select card after creating the group', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/group', ROOT_ID, makeLarkMessage('/group X'), deps, LARK_APP_ID);

      // No interactive repo card pushed to the new group.
      expect(mockedSend).not.toHaveBeenCalled();
      // No chat-scope session registered for the new group.
      expect(deps.activeSessions.has(sessionKey('oc_new_group', LARK_APP_ID))).toBe(false);
    });

    it('runs with NO active session, reading the source chat from message.chatId', async () => {
      // The daemon runs /group through SESSIONLESS_DAEMON_COMMANDS — no
      // sessionStore record, so handleCommand sees no ds. Resolving the
      // @-mentioned bots needs the source chatId, which now rides on the
      // message instead of ds.chatId.
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      const deps = makeDeps(); // no ds — the sessionless path
      const msg = makeLarkMessage('/group @Codex 项目', {
        chatId: CHAT_ID,
        mentions: [
          { key: '@_user_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_user_2', name: 'Codex', openId: 'ou_codex' },
        ],
      });

      await handleCommand('/group', ROOT_ID, msg, deps, LARK_APP_ID);

      // Roster lookup used the chatId from the message, and the group was created.
      expect(mockedListBots).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
      expect(mockedCreate).toHaveBeenCalledTimes(1);
      expect(mockedCreate.mock.calls[0][0].larkAppIds).toEqual(['app-1', 'app-2']);
    });

    it('fails closed (no group) with bots mentioned but no chatId on message and no ds', async () => {
      const deps = makeDeps(); // no ds
      const msg = makeLarkMessage('/group @Codex 项目', {
        // chatId intentionally omitted
        mentions: [
          { key: '@_user_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_user_2', name: 'Codex', openId: 'ou_codex' },
        ],
      });

      await handleCommand('/group', ROOT_ID, msg, deps, LARK_APP_ID);

      expect(mockedCreate).not.toHaveBeenCalled();
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('无法解析');
    });

    it('invites every @-mentioned bot when the first mentioned bot is us', async () => {
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      const msg = makeLarkMessage('/group @Codex 项目讨论', {
        mentions: [
          { key: '@_user_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_user_2', name: 'Codex', openId: 'ou_codex' },
        ],
      });

      await handleCommand('/group', ROOT_ID, msg, deps, LARK_APP_ID);

      expect(mockedCreate).toHaveBeenCalledTimes(1);
      const opts = mockedCreate.mock.calls[0][0];
      expect(opts.larkAppIds).toEqual(['app-1', 'app-2']);
      // The @Codex token is stripped from the resolved group name.
      expect(opts.name).toBe('项目讨论');
    });

    it('defers silently when we are not the first mentioned bot', async () => {
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      // Codex is mentioned first → app-2 is the designated creator; app-1 (us) defers.
      const msg = makeLarkMessage('/group @Codex @Claude 项目', {
        mentions: [
          { key: '@_user_1', name: 'Codex', openId: 'ou_codex' },
          { key: '@_user_2', name: 'Claude', openId: 'ou_claude' },
        ],
      });

      await handleCommand('/group', ROOT_ID, msg, deps, LARK_APP_ID);

      expect(mockedCreate).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
      // Election uses the global bot-name registry + our own open_id — a
      // non-leader decides to defer without any chat-member lookup.
      expect(mockedListBots).not.toHaveBeenCalled();
    });

    it('defers in a per-bot daemon even when getAllBots() only knows itself (no split-brain)', async () => {
      // Faithful to production: the Codex process's in-memory registry has ONLY
      // Codex. The OLD getAllBots()-based election would make Codex self-elect as
      // "first known bot" and double-create. The fix reads the global bot-name
      // registry (bots-info.json), so Codex still defers to the first @-mentioned
      // bot (Claude).
      vi.mocked(getAllBots).mockReturnValueOnce([
        { botName: 'Codex', config: { larkAppId: 'app-2', larkAppSecret: 's', cliId: 'codex', workingDir: '~' } },
      ] as unknown as ReturnType<typeof getAllBots>);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      const msg = makeLarkMessage('/group @Claude @Codex 项目', {
        mentions: [
          { key: '@_user_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_user_2', name: 'Codex', openId: 'ou_codex' },
        ],
      });

      // Handled by the app-2 (Codex) daemon process.
      await handleCommand('/group', ROOT_ID, msg, deps, 'app-2');

      expect(mockedCreate).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
    });

    it('keeps the global bot election stable when malformed rows precede valid names', async () => {
      const original = vi.mocked(readFileSync).getMockImplementation()!;
      vi.mocked(readFileSync).mockImplementation(((path: any, ...rest: any[]) => (
        typeof path === 'string' && path.includes('bots-info.json')
          ? JSON.stringify([
            null,
            42,
            'x',
            { larkAppId: 'bad-number', botName: 42 },
            { larkAppId: 'bad-object', botName: {} },
            { larkAppId: 'bad-boolean', botName: true },
            ...BOTS_INFO.map(({ botName }) => ({ botName })),
          ])
          : original(path, ...rest)
      )) as any);
      try {
        const deps = makeDeps(makeDaemonSession());
        const msg = makeLarkMessage('/group @Claude @Codex 项目', {
          mentions: [
            { key: '@_user_1', name: 'Claude', openId: 'ou_claude' },
            { key: '@_user_2', name: 'Codex', openId: 'ou_codex' },
          ],
        });

        await handleCommand('/group', ROOT_ID, msg, deps, 'app-2');

        expect(mockedCreate).not.toHaveBeenCalled();
        expect(deps.sessionReply).not.toHaveBeenCalled();
      } finally {
        vi.mocked(readFileSync).mockImplementation(original);
      }
    });

    it('fails closed (no group) when an @-mentioned bot cannot be resolved to an app id', async () => {
      // We are the leader (Claude, first), but the chat-member roster is missing
      // Codex → must NOT create a group silently dropping an intended bot.
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
      ]);
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      const msg = makeLarkMessage('/group @Claude @Codex 项目', {
        mentions: [
          { key: '@_user_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_user_2', name: 'Codex', openId: 'ou_codex' },
        ],
      });

      await handleCommand('/group', ROOT_ID, msg, deps, LARK_APP_ID);

      expect(mockedCreate).not.toHaveBeenCalled();
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('无法解析');
    });

    it('fails closed (no group) when the global bot registry is empty (corrupt bots-info.json)', async () => {
      // Simulate a missing/corrupt bots-info.json → globalKnownBotNames() empty.
      vi.mocked(readFileSync).mockImplementationOnce((p: any) => {
        if (typeof p === 'string' && p.includes('bots-info.json')) return '[]';
        throw new Error('unexpected read');
      });
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);
      const msg = makeLarkMessage('/group @Codex 项目', {
        mentions: [
          { key: '@_user_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_user_2', name: 'Codex', openId: 'ou_codex' },
        ],
      });

      await handleCommand('/group', ROOT_ID, msg, deps, LARK_APP_ID);

      expect(mockedCreate).not.toHaveBeenCalled();
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('无法解析');
    });

    it('fails closed (no group) when bots are mentioned but the source chatId is unknown', async () => {
      const ds = makeDaemonSession({ chatId: undefined as unknown as string });
      const deps = makeDeps(ds);
      const msg = makeLarkMessage('/group @Codex 项目', {
        mentions: [
          { key: '@_user_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_user_2', name: 'Codex', openId: 'ou_codex' },
        ],
      });

      await handleCommand('/group', ROOT_ID, msg, deps, LARK_APP_ID);

      expect(mockedCreate).not.toHaveBeenCalled();
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('无法解析');
    });
  });

  // ─── /relay --create ────────────────────────────────────────────────────

  describe('/relay', () => {
    const mockedCreate = vi.mocked(createGroupWithBots);
    const mockedListBots = vi.mocked(listChatBotMembers);
    const mockedSend = vi.mocked(sendMessage);

    beforeEach(async () => {
      // Reset the cross-test stubs we manipulate here.
      const wp = await import('../src/core/worker-pool.js');
      vi.mocked(wp.transferSession).mockReset();
      vi.mocked(wp.transferSession).mockResolvedValue({ ok: true });
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReset();
      vi.mocked(dd.findOnlineDaemon).mockReturnValue(null);
    });

    it('renders the relay picker card when invoked without --create', async () => {
      // Existing session in the current chat (ds) — picker should NOT list it
      // (self-targeting is rejected by the cant_relay_same_chat filter).
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });

      // Other-chat session, same bot, same owner → should appear in picker.
      const otherDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other',
          chatId: 'oc_other',
          rootMessageId: 'om_other_root',
          title: 'other-thread task',
          ownerOpenId: 'ou_sender',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherDs);

      const { sendEphemeralCard } = await import('../src/im/lark/client.js');
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // Default-private picker: flat 普通群 (default 'chat' mode) now sends the
      // picker as an ephemeral card visible only to the invoker — NOT a visible
      // reply, NOT sessionReply. (Decoupled from privateCard; see the gate.)
      expect(vi.mocked(sendEphemeralCard)).toHaveBeenCalledTimes(1);
      const [ephAppId, ephChatId, ephOpenId, replyContent] = vi.mocked(sendEphemeralCard).mock.calls[0];
      expect(ephAppId).toBe(LARK_APP_ID);
      expect(ephChatId).toBe(CHAT_ID);
      expect(ephOpenId).toBe('ou_sender');
      expect(vi.mocked(replyMessage)).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
      const card = JSON.parse(replyContent as string);
      const containers = card.body.elements.filter((e: any) => e.tag === 'interactive_container');
      expect(containers).toHaveLength(1);
      const cb = containers[0].behaviors[0];
      expect(cb.type).toBe('callback');
      expect(cb.value.action).toBe('relay_select');
      expect(cb.value.session_id).toBe('sess-other');
      expect(cb.value.target_chat_id).toBe(CHAT_ID);
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    // Regression (申晗 live 反馈): /relay typed INSIDE a 话题 of a chat-mode
    // 普通群 rendered the picker at the chat TOP LEVEL — the command routed to
    // the chat-scope session (scratch, no turn state), so sessionReply's
    // fold-back had nothing to anchor on and fell through to sendMessage.
    // The card must instead reply_in_thread into the 话题 the user typed in
    // (= the thread target the routing already computed).
    it('picker card replies INTO the 话题 when /relay is typed inside a thread of a chat-mode group', async () => {
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }), scope: 'chat' });
      const otherDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other',
          chatId: 'oc_other',
          rootMessageId: 'om_other_root',
          title: 'other task',
          ownerOpenId: 'ou_sender',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherDs);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay', {
        rootId: 'om_topic_root_x',
        threadId: 'omt_thread_x',
      }), deps, LARK_APP_ID);

      const [, anchorMsgId, replyContent, msgType, inThread] = vi.mocked(replyMessage).mock.calls[0];
      expect(anchorMsgId).toBe('om_topic_root_x');
      expect(inThread).toBe(true);
      expect(msgType).toBe('interactive');
      expect(deps.sessionReply).not.toHaveBeenCalled();
      // The baked target matches where the card sits: the same 话题.
      const card = JSON.parse(replyContent as string);
      const containerValue = card.body.elements.find((e: any) => e.tag === 'interactive_container')?.behaviors?.[0]?.value;
      expect(containerValue?.target_scope).toBe('thread');
      expect(containerValue?.root_id).toBe('om_topic_root_x');
    });

    it('picker falls back to sessionReply when reply-at-invocation fails (thread-scope visible path)', async () => {
      // Thread-scope pickers stay on the VISIBLE in-thread reply (ephemeral has
      // no thread anchor). When that replyMessage refuses (e.g. the /relay
      // message was withdrawn mid-flight), we fall back to sessionReply.
      vi.mocked(replyMessage).mockRejectedValueOnce(new Error('message withdrawn'));
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }), scope: 'chat' });
      const deps = makeDeps(ds);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay', {
        rootId: 'om_topic_root_x',
        threadId: 'omt_thread_x',
      }), deps, LARK_APP_ID);

      const [, replyContent, msgType] = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0];
      expect(msgType).toBe('interactive');
      expect(JSON.parse(replyContent as string).schema).toBe('2.0');
    });

    it('picker excludes daemon-command scratch sessions (worker:null + no persisted CLI markers)', async () => {
      // Codex review caught: collectRelayPickerEntries only filtered same-
      // bot / non-current-chat / owner / adopt — NOT scratch placeholders.
      // A /help / unfinished /relay in some other chat would leave behind
      // a worker:null + no-cliId session at the operator's owner; that
      // scratch would surface in this picker as a valid pick, and
      // confirming it would migrate an empty shell into the current chat.
      // The fix: pickers filter via isRelayableRealSession too.
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const scratchDs: DaemonSession = {
        ...makeDaemonSession(),
        worker: null,
        hasHistory: false,
        session: makeSession({
          sessionId: 'sess-scratch',
          chatId: 'oc_other',
          rootMessageId: 'om_other_root',
          title: '/help',
          ownerOpenId: 'ou_sender',
          // No persisted CLI markers — never started a real worker.
          cliId: undefined,
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), scratchDs);

      const { sendEphemeralCard } = await import('../src/im/lark/client.js');
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // Default-private picker → ephemeral even when empty.
      const [, , , cardJson] = vi.mocked(sendEphemeralCard).mock.calls[0];
      const card = JSON.parse(cardJson as string);
      // Scratch must NOT show — picker empty (no interactive_containers).
      expect(card.body.elements.filter((e: any) => e.tag === 'interactive_container')).toHaveLength(0);
    });

    it('picker excludes adopt sessions (those wrapping a user-attached tmux)', async () => {
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      // Adopt session in another chat — should NOT appear in the picker.
      const adoptDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-adopt',
          chatId: 'oc_other',
          rootMessageId: 'om_other_root',
          title: 'adopted',
          ownerOpenId: 'ou_sender',
          adoptedFrom: { tmuxTarget: '0:2.0', originalCliPid: 12345, cwd: '/tmp' },
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), adoptDs);

      const { sendEphemeralCard } = await import('../src/im/lark/client.js');
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      const [, , , cardJson] = vi.mocked(sendEphemeralCard).mock.calls[0];
      const card = JSON.parse(cardJson as string);
      // No interactive containers rendered — picker is empty after filtering out the adopt session.
      expect(card.body.elements.filter((e: any) => e.tag === 'interactive_container')).toHaveLength(0);
    });

    it('renders the picker in a thread-mode DM with a thread-scope target seeded on the /relay message', async () => {
      // p2p detection is via ds.chatType (authoritative, no Lark API hit).
      // Thread mode is now the explicit DM opt-out (default is 'chat'): the
      // /relay message seeds a fresh DM 话题, so the baked target is thread-scope
      // anchored at the message id.
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => {
        const bot = defaultGetBot(id);
        (bot.config as any).p2pMode = 'thread';
        return bot;
      }) as any);
      const { getChatNameAndMode } = await import('../src/im/lark/client.js');
      const ds = makeDaemonSession({
        session: makeSession({ ownerOpenId: 'ou_sender', chatType: 'p2p' }),
        chatType: 'p2p',
      });
      const otherDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other',
          chatId: 'oc_other',
          rootMessageId: 'om_other_root',
          title: 'other task',
          ownerOpenId: 'ou_sender',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherDs);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // p2p must NOT hit the chat-mode API (its failure default 'group' would
      // misclassify the DM).
      expect(vi.mocked(getChatNameAndMode)).not.toHaveBeenCalled();
      // Thread-mode DM target seeds a 话题 on the /relay message — the card
      // replies in_thread there so the picker sits where the session lands.
      const [, anchorMsgId, replyContent, msgType, inThread] = vi.mocked(replyMessage).mock.calls[0];
      expect(anchorMsgId).toBe('msg_001');
      expect(inThread).toBe(true);
      expect(msgType).toBe('interactive');
      const card = JSON.parse(replyContent as string);
      const containerValue = card.body.elements.find((e: any) => e.tag === 'interactive_container')?.behaviors?.[0]?.value;
      expect(containerValue?.target_scope).toBe('thread');
      expect(containerValue?.root_id).toBe('msg_001');
      expect(containerValue?.target_chat_type).toBe('p2p');
    });

    it('renders the picker in a flat-mode DM (p2pMode chat) with a chat-scope target on the DM chatId', async () => {
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => {
        const bot = defaultGetBot(id);
        (bot.config as any).p2pMode = 'chat';
        return bot;
      }) as any);
      const ds = makeDaemonSession({
        session: makeSession({ ownerOpenId: 'ou_sender', chatType: 'p2p' }),
        chatType: 'p2p',
      });
      const otherDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other',
          chatId: 'oc_other',
          rootMessageId: 'om_other_root',
          title: 'other task',
          ownerOpenId: 'ou_sender',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherDs);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // Flat DM → quote-reply of the /relay message (top level, no thread).
      const [, anchorMsgId, replyContent, msgType, inThread] = vi.mocked(replyMessage).mock.calls[0];
      expect(anchorMsgId).toBe('msg_001');
      expect(inThread).toBe(false);
      expect(msgType).toBe('interactive');
      const card = JSON.parse(replyContent as string);
      const containerValue = card.body.elements.find((e: any) => e.tag === 'interactive_container')?.behaviors?.[0]?.value;
      expect(containerValue?.target_scope).toBe('chat');
      expect(containerValue?.root_id).toBe(CHAT_ID);
      expect(containerValue?.target_chat_type).toBe('p2p');
    });

    it('renders the picker in topic chats with a thread-scope target (no longer refused)', async () => {
      // Topic chats record chatType='group' locally — resolved via Lark API.
      // Force 'topic'; the picker must now RENDER and bake a thread-scope
      // target anchored at the /relay message id (a fresh 话题 seed).
      const { getChatNameAndMode } = await import('../src/im/lark/client.js');
      vi.mocked(getChatNameAndMode).mockResolvedValueOnce({ name: 'Topic Room', mode: 'topic' });

      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const deps = makeDeps(ds);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // 话题群 top-level → card seeds the 话题 on the /relay message itself.
      const [, anchorMsgId, replyContent, msgType, inThread] = vi.mocked(replyMessage).mock.calls[0];
      expect(anchorMsgId).toBe('msg_001');
      expect(inThread).toBe(true);
      expect(msgType).toBe('interactive');
      expect(String(replyContent)).not.toMatch(/话题群不支持|not supported in topic/);
      const card = JSON.parse(replyContent as string);
      const containerValue = card.body.elements.find((e: any) => e.tag === 'interactive_container')?.behaviors?.[0]?.value;
      expect(containerValue?.target_scope).toBe('thread');
      // 话题群 top-level → anchor = the /relay message id (makeLarkMessage → 'msg_001').
      expect(containerValue?.root_id).toBe('msg_001');
    });

    // ── privateCard picker gate (PR #654 + 首审/复审修复) ────────────────────
    // The picker exposes session title + source-chat name. When privateCard is
    // on, a FLAT 普通群 (chat-scope) sends it as an ephemeral card (visible to the
    // invoker only). But ephemeral has no thread anchor, so thread-scope targets
    // must NOT use it (see the gate comment in command-handler + the REGRESSION
    // in ephemeral-or-reply.test.ts). 申晗 (2026-07-29): 话题内公开可接受.

    // Helper: bot with privateCard on.
    const withPrivateCard = () => {
      vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => {
        const bot = defaultGetBot(id);
        (bot.config as any).privateCard = true;
        return bot;
      }) as any);
    };

    it('privateCard + flat 普通群 (chat-scope): sends the picker as an ephemeral card, NOT a visible reply', async () => {
      withPrivateCard();
      const { sendEphemeralCard } = await import('../src/im/lark/client.js');
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }), scope: 'chat' });
      const otherDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other', chatId: 'oc_other', rootMessageId: 'om_other_root',
          title: 'secret task', ownerOpenId: 'ou_sender',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherDs);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // Ephemeral send to the invoker in the current chat — never a visible reply.
      expect(vi.mocked(sendEphemeralCard)).toHaveBeenCalledTimes(1);
      const [appId, chatId, openId, cardJson] = vi.mocked(sendEphemeralCard).mock.calls[0];
      expect(appId).toBe(LARK_APP_ID);
      expect(chatId).toBe(CHAT_ID);
      expect(openId).toBe('ou_sender');
      expect(vi.mocked(replyMessage)).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
      // The ephemeral card carries visibility='private' baked into its buttons.
      const card = JSON.parse(cardJson as string);
      const containerValue = card.body.elements.find((e: any) => e.tag === 'interactive_container')?.behaviors?.[0]?.value;
      expect(containerValue?.visibility).toBe('private');
    });

    it('REGRESSION: privateCard + thread-scope (话题群) does NOT go ephemeral — stays a visible in-thread reply (public card)', async () => {
      // Ephemeral has no thread anchor: a 话题群 rejects with 18053 and a 话题
      // inside a 普通群 would leak the card to the group top level. So thread-
      // scope pickers must skip ephemeral entirely (guarded, not fallback).
      withPrivateCard();
      const { sendEphemeralCard, getChatNameAndMode } = await import('../src/im/lark/client.js');
      vi.mocked(getChatNameAndMode).mockResolvedValueOnce({ name: 'Topic Room', mode: 'topic' });
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const otherDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other', chatId: 'oc_other', rootMessageId: 'om_other_root',
          title: 'secret task', ownerOpenId: 'ou_sender',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherDs);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // Ephemeral must NOT be attempted for a thread-scope target.
      expect(vi.mocked(sendEphemeralCard)).not.toHaveBeenCalled();
      // Card goes out as a visible in-thread reply, and is PUBLIC (not private).
      const [, anchorMsgId, replyContent, msgType, inThread] = vi.mocked(replyMessage).mock.calls[0];
      expect(anchorMsgId).toBe('msg_001');
      expect(inThread).toBe(true);
      expect(msgType).toBe('interactive');
      const card = JSON.parse(replyContent as string);
      const containerValue = card.body.elements.find((e: any) => e.tag === 'interactive_container')?.behaviors?.[0]?.value;
      expect(containerValue?.target_scope).toBe('thread');
      expect(containerValue?.visibility).toBe('public');
    });

    it('privateCard + chat-scope: falls back to a visible reply when the ephemeral send fails (e.g. 18053)', async () => {
      withPrivateCard();
      const { sendEphemeralCard } = await import('../src/im/lark/client.js');
      vi.mocked(sendEphemeralCard).mockRejectedValueOnce(new Error('chat can not be thread (code: 18053)'));
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }), scope: 'chat' });
      const otherDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other', chatId: 'oc_other', rootMessageId: 'om_other_root',
          title: 'secret task', ownerOpenId: 'ou_sender',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherDs);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // Attempted ephemeral, then fell back to the visible reply with a PUBLIC card.
      expect(vi.mocked(sendEphemeralCard)).toHaveBeenCalledTimes(1);
      const [, , replyContent, msgType] = vi.mocked(replyMessage).mock.calls[0];
      expect(msgType).toBe('interactive');
      const card = JSON.parse(replyContent as string);
      const containerValue = card.body.elements.find((e: any) => e.tag === 'interactive_container')?.behaviors?.[0]?.value;
      expect(containerValue?.visibility).toBe('public');
    });

    it('privateCard OFF + flat 普通群 (chat-scope): picker STILL defaults to ephemeral (decoupled from privateCard)', async () => {
      // Default-private picker (孙晓雪 2026-08-16): the /relay picker leaks the
      // invoker's session list, has zero public benefit (invoker is always the
      // owner, buttons are owner-only), so it goes ephemeral in a flat 普通群
      // regardless of the privateCard config. privateCard now gates ONLY
      // /card & /close, no longer the picker.
      const { sendEphemeralCard } = await import('../src/im/lark/client.js');
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender', scope: 'chat' }), scope: 'chat' });
      const otherDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other', chatId: 'oc_other', rootMessageId: 'om_other_root',
          title: 'other task', ownerOpenId: 'ou_sender',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherDs);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      // Ephemeral send to the invoker even with privateCard OFF.
      expect(vi.mocked(sendEphemeralCard)).toHaveBeenCalledTimes(1);
      const [appId, chatId, openId, cardJson] = vi.mocked(sendEphemeralCard).mock.calls[0];
      expect(appId).toBe(LARK_APP_ID);
      expect(chatId).toBe(CHAT_ID);
      expect(openId).toBe('ou_sender');
      expect(vi.mocked(replyMessage)).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
      const card = JSON.parse(cardJson as string);
      const containerValue = card.body.elements.find((e: any) => e.tag === 'interactive_container')?.behaviors?.[0]?.value;
      expect(containerValue?.visibility).toBe('private');
    });

    it('picker refuses upfront when this chat already has an active session for the bot', async () => {
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      // Existing running session in the SAME chat (would collide on transfer).
      // Must be chat-scope — thread-scope sessions (e.g. /t force-topic) live
      // at a different sessionKey anchor and don't collide; the picker only
      // refuses on chat-scope collisions.
      const existing: DaemonSession = {
        ...makeDaemonSession({
          worker: { killed: false } as any,  // truthy → running session
          session: makeSession({ sessionId: 'existing-in-chat', title: 'PR review chat', ownerOpenId: 'ou_sender', scope: 'chat' }),
          scope: 'chat',
        }),
        chatId: CHAT_ID,
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_in_same_chat', LARK_APP_ID), existing);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      const reply = vi.mocked(replyMessage).mock.calls[0][2] as string;
      expect(reply).toContain('PR review chat');
      expect(reply).toContain('已经有一个活跃会话');
      // Picker card should NOT have been rendered.
      expect(reply).not.toContain('relay_pick_select');
    });

    // Regression: when /relay rides an EXISTING real session in the current
    // chat (daemon.ts:2034's existing-session DAEMON_COMMANDS path → handle-
    // Command's `ds` IS that session), the conflict scan must STILL flag it
    // as a conflict — even though `c === ds`. Earlier code excluded `ds` by
    // sessionId mismatch, which made this case pass the check and render an
    // empty/misleading picker (王皓 caught this in testing). The fix: drop
    // the sessionId exclusion; rely on `!!c.worker` to filter scratch alone.
    it('picker refuses even when ds itself IS the chat\'s only running session', async () => {
      const ds = makeDaemonSession({
        worker: { killed: false } as any,  // truthy → this IS a real running session
        // Chat-scope: thread-scope sessions don't trip the picker conflict
        // (different sessionKey anchor), only chat-scope ds is a real
        // collision target for an incoming chat-scope relay.
        session: makeSession({ sessionId: 'real-in-chat', title: 'live work', ownerOpenId: 'ou_sender', scope: 'chat' }),
        scope: 'chat',
      });
      // makeDeps registers ds at sessionKey(ROOT_ID, LARK_APP_ID); ds.chatId
      // === CHAT_ID === targetChatId by default, so the conflict scan must
      // see ds itself.
      const deps = makeDeps(ds);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      const reply = vi.mocked(replyMessage).mock.calls[0][2] as string;
      expect(reply).toContain('live work');
      expect(reply).toContain('已经有一个活跃会话');
      // Picker MUST NOT have rendered.
      expect(reply).not.toContain('relay_pick_select');
      expect(reply).not.toContain('选择要接力');
    });

    it('picker excludes sessions whose owner is not the operator', async () => {
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const otherUserDs: DaemonSession = {
        ...makeDaemonSession(),
        session: makeSession({
          sessionId: 'sess-other-user',
          chatId: 'oc_other',
          rootMessageId: 'om_other_root',
          ownerOpenId: 'ou_someone_else',
        }),
        chatId: 'oc_other',
      };
      const deps = makeDeps(ds);
      deps.activeSessions.set(sessionKey('om_other_root', LARK_APP_ID), otherUserDs);

      const { sendEphemeralCard } = await import('../src/im/lark/client.js');
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay'), deps, LARK_APP_ID);

      const [, , , cardJson] = vi.mocked(sendEphemeralCard).mock.calls[0];
      const card = JSON.parse(cardJson as string);
      // No interactive containers — empty picker (otherUser's session filtered out).
      expect(card.body.elements.filter((e: any) => e.tag === 'interactive_container')).toHaveLength(0);
    });

    it('rejects --create when not invoked inside an active session', async () => {
      // No ds → command was invoked in an empty thread.
      const deps = makeDeps(undefined);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create New Group @Codex', {
        mentions: [{ key: '@_1', name: 'Codex', openId: 'ou_codex' }],
      }), deps, LARK_APP_ID);

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('已有会话');
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    it('requires at least one @-mentioned bot', async () => {
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const deps = makeDeps(ds);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create Just a Name'), deps, LARK_APP_ID);

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('@ 至少一个机器人');
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    // ── p2p (私聊) solo --create ─────────────────────────────────────────────
    // DMs have no member roster, so @-ing a bot is impossible there — the
    // mention gate / leader election / roster resolve are all bypassed and the
    // bot itself is the sole participant. New group = user + this bot; the DM
    // session migrates over with no peer coordination.
    it('p2p --create: solo relay without mentions — group is user + this bot, session migrates', async () => {
      // The global prefix is deliberately scoped to /group; relay names must
      // remain untouched even when the setting is enabled.
      vi.mocked(readGlobalConfig).mockReturnValue({ groupNamePrefix: 'AI讨论·' });
      const ds = makeDaemonSession({
        session: makeSession({ ownerOpenId: 'ou_sender', chatType: 'p2p' }),
        chatType: 'p2p',
      });
      const deps = makeDeps(ds);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create 搬去群里'), deps, LARK_APP_ID);

      // Group created with ONLY this bot; ownership transferred to the sender.
      expect(mockedCreate).toHaveBeenCalledTimes(1);
      const opts = mockedCreate.mock.calls[0][0];
      expect(opts.larkAppIds).toEqual([LARK_APP_ID]);
      expect(opts.name).toBe('搬去群里');
      expect(opts.userOpenIds).toEqual(['ou_sender']);
      expect(opts.transferOwnerTo).toBe('ou_sender');

      // No roster lookup for a DM — listChatBotMembers fails on p2p chats.
      expect(mockedListBots).not.toHaveBeenCalled();

      // The DM session was transferred into the new chat (chat-scope group).
      const wp = await import('../src/core/worker-pool.js');
      expect(wp.transferSession).toHaveBeenCalledWith('sess-001', 'oc_new_group', 'oc_new_group', 'group', 'chat');

      // M1 lands in the new group and labels the source as 单聊 instead of
      // leaking the raw DM chatId.
      expect(mockedSend).toHaveBeenCalled();
      const [, m1ChatId, m1Text] = mockedSend.mock.calls[0];
      expect(m1ChatId).toBe('oc_new_group');
      expect(m1Text).toContain('单聊');
      expect(m1Text).not.toContain(CHAT_ID);

      // Source-side report carries the new group name.
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('搬去群里');
      expect(reply).toContain('Claude');
    });

    it('p2p --create: owner-only check still enforced', async () => {
      const ds = makeDaemonSession({
        session: makeSession({ ownerOpenId: 'ou_other_user', chatType: 'p2p' }),
        chatType: 'p2p',
      });
      const deps = makeDeps(ds);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G'), deps, LARK_APP_ID);

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('发起人');
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    it('rejects --create when sender is not the source session owner', async () => {
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_other_user' }) });
      const deps = makeDeps(ds);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G @Codex', {
        mentions: [{ key: '@_1', name: 'Claude', openId: 'ou_claude' }],
      }), deps, LARK_APP_ID);

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('发起人');
      expect(mockedCreate).not.toHaveBeenCalled();
    });

    it('defers silently when this bot is not the first @-mentioned bot', async () => {
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const deps = makeDeps(ds);
      // mentions[0] = Codex (app-2). We are app-1 (Claude) → stay silent.
      const msg = makeLarkMessage('/relay --create G @Codex @Claude', {
        mentions: [
          { key: '@_1', name: 'Codex', openId: 'ou_codex' },
          { key: '@_2', name: 'Claude', openId: 'ou_claude' },
        ],
      });

      await handleCommand('/relay', ROOT_ID, msg, deps, LARK_APP_ID);

      expect(mockedCreate).not.toHaveBeenCalled();
      expect(deps.sessionReply).not.toHaveBeenCalled();
    });

    it('happy path: leader builds group, sends M1, transfers self, coordinates peer', async () => {
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReturnValue({ larkAppId: 'app-2', ipcPort: 9999 });

      // Stub global fetch to simulate the peer's migrate-to-chat success.
      const fetchSpy = vi.fn(async () => new Response(
        JSON.stringify({ ok: true, sessionId: 'peer-sess-1' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
      vi.stubGlobal('fetch', fetchSpy);

      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const deps = makeDeps(ds);
      const msg = makeLarkMessage('/relay --create New Group @Claude @Codex', {
        mentions: [
          { key: '@_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_2', name: 'Codex',  openId: 'ou_codex' },
        ],
      });

      await handleCommand('/relay', ROOT_ID, msg, deps, LARK_APP_ID);

      // Group created with both bots, owner transferred to sender.
      expect(mockedCreate).toHaveBeenCalledTimes(1);
      const opts = mockedCreate.mock.calls[0][0];
      expect(opts.larkAppIds).toEqual(['app-1', 'app-2']);
      expect(opts.transferOwnerTo).toBe('ou_sender');

      // M1 announcement was sent to the new chat.
      expect(mockedSend).toHaveBeenCalled();
      expect(mockedSend.mock.calls[0][1]).toBe('oc_new_group');

      // Leader transferred its own session — targetRootMessageId is now a
      // placeholder (the newChatId) since M1 is posted AFTER all transfers
      // settle. The leader's session.rootMessageId is patched to the real
      // M1 id later, see the m1_final_all_ok / m1_final_partial flow.
      const wp = await import('../src/core/worker-pool.js');
      expect(wp.transferSession).toHaveBeenCalledWith('sess-001', 'oc_new_group', 'oc_new_group', 'group', 'chat');

      // Peer migrate-to-chat was POSTed exactly once.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0];
      expect(url).toMatch(/127\.0\.0\.1:9999\/api\/sessions\/migrate-to-chat$/);
      const body = JSON.parse((init as any).body);
      expect(body.targetChatId).toBe('oc_new_group');
      // Peers also get the placeholder; their session.rootMessageId stays as
      // the chatId (cosmetic — chat-scope routing doesn't use rootMessageId).
      expect(body.targetRootMessageId).toBe('oc_new_group');
      expect(body.requesterLarkAppId).toBe(LARK_APP_ID);
      expect(body.requestingUserOpenId).toBe('ou_sender');

      // Reply contains the new chat name and both bot statuses.
      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('New Group');
      expect(reply).toContain('Claude');
      expect(reply).toContain('Codex');

      vi.unstubAllGlobals();
    });

    it('reports peer as offline when its daemon is not registered', async () => {
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      // findOnlineDaemon default mock returns null → peer offline.
      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const deps = makeDeps(ds);

      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G @Claude @Codex', {
        mentions: [
          { key: '@_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_2', name: 'Codex',  openId: 'ou_codex' },
        ],
      }), deps, LARK_APP_ID);

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('Codex');
      expect(reply).toContain('守护进程离线');
    });

    // Regression: leader's transferSession overwrites ds.session.rootMessageId
    // to the new (M1) value. Reading sourceAnchor AFTER the leader transfer
    // would feed peers a stale anchor (M1), so they'd 404 in their own
    // registries. Make the mock simulate this overwrite to catch any future
    // refactor that re-introduces the bug.
    it('passes the ORIGINAL pre-transfer rootMessageId as sourceAnchor to peers (regression)', async () => {
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReturnValue({ larkAppId: 'app-2', ipcPort: 9999 });

      // Mock transferSession to actually mutate the session record like the
      // real implementation does — this is what makes the test fail under
      // the buggy code that reads sourceAnchor after the call.
      const wp = await import('../src/core/worker-pool.js');
      vi.mocked(wp.transferSession).mockImplementationOnce(async (sid, newChat, newRoot) => {
        // Look the session up in the registry (the only ds in this test) and
        // overwrite rootMessageId — that's the side effect the real
        // transferSession has at worker-pool.ts:723.
        for (const candidate of deps.activeSessions.values()) {
          if (candidate.session.sessionId === sid) {
            candidate.session.rootMessageId = newRoot;
            candidate.session.chatId = newChat;
            break;
          }
        }
        return { ok: true };
      });

      const fetchSpy = vi.fn(async () => new Response(
        JSON.stringify({ ok: true }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
      vi.stubGlobal('fetch', fetchSpy);

      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender', rootMessageId: ROOT_ID }) });
      const deps = makeDeps(ds);
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G @Claude @Codex', {
        mentions: [
          { key: '@_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_2', name: 'Codex',  openId: 'ou_codex' },
        ],
      }), deps, LARK_APP_ID);

      // sourceAnchor in the POST body MUST be the pre-transfer thread root,
      // not the placeholder rootMessageId (newChatId) that the leader
      // transferSession just wrote into ds.session.rootMessageId. Also not
      // the eventual M1 id ('card-msg-id') — peers need the ORIGINAL anchor
      // to find their own pre-transfer session.
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const body = JSON.parse((fetchSpy.mock.calls[0][1] as any).body);
      expect(body.sourceAnchor).toBe(ROOT_ID);
      expect(body.sourceAnchor).not.toBe('card-msg-id');
      expect(body.sourceAnchor).not.toBe('oc_new_group');

      vi.unstubAllGlobals();
    });

    it('aborts peer coordination when the leader transfer fails', async () => {
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      const wp = await import('../src/core/worker-pool.js');
      vi.mocked(wp.transferSession).mockResolvedValue({ ok: false, error: 'worker_busy' });

      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);

      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const deps = makeDeps(ds);
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G @Claude @Codex', {
        mentions: [
          { key: '@_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_2', name: 'Codex',  openId: 'ou_codex' },
        ],
      }), deps, LARK_APP_ID);

      // Peer fetch must NOT have happened — leader self-transfer failure aborts coordination.
      expect(fetchSpy).not.toHaveBeenCalled();
      // And M1 must NOT have been posted — no orphan "已接力" lie in the new chat.
      // The previous flow sent M1 first, then deleted it on failure (the
      // --create path didn't actually delete; the picker path did). The new
      // flow defers M1 entirely, so leader-failure means no M1 at all.
      expect(mockedSend).not.toHaveBeenCalled();

      const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(reply).toContain('worker_busy');

      vi.unstubAllGlobals();
    });

    it('empty-leader path: skips transferSession, closes scratch, still dispatches peers', async () => {
      // Regression for the "/relay --create in an unused chat creates an
      // empty placeholder transfer" bug. When the leader ds is the daemon-
      // command scratch (worker:null + hasHistory:false) we MUST NOT call
      // transferSession (would forkWorker against a non-existent tmux and
      // lie "已就绪" in the M1). Instead: close the scratch, bucket leader
      // as no_session, and continue to peers so they can still migrate
      // their own real sessions.
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReturnValue({ larkAppId: 'app-2', ipcPort: 9999 });

      const fetchSpy = vi.fn(async () => new Response(
        JSON.stringify({ ok: true }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
      vi.stubGlobal('fetch', fetchSpy);

      const wp = await import('../src/core/worker-pool.js');
      vi.mocked(wp.closeSession).mockClear();
      vi.mocked(wp.transferSession).mockClear();
      mockedSend.mockResolvedValue('final-m1-id' as any);

      // Empty leader (daemon-command scratch shape): no worker, no
      // persisted CLI markers (cliId / lastCliInput both unset).
      // hasHistory false too — though after this guard switched to the
      // persisted-marker predicate, hasHistory alone no longer matters
      // (it's what restoreActiveSessions flips to true on every restart
      // regardless of session kind, which is exactly the trap Codex
      // review caught — see isRelayableRealSession).
      const ds = makeDaemonSession({
        worker: null,
        hasHistory: false,
        session: makeSession({ ownerOpenId: 'ou_sender', cliId: undefined }),
      });
      const deps = makeDeps(ds);
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G @Claude @Codex', {
        mentions: [
          { key: '@_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_2', name: 'Codex',  openId: 'ou_codex' },
        ],
      }), deps, LARK_APP_ID);

      // transferSession NOT called for empty leader.
      expect(wp.transferSession).not.toHaveBeenCalled();
      // Scratch closed (empty leader hygiene).
      expect(wp.closeSession).toHaveBeenCalledWith(ds.session.sessionId);
      // Peer fetch DID happen (continuation past empty leader).
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      // M1 sent with partial template (peer success + leader in failed bucket).
      const m1Body = mockedSend.mock.calls[0][2] as string;
      expect(m1Body).toContain('Codex');           // peer in success
      expect(m1Body).toContain('Claude');          // leader in failed
      expect(m1Body).toMatch(/未能迁移|Failed to migrate/);

      vi.unstubAllGlobals();
    });

    it('all-fresh path: empty leader + offline peer → M1 uses all_fresh template', async () => {
      // Both leader is empty AND all peers couldn't migrate → no bot
      // actually brought a session in. Don't send a partial-M1 with an
      // empty success list (looks weird); use the dedicated all_fresh
      // template that frames the new group as a fresh start.
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      // Peer offline → outcome 'offline' lands in failed bucket.
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReturnValue(null);

      mockedSend.mockResolvedValue('final-m1-id' as any);

      const ds = makeDaemonSession({
        worker: null,
        hasHistory: false,
        session: makeSession({ ownerOpenId: 'ou_sender', cliId: undefined }),
      });
      const deps = makeDeps(ds);
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G @Claude @Codex', {
        mentions: [
          { key: '@_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_2', name: 'Codex',  openId: 'ou_codex' },
        ],
      }), deps, LARK_APP_ID);

      const m1Body = mockedSend.mock.calls[0][2] as string;
      // all_fresh template — no "已就绪" (success list line), no "未能迁移"
      // (failed list line), instead "新群已建好" / "New group created".
      expect(m1Body).toMatch(/新群已建好|New group created/);
      expect(m1Body).not.toMatch(/已就绪：|Ready:/);
    });

    it('posts the final M1 AFTER transfers settle, with success-only template when all migrated', async () => {
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReturnValue({ larkAppId: 'app-2', ipcPort: 9999 });

      // Sequence: every Codex peer succeeds; leader succeeds (default mock).
      const fetchSpy = vi.fn(async () => new Response(
        JSON.stringify({ ok: true }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ));
      vi.stubGlobal('fetch', fetchSpy);

      const wp = await import('../src/core/worker-pool.js');
      const sendInvocationOrders: number[] = [];
      const xferInvocationOrders: number[] = [];
      mockedSend.mockImplementation(async (...args: any[]) => {
        sendInvocationOrders.push(mockedSend.mock.invocationCallOrder.at(-1)!);
        return 'final-m1-id';
      });
      vi.mocked(wp.transferSession).mockImplementation(async (_id, chatId) => {
        xferInvocationOrders.push(vi.mocked(wp.transferSession).mock.invocationCallOrder.at(-1)!);
        ds.session.chatId = chatId;
        ds.session.projectRouteRevision = (ds.session.projectRouteRevision ?? 1) + 1;
        deps.activeSessions.set(sessionKey(chatId, LARK_APP_ID), ds);
        return { ok: true };
      });

      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const deps = makeDeps(ds);
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G @Claude @Codex', {
        mentions: [
          { key: '@_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_2', name: 'Codex',  openId: 'ou_codex' },
        ],
      }), deps, LARK_APP_ID);

      // Transfer fired before M1 (deferred-M1 contract).
      expect(xferInvocationOrders).toHaveLength(1);
      expect(sendInvocationOrders).toHaveLength(1);
      expect(xferInvocationOrders[0]).toBeLessThan(sendInvocationOrders[0]);

      // M1 body uses the all_ok template (both bots in successBots list,
      // no "未能迁移" / "Failed to migrate" section).
      const m1Body = mockedSend.mock.calls[0][2] as string;
      expect(m1Body).toContain('Claude');
      expect(m1Body).toContain('Codex');
      expect(m1Body).not.toMatch(/未能迁移|Failed to migrate/);

      // Leader's session.rootMessageId was patched from placeholder to final M1 id.
      expect(ds.session.rootMessageId).toBe('final-m1-id');

      vi.unstubAllGlobals();
    });

    it('posts the final M1 with partial template when some peers failed', async () => {
      mockedListBots.mockResolvedValueOnce([
        { larkAppId: 'app-1', openId: 'ou_claude', name: 'claude-code', displayName: 'Claude', source: 'configured' },
        { larkAppId: 'app-2', openId: 'ou_codex', name: 'codex', displayName: 'Codex', source: 'configured' },
      ]);
      // Peer (Codex) is offline → outcome 'offline' lands in failed bucket.
      const dd = await import('../src/utils/daemon-discovery.js');
      vi.mocked(dd.findOnlineDaemon).mockReturnValue(null);

      mockedSend.mockResolvedValue('final-m1-id' as any);

      const ds = makeDaemonSession({ session: makeSession({ ownerOpenId: 'ou_sender' }) });
      const deps = makeDeps(ds);
      await handleCommand('/relay', ROOT_ID, makeLarkMessage('/relay --create G @Claude @Codex', {
        mentions: [
          { key: '@_1', name: 'Claude', openId: 'ou_claude' },
          { key: '@_2', name: 'Codex',  openId: 'ou_codex' },
        ],
      }), deps, LARK_APP_ID);

      // M1 body uses the partial template — Codex in failed list, Claude in success.
      const m1Body = mockedSend.mock.calls[0][2] as string;
      expect(m1Body).toContain('Claude');
      expect(m1Body).toContain('Codex');
      expect(m1Body).toMatch(/未能迁移|Failed to migrate/);
      expect(m1Body).toMatch(/请在本群发 \/relay|Run \/relay in this chat/);
    });
  });

  // ─── Edge: larkAppId undefined ──────────────────────────────────────────

  describe('edge: larkAppId is undefined', () => {
    it('should treat session as undefined when larkAppId is not provided', async () => {
      // Even if activeSessions has entries, sessionKey requires larkAppId
      const ds = makeDaemonSession();
      const deps = makeDeps(ds);

      await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), deps, undefined);

      // ds lookup uses `undefined` for larkAppId, so ds is undefined
      const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
      expect(replyContent).toContain('没有活跃的会话');
    });
  });
});

// ─── Helpers unit tests ─────────────────────────────────────────────────────

describe('formatUptime (internal, tested indirectly via /status)', () => {
  it('should format seconds in status output', async () => {
    const ds = makeDaemonSession({
      worker: { killed: false } as any,
      spawnedAt: Date.now() - 5_000, // 5 seconds ago
      lastMessageAt: Date.now() - 2_000, // 2 seconds ago
    });
    const deps = makeDeps(ds);

    await handleCommand('/status', ROOT_ID, makeLarkMessage('/status'), deps, LARK_APP_ID);

    const replyContent = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    // Should contain "Xs" or "Xm" format
    expect(replyContent).toMatch(/Uptime: \d+s/);
    expect(replyContent).toMatch(/Last message: \d+s ago/);
  });
});

describe('/role subcommand routing', () => {
  beforeEach(() => vi.clearAllMocks());

  it('routes "/role team set <md>" to writeTeamRoleFile (team role, not chat role)', async () => {
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role team set 团队后端角色'), deps, LARK_APP_ID);
    expect(writeTeamRoleFile).toHaveBeenCalledWith(LARK_APP_ID, '团队后端角色');
  });

  it('routes "/role team delete" to deleteTeamRoleFile', async () => {
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role team delete'), deps, LARK_APP_ID);
    expect(deleteTeamRoleFile).toHaveBeenCalledWith(LARK_APP_ID);
  });

  it('routes "/role cap set <label>" to setBotCapability with sender as updatedBy', async () => {
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role cap set 后端排查能手'), deps, LARK_APP_ID);
    expect(setBotCapability).toHaveBeenCalledWith(config.session.dataDir, LARK_APP_ID, '后端排查能手', 'ou_sender');
  });

  it('routes "/role cap clear" to clearBotCapability', async () => {
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role cap clear'), deps, LARK_APP_ID);
    expect(clearBotCapability).toHaveBeenCalledWith(config.session.dataDir, LARK_APP_ID);
  });

  it('plain "/role" shows the EFFECTIVE role via resolveRole (chat override ＞ team)', async () => {
    (resolveRole as ReturnType<typeof vi.fn>).mockReturnValue({ content: 'TEAMROLE_MARKER', source: 'team' });
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role'), deps, LARK_APP_ID);
    expect(resolveRole).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('TEAMROLE_MARKER');
  });

  it('routes raw, mode-only and combined role commands while keeping set as a literal edit', async () => {
    vi.mocked(readRoleFileStrict).mockReturnValue({ kind: 'readable', content: 'GROUP_ONLY' });
    const deps = makeDeps(makeDaemonSession());
    for (const msg of [
      '/role raw', '/role set-mode append', '/role set-mode replace first\nsecond',
      '/role set-mode invalid', '/role set --mode append as text',
    ]) {
      await handleCommand('/role', ROOT_ID, makeLarkMessage(msg), deps, LARK_APP_ID);
    }
    expect(deps.sessionReply).toHaveBeenNthCalledWith(1, ROOT_ID, expect.stringContaining('GROUP_ONLY'), undefined, LARK_APP_ID);
    expect(writeRoleComposition).toHaveBeenCalledTimes(2);
    expect(writeRoleComposition).toHaveBeenNthCalledWith(1, LARK_APP_ID, CHAT_ID, 'append', undefined);
    expect(writeRoleComposition).toHaveBeenNthCalledWith(2, LARK_APP_ID, CHAT_ID, 'replace', 'first\nsecond');
    expect(writeRoleFile).toHaveBeenCalledTimes(1);
    expect(writeRoleFile).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, '--mode append as text');
  });

  it.each([
    ['/role set group text', true],
    ['/role set group text', false],
    ['/role set-mode append', true],
    ['/role set-mode replace', false],
    ['/role set-mode append group text', true],
    ['/role set-mode append group text', false],
  ] as const)('reports effective role truncation after a successful "%s" (truncated=%s)', async (command, effectiveTruncated) => {
    const modeOnlyOrCombined = command.startsWith('/role set-mode ');
    const write = modeOnlyOrCombined ? writeRoleComposition : writeRoleFile;
    vi.mocked(resolveRole).mockImplementationOnce(() => {
      expect(write).toHaveBeenCalledTimes(1);
      return {
        content: 'effective role', source: 'chat',
        compositionMode: command === '/role set-mode replace' ? 'replace' : 'append',
        effectiveTruncated,
      };
    });

    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage(command), deps, LARK_APP_ID);
    expect(resolveRole).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
    expect(deps.sessionReply).toHaveBeenCalledTimes(1);
    const [, reply] = vi.mocked(deps.sessionReply).mock.calls[0];
    expect(reply.includes(t('role.effective_truncated', undefined, 'zh'))).toBe(effectiveTruncated);
  });

  it.each([
    ['/role set', (big: string) => `/role set ${big}`],
    ['/role set-mode replace', (big: string) => `/role set-mode replace ${big}`],
  ] as const)('warns about the chat-body cap for oversized %s even when combined truncation is not reported', async (_label, buildCommand) => {
    // 20,000 CJK chars = 60,000 UTF-8 bytes > the 32 KiB cap; the write path
    // truncates the body, but resolveRole only flags combined overflow.
    const big = '字'.repeat(20_000);
    vi.mocked(resolveRole).mockImplementationOnce(() => ({
      content: 'effective role', source: 'chat', compositionMode: 'replace', effectiveTruncated: false,
    }));
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage(buildCommand(big)), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledTimes(1);
    const [, reply] = vi.mocked(deps.sessionReply).mock.calls[0];
    expect(reply).toContain(t('role.content_truncated', { max: MAX_ROLE_BYTES }, 'zh'));
    expect(reply).not.toContain(t('role.effective_truncated', undefined, 'zh'));
  });

  it('does not add the body-cap notice for an in-limit /role set', async () => {
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role set 短正文'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledTimes(1);
    const [, reply] = vi.mocked(deps.sessionReply).mock.calls[0];
    expect(reply).not.toContain(t('role.content_truncated', { max: MAX_ROLE_BYTES }, 'zh'));
  });

  it('does not apply a non-empty profile when the target role cannot be read, even with force', async () => {
    vi.mocked(readRoleProfileEntry).mockReturnValue('PROFILE_ROLE');
    vi.mocked(readRoleFileStrict).mockReturnValue({ kind: 'read-error', error: 'EISDIR' });
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role profile apply p --force'), deps, LARK_APP_ID);
    expect(writeRoleComposition).not.toHaveBeenCalled();
  });

  it('routes "/role profile list" through role-profile-store and marks this bot status', async () => {
    vi.mocked(listRoleProfiles).mockReturnValue([{ profileId: 'collab-main', entryCount: 2, updatedAt: null }]);
    vi.mocked(readRoleProfileEntry).mockReturnValue('profile role');
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role profile list'), deps, LARK_APP_ID);
    expect(listRoleProfiles).toHaveBeenCalledWith(config.session.dataDir);
    expect(readRoleProfileEntry).toHaveBeenCalledWith(config.session.dataDir, 'collab-main', LARK_APP_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('collab-main');
    expect(reply).toContain('已配置');
  });

  it('routes "/role profile save <profile>" from the effective role', async () => {
    vi.mocked(resolveRole).mockReturnValue({ content: 'EFFECTIVE_ROLE', source: 'chat', compositionMode: 'append', effectiveTruncated: false });
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role profile save collab-main'), deps, LARK_APP_ID);
    expect(resolveRole).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
    expect(writeRoleProfileEntry).toHaveBeenCalledWith(config.session.dataDir, 'collab-main', LARK_APP_ID, 'EFFECTIVE_ROLE');
  });

  it('routes "/role profile apply <profile>" to write this chat role in replace mode when empty', async () => {
    vi.mocked(readRoleProfileEntry).mockReturnValue('PROFILE_ROLE');
    vi.mocked(readRoleFileStrict).mockReturnValue({ kind: 'missing' });
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role profile apply collab-main'), deps, LARK_APP_ID);
    expect(readRoleProfileEntry).toHaveBeenCalledWith(config.session.dataDir, 'collab-main', LARK_APP_ID);
    expect(readRoleFileStrict).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
    expect(writeRoleComposition).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, 'replace', 'PROFILE_ROLE');
  });

  it('refuses "/role profile apply <profile>" when chat role exists without --force', async () => {
    vi.mocked(readRoleProfileEntry).mockReturnValue('PROFILE_ROLE');
    vi.mocked(readRoleFileStrict).mockReturnValue({ kind: 'readable', content: 'EXISTING_CHAT_ROLE' });
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role profile apply collab-main'), deps, LARK_APP_ID);
    expect(writeRoleComposition).not.toHaveBeenCalled();
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('--force');
  });

  it('allows "/role profile apply <profile> --force" to overwrite chat role', async () => {
    vi.mocked(readRoleProfileEntry).mockReturnValue('PROFILE_ROLE');
    vi.mocked(readRoleFileStrict).mockReturnValue({ kind: 'readable', content: 'EXISTING_CHAT_ROLE' });
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role profile apply collab-main --force'), deps, LARK_APP_ID);
    expect(writeRoleComposition).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, 'replace', 'PROFILE_ROLE');
  });

  it('treats an empty role profile entry as clearing this chat role when forced', async () => {
    vi.mocked(readRoleProfileEntry).mockReturnValue('');
    vi.mocked(resolveRoleFile).mockReturnValue('EXISTING_CHAT_ROLE');
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role profile apply collab-main --force'), deps, LARK_APP_ID);
    expect(deleteRoleFile).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID);
    expect(writeRoleFile).not.toHaveBeenCalled();
  });

  it('refuses an empty entry with a clear-specific message (not overwrite) when no --force', async () => {
    vi.mocked(readRoleProfileEntry).mockReturnValue('');
    vi.mocked(resolveRoleFile).mockReturnValue('EXISTING_CHAT_ROLE');
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/role profile apply collab-main'), deps, LARK_APP_ID);
    expect(deleteRoleFile).not.toHaveBeenCalled();
    expect(writeRoleFile).not.toHaveBeenCalled();
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('--force');
    expect(reply).toContain('清除'); // clear-intent wording, not the overwrite ('覆盖') message
  });
});

describe('/card — operator / canOperate gate', () => {
  const CHAT_ID = 'oc_chat_1';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(canOperate).mockReturnValue(true);
    vi.mocked(setCardMode).mockResolvedValue({ ok: true } as any);
    vi.mocked(setChatStreamingCardPin).mockResolvedValue({ ok: true, changed: true } as any);
  });

  it.each([
    { frozen: 'grok', stale: 'opencode', mode: 'unified', managed: true },
    { frozen: 'traex', stale: 'opencode', mode: 'unified', managed: true },
    { frozen: 'pi', stale: 'opencode', mode: 'unified', managed: true },
    { frozen: 'opencode', stale: 'traex', mode: 'unified', managed: false },
    { frozen: 'opencode', stale: 'pi', mode: 'unified', managed: false },
    { frozen: undefined, stale: 'traex', mode: 'unified', managed: true },
    { frozen: undefined, stale: 'pi', mode: 'unified', managed: true },
    { frozen: 'opencode', stale: 'grok', mode: 'unified', managed: false },
    { frozen: undefined, stale: 'grok', mode: 'unified', managed: true },
    { frozen: undefined, stale: undefined, mode: 'unified', managed: true },
    { frozen: 'grok', stale: 'grok', mode: 'legacy', managed: false },
  ] as const)('describes the effective reply mode for /card on and off: %j', async ({ frozen, stale, mode, managed }) => {
    vi.mocked(getBot).mockImplementation(((id: string = LARK_APP_ID) => ({
      config: { larkAppId: id, cliId: 'grok', replyCardMode: mode },
    })) as any);
    const ds = stale ? makeDaemonSession({ session: makeSession({ cliId: stale,
      cliLaunchSnapshot: frozen ? {
        version: 1, state: 'resolved', entryId: frozen, cliId: frozen, cliRuntime: null,
        cliPathOverride: null, wrapperCli: null, model: null, reasoningEffort: null, launchShell: null, startupCommands: [],
      } : undefined,
    }) }) : undefined;
    const deps = makeDeps(ds);
    for (const sub of ['on', 'off']) {
      await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', `/card ${sub}`, deps);
      expect(setCardMode).toHaveBeenLastCalledWith(LARK_APP_ID, CHAT_ID, sub === 'off');
      const reply = vi.mocked(deps.sessionReply).mock.calls.at(-1)![1];
      expect(reply.includes('动态答复卡')).toBe(managed);
      if (sub === 'off') expect(reply.includes('答案仍作为新消息发送')).toBe(!managed);
    }
  });

  it('rejects a non-operator (canOperate=false): operator_only notice, no mode change', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const deps = makeDeps();
    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_random', '/card off', deps);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('仅授权用户');
    expect(setCardMode).not.toHaveBeenCalled();
  });

  it('operator: /card off toggles the per-chat streaming card off', async () => {
    const deps = makeDeps();
    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/card off', deps);
    expect(setCardMode).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, true);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('已关闭');
  });

  it('open mode: a non-owner sender passes canOperate and /card on works', async () => {
    const deps = makeDeps();
    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_random', '/card on', deps);
    expect(setCardMode).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, false);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('已恢复');
  });

  it('Plan B: /card on a VC meeting-agent session gets the ordinary not-ready notice (no special-casing)', async () => {
    // Under Plan B a meeting agent is an ordinary chat-scope session, so /card
    // behaves exactly like any other session — postFreshStreamingCard no longer
    // structurally refuses it, and there is no meeting-receiver-specific reason.
    // When a post genuinely can't happen yet, the operator sees the same generic
    // not-ready text as every other session.
    vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
      botName: 'Claude',
      config: { larkAppId: id, larkAppSecret: 's', cliId: 'claude-code' as const, privateCard: false },
    })) as any);
    vi.mocked(postFreshStreamingCard).mockResolvedValue(false);
    const ds = makeDaemonSession({ session: makeSession({ vcMeetingReceiver: true }) });
    const deps = makeDeps(ds);
    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/card', deps);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('终端尚未就绪');
    expect(reply).not.toContain('会议接收会话');
  });

  it('operator: /card pin off updates the per-chat Pin opt-out without touching streamingCardForced or setCardMode', async () => {
    const ds = makeDaemonSession();
    ds.streamingCardForced = true;
    const deps = makeDeps(ds);

    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/card pin off', deps);

    expect(setChatStreamingCardPin).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, false);
    expect(setCardMode).not.toHaveBeenCalled();
    expect(ds.streamingCardForced).toBe(true);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('置顶');
  });

  it('operator: /card pin on works without a live session and does not touch setCardMode', async () => {
    const deps = makeDeps();

    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/card pin on', deps);

    expect(setChatStreamingCardPin).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, true);
    expect(setCardMode).not.toHaveBeenCalled();
  });

  it('operator: /card pin on under master-off removes the chat override but replies with the master-off hint', async () => {
    const deps = makeDeps();

    vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
      botName: 'Claude',
      config: {
        larkAppId: id,
        larkAppSecret: 's',
        cliId: 'claude-code' as const,
        pinStreamingCard: false,
        noPinStreamingCardChats: [CHAT_ID],
      },
    })) as any);

    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/card pin on', deps);

    expect(setChatStreamingCardPin).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, true);
    expect(setCardMode).not.toHaveBeenCalled();
    expect(((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1) ?? [])[1] as string).toContain('bot 级');
  });

  it('operator: /card pin status distinguishes master off, chat opt-out, and effective on', async () => {
    const deps = makeDeps();

    vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
      botName: 'Claude',
      config: { larkAppId: id, larkAppSecret: 's', cliId: 'claude-code' as const, pinStreamingCard: false },
    })) as any);
    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/card pin status', deps);
    expect(((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1) ?? [])[1] as string).toContain('bot 级');

    vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
      botName: 'Claude',
      config: { larkAppId: id, larkAppSecret: 's', cliId: 'claude-code' as const, pinStreamingCard: true, noPinStreamingCardChats: [CHAT_ID] },
    })) as any);
    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/card pin status', deps);
    expect(((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1) ?? [])[1] as string).toContain('当前群');

    vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
      botName: 'Claude',
      config: { larkAppId: id, larkAppSecret: 's', cliId: 'claude-code' as const, pinStreamingCard: true },
    })) as any);
    await handleCardCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/card pin status', deps);
    expect(((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1) ?? [])[1] as string).toContain('已开启');
  });
});

describe('/cot — thinking-process message switch (operator / canOperate)', () => {
  const CHAT_ID = 'oc_chat_1';
  const botWith = (config: Record<string, unknown>, resolvedAllowedUsers: string[] = ['ou_owner']) =>
    vi.mocked(getBot).mockImplementation(((id: string = 'app-1') => ({
      botName: 'Claude',
      resolvedAllowedUsers,
      config: { larkAppId: id, larkAppSecret: 's', cliId: 'claude-code' as const, ...config },
    })) as any);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(canOperate).mockReturnValue(true);
    vi.mocked(setCotMode).mockResolvedValue({ ok: true, changed: true } as any);
    botWith({ cotEnabled: true });
  });

  it('rejects a non-operator: operator_only notice, no mode change', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_random', '/cot off', deps);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('仅授权用户');
    expect(setCotMode).not.toHaveBeenCalled();
  });

  it('/cot off mutes the chat via setCotMode(off=true)', async () => {
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot off', deps);
    expect(setCotMode).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, true);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('已关闭');
  });

  it('/cot on restores the chat and confirms when the master switch is on', async () => {
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot on', deps);
    expect(setCotMode).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, false);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('已恢复');
    expect(reply).not.toContain('cotEnabled on');
  });

  it('/cot on hints at the master switch when cotEnabled is explicitly off', async () => {
    botWith({ cotEnabled: false });
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot on', deps);
    expect(setCotMode).toHaveBeenCalledWith(LARK_APP_ID, CHAT_ID, false);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('cotEnabled on');
  });

  it('/cot on with an untouched config (default ON) confirms without the master-switch hint', async () => {
    botWith({});
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot on', deps);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('已恢复');
    expect(reply).not.toContain('cotEnabled on');
  });

  it('/cot status reports on / chat-muted / master-off states', async () => {
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('开启中');

    botWith({ cotEnabled: true, noCotChats: [CHAT_ID] });
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot status', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[1][1]).toContain('本群已关闭');

    botWith({ cotEnabled: false });
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot status', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[2][1]).toContain('总开关未开');
    expect(setCotMode).not.toHaveBeenCalled();
  });

  it('unknown subcommand shows usage', async () => {
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot bogus', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('用法');
    expect(setCotMode).not.toHaveBeenCalled();
  });

  it('/cot status sees enabled unified native CoT even with in-card activity off', async () => {
    botWith({ cotEnabled: false, replyCardNativeCot: true, replyCardMode: 'unified' });
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot status', deps);
    const nativeStatus = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1];
    botWith({ cotEnabled: true, replyCardMode: 'unified' });
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot status', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls.at(-1)![1]).toBe(nativeStatus);
  });

  it('/cot show without a live session replies no_active_session', async () => {
    const deps = makeDeps();
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot show', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('没有活跃');
    expect(handleCotThinkingUpdate).not.toHaveBeenCalled();
  });

  it('/cot show mid-turn: forces the session and renders the cached thinking immediately', async () => {
    botWith({ cotEnabled: false }); // switches off — show overrides anyway
    const ds = makeDaemonSession();
    ds.lastThinkingUpdate = { entries: [{ kind: 'thinking', text: 'so far' }], turnId: 'om_turn9' };
    const deps = makeDeps(ds);
    // This legacy turn has no persisted reply card; the shared fs mock otherwise reports every path as present.
    vi.mocked(existsSync).mockReturnValueOnce(false);
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot show', deps);
    expect(ds.cotForced).toBe(true);
    expect(handleCotThinkingUpdate).toHaveBeenCalledWith(ds, expect.objectContaining({
      type: 'thinking_update',
      turnId: 'om_turn9',
      entries: [{ kind: 'thinking', text: 'so far' }],
    }));
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('已召唤');
  });

  it('/cot show while idle: arms the one-shot force for the next turn', async () => {
    const ds = makeDaemonSession();
    const deps = makeDeps(ds);
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot show', deps);
    expect(ds.cotForced).toBe(true);
    expect(handleCotThinkingUpdate).not.toHaveBeenCalled();
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('下个 turn');
  });

  it.each([false, true])('/cot show unified with native=%s preserves hidden results on disk', async native => {
    const fs = await import('node:fs');
    const realFs = await vi.importActual<typeof import('node:fs')>('node:fs');
    const { tmpdir } = await vi.importActual<typeof import('node:os')>('node:os');
    const { join } = await import('node:path');
    const { config } = await import('../src/config.js');
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const { updateTurnReplyCard, queueTurnReplyTools, flushTurnReplyTools } = await import('../src/core/turn-reply-card.js');
    const restore = (['existsSync', 'statSync', 'mkdirSync'] as const).map(key => {
      const mock = vi.mocked(fs[key]);
      const previous = mock.getMockImplementation();
      mock.mockImplementation(realFs[key] as any);
      return () => mock.mockImplementation(previous as any);
    });
    const dir = realFs.mkdtempSync(join(tmpdir(), 'cot-show-unified-'));
    const previousDir = config.session.dataDir;
    config.session.dataDir = dir;
    try {
      botWith({ cotEnabled: true, replyCardNativeCot: native, thinkingCardToolResult: false, replyCardMode: 'unified', usageDisplay: 'off' });
      const ds = makeDaemonSession();
      ds.currentTurnId = 'om_cot_hidden';
      ds.lastThinkingUpdate = { turnId: ds.currentTurnId, entries: [
        { kind: 'tool_call', id: 'read', name: 'Read', args: '{}', subject: 'README.md' },
        { kind: 'tool_result', id: 'read', result: 'HIDDEN_RESULT_BODY' },
      ] };
      const deps = makeDeps(ds);
      const send = vi.fn(async () => 'om_unified');
      await updateTurnReplyCard(ds, ds.currentTurnId, { kind: 'start' }, send);
      queueTurnReplyTools(ds, ds.lastThinkingUpdate, send, () => true);
      await flushTurnReplyTools(ds, ds.currentTurnId);
      const disk = () => new TurnReplyCardStore(dir).read({ larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, turnId: ds.currentTurnId! });
      expect(disk()?.tools).toHaveLength(1);
      expect(disk()?.tools[0]).not.toHaveProperty('result');
      await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot show', deps);
      expect(ds.cotForced).toBe(true);
      if (native) expect(handleCotThinkingUpdate).toHaveBeenCalledWith(ds, expect.objectContaining({ turnId: ds.currentTurnId }), 'unified', expect.any(Function));
      else expect(handleCotThinkingUpdate).not.toHaveBeenCalled();
      expect(disk()?.tools).toHaveLength(1);
      expect(disk()?.tools[0]).not.toHaveProperty('result');
    } finally {
      config.session.dataDir = previousDir;
      restore.forEach(reset => reset());
      realFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('/cot thinking off|on updates cotShowThinking for bot admins and /cot thinking reports status', async () => {
    vi.mocked(updateBotCardPrefs).mockResolvedValue({ ok: true } as any);
    const deps = makeDeps();

    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot thinking off', deps);
    expect(updateBotCardPrefs).toHaveBeenLastCalledWith(LARK_APP_ID, { cotShowThinking: false });
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('全群生效');

    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot thinking\ton', deps);
    expect(updateBotCardPrefs).toHaveBeenLastCalledWith(LARK_APP_ID, { cotShowThinking: true });
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[1][1]).toContain('显示');

    botWith({ cotEnabled: true, cotShowThinking: false });
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot thinking', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[2][1]).toContain('已隐藏');

    // /cot status appends a hint when internal thinking is hidden.
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot status', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[3][1]).toContain('隐藏');
  });

  it('/cot thinking on|off enforces the bot-admin gate (rejects non-admins and open-mode bots)', async () => {
    const deps = makeDeps();
    // Non-operator rejected before subcommand.
    vi.mocked(canOperate).mockReturnValue(false);
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_random', '/cot thinking off', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('仅授权用户');
    expect(updateBotCardPrefs).not.toHaveBeenCalled();

    // Operator who is not in resolvedAllowedUsers (e.g. open-mode bot or peer bot) is rejected on write.
    vi.mocked(canOperate).mockReturnValue(true);
    botWith({ cotEnabled: true }, []);
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot thinking off', deps);
    expect(updateBotCardPrefs).not.toHaveBeenCalled();

    botWith({ cotEnabled: true }, ['ou_other_admin']);
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot thinking off', deps);
    expect(updateBotCardPrefs).not.toHaveBeenCalled();
  });

  it('/cot show in legacy mode reports show_armed when handleCotThinkingUpdate suppresses a thinking-only cache', async () => {
    botWith({ cotEnabled: true, cotShowThinking: false });
    vi.mocked(handleCotThinkingUpdate).mockReturnValueOnce(false);
    const ds = makeDaemonSession();
    ds.lastThinkingUpdate = { entries: [{ kind: 'thinking', text: 'hidden' }], turnId: 'om_turn9' };
    const deps = makeDeps(ds);
    vi.mocked(existsSync).mockReturnValueOnce(false);
    await handleCotCommand(ROOT_ID, LARK_APP_ID, CHAT_ID, 'ou_owner', '/cot show', deps);
    expect((deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1]).toContain('下个 turn');
  });
});

describe('/term — operable terminal slash command (operator / canOperate)', () => {
  const ownerMsg = (over: Partial<LarkMessage> = {}) => makeLarkMessage('/term', { senderId: 'ou_owner', ...over });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getOwnerOpenId).mockReturnValue('ou_owner');
    vi.mocked(canOperate).mockReturnValue(true);
    vi.mocked(deliverWritableTerminalCardTo).mockResolvedValue('ephemeral');
  });

  it('rejects a non-operator (canOperate=false) and never delivers a card', async () => {
    vi.mocked(canOperate).mockReturnValue(false);
    const deps = makeDeps(makeDaemonSession({ workerPort: 41000, workerToken: 't' }));
    await handleCommand('/term', ROOT_ID, makeLarkMessage('/term', { senderId: 'ou_random' }), deps, LARK_APP_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('仅授权用户');
    expect(deliverWritableTerminalCardTo).not.toHaveBeenCalled();
  });

  it('open mode / operator: a non-owner sender passes canOperate and gets the card', async () => {
    // canOperate=true (open mode returns true for everyone) → delivery goes to the
    // actual sender, not a fixed owner.
    const ds = makeDaemonSession({ workerPort: 41000, workerToken: 'wtok' });
    const deps = makeDeps(ds);
    await handleCommand('/term', ROOT_ID, makeLarkMessage('/term', { senderId: 'ou_random' }), deps, LARK_APP_ID);
    expect(deliverWritableTerminalCardTo).toHaveBeenCalledWith(ds, 'ou_random');
  });

  it('rejects when senderOpenId is missing even if canOperate passes (needs a recipient)', async () => {
    const deps = makeDeps(makeDaemonSession({ workerPort: 41000, workerToken: 't' }));
    await handleCommand('/term', ROOT_ID, makeLarkMessage('/term', { senderId: undefined as any }), deps, LARK_APP_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('仅授权用户');
    expect(deliverWritableTerminalCardTo).not.toHaveBeenCalled();
  });

  it('owner with no active session gets the no-session notice (no delivery)', async () => {
    const deps = makeDeps(); // no session in the map
    await handleCommand('/term', ROOT_ID, ownerMsg(), deps, LARK_APP_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('没有活跃会话');
    expect(deliverWritableTerminalCardTo).not.toHaveBeenCalled();
  });

  it('owner with a live session: delivers to the owner; ephemeral needs no extra reply', async () => {
    vi.mocked(deliverWritableTerminalCardTo).mockResolvedValue('ephemeral');
    const ds = makeDaemonSession({ workerPort: 41000, workerToken: 'wtok' });
    const deps = makeDeps(ds);
    await handleCommand('/term', ROOT_ID, ownerMsg(), deps, LARK_APP_ID);
    expect(deliverWritableTerminalCardTo).toHaveBeenCalledWith(ds, 'ou_owner');
    // the visible-to-you card IS the response — no breadcrumb message
    expect(deps.sessionReply).not.toHaveBeenCalled();
  });

  it('DM fallback (topic/p2p) drops a visible breadcrumb pointing at the DM', async () => {
    vi.mocked(deliverWritableTerminalCardTo).mockResolvedValue('dm');
    const deps = makeDeps(makeDaemonSession({ workerPort: 41000, workerToken: 'wtok' }));
    await handleCommand('/term', ROOT_ID, ownerMsg(), deps, LARK_APP_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('私信');
  });

  it('terminal not ready → not-ready notice', async () => {
    vi.mocked(deliverWritableTerminalCardTo).mockResolvedValue('not_ready');
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/term', ROOT_ID, ownerMsg(), deps, LARK_APP_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('终端还没就绪');
  });

  it('backend without Web Terminal → unsupported notice', async () => {
    vi.mocked(deliverWritableTerminalCardTo).mockResolvedValue('unsupported');
    const deps = makeDeps(makeDaemonSession({ backendType: 'zmx' }));
    await handleCommand('/term', ROOT_ID, ownerMsg(), deps, LARK_APP_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('不提供 Web 终端');
  });

  it('delivery failure → failure notice', async () => {
    vi.mocked(deliverWritableTerminalCardTo).mockResolvedValue('failed');
    const deps = makeDeps(makeDaemonSession({ workerPort: 41000, workerToken: 'wtok' }));
    await handleCommand('/term', ROOT_ID, ownerMsg(), deps, LARK_APP_ID);
    const reply = (deps.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0][1] as string;
    expect(reply).toContain('发送失败');
  });
});

describe('Codex App /effort command', () => {
  it.each(['/effort ultra 检查输入投递', '/effort ultra\n检查输入投递'])('submits task text after the CLI effort receipt: %s', async content => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
    const deps = makeDeps(ds);
    const submit = vi.fn(async () => true);
    Object.assign(deps, { submitEffortTask: submit });
    const message = makeLarkMessage(content);
    await handleCommand('/effort', ROOT_ID, message, deps, LARK_APP_ID);
    expect(updateCodexCliEffort).toHaveBeenCalledWith(ds, 'ultra', undefined, expect.any(Function), { source: 'command', setBy: 'ou_sender' });
    expect(submit).toHaveBeenCalledWith(ds, message, '检查输入投递', undefined);
    expect(vi.mocked(updateCodexCliEffort).mock.invocationCallOrder.at(-1))
      .toBeLessThan(submit.mock.invocationCallOrder[0]);
  });

  it('does not submit the appended task when the effort switch is refused', async () => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
    const deps = makeDeps(ds);
    const submit = vi.fn(async () => true);
    Object.assign(deps, { submitEffortTask: submit });
    vi.mocked(updateCodexCliEffort).mockResolvedValueOnce({ status: 'unavailable', reason: 'cli_menu_unavailable' });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort ultra 检查输入投递'), deps, LARK_APP_ID);
    expect(updateCodexCliEffort).toHaveBeenCalledWith(ds, 'ultra', undefined, expect.any(Function), { source: 'command', setBy: 'ou_sender' });
    expect(submit).not.toHaveBeenCalled();
  });

  it('does not send task text into a replacement session after the switch receipt', async () => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
    const deps = makeDeps(ds);
    const submit = vi.fn(async () => true);
    Object.assign(deps, { submitEffortTask: submit });
    vi.mocked(updateCodexCliEffort).mockImplementationOnce(async () => {
      ds.session.workerGeneration = (ds.session.workerGeneration ?? 0) + 1;
      return { status: 'future_only', reason: 'cli_next_turn' };
    });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort ultra 检查输入投递'), deps, LARK_APP_ID);
    expect(submit).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenLastCalledWith(ROOT_ID,
      t('cmd.effort.task_not_submitted', { task: '检查输入投递' }), undefined, LARK_APP_ID, 'msg_001');
  });

  it('reports the original task if the accepted input path rejects delivery', async () => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
    const deps = makeDeps(ds);
    const submit = vi.fn(async () => false);
    Object.assign(deps, { submitEffortTask: submit });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort ultra 检查输入投递'), deps, LARK_APP_ID);
    expect(submit).toHaveBeenCalledOnce();
    expect(deps.sessionReply).toHaveBeenLastCalledWith(ROOT_ID,
      t('cmd.effort.task_not_submitted', { task: '检查输入投递' }), undefined, LARK_APP_ID, 'msg_001');
  });

  it('keeps task admission running when sending the settings reply fails', async () => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
    const deps = makeDeps(ds);
    const submit = vi.fn(async () => true);
    Object.assign(deps, { submitEffortTask: submit });
    vi.mocked(deps.sessionReply).mockRejectedValueOnce(new Error('reply unavailable'));
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort ultra 检查输入投递'), deps, LARK_APP_ID);
    expect(submit).toHaveBeenCalledOnce();
  });

  it('reports a task callback failure before acceptance', async () => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }) });
    const deps = makeDeps(ds);
    Object.assign(deps, { submitEffortTask: vi.fn(async () => { throw new Error('sender unavailable'); }) });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort ultra 检查输入投递'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenLastCalledWith(ROOT_ID,
      t('cmd.effort.task_not_submitted', { task: '检查输入投递' }), undefined, LARK_APP_ID, 'msg_001');
  });

  it('uses the CLI menu path and explicitly reports next-turn scope', async () => {
    vi.clearAllMocks();
    vi.mocked(canOperate).mockReturnValue(true);
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex' }), lastScreenStatus: 'working' });
    const deps = makeDeps(ds);
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort max'), deps, LARK_APP_ID);
    expect(updateCodexCliEffort).toHaveBeenCalledWith(ds, 'max', undefined, expect.any(Function), { source: 'command', setBy: 'ou_sender' });
    expect(updateCodexAppEffort).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID,
      t('cmd.effort.cli_next_turn', { effort: 'max', choices: '' }), undefined, LARK_APP_ID, 'msg_001');
    expect(sendWorkerSessionInput).not.toHaveBeenCalled();
    expect(requestSessionRestart).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(canOperate).mockReturnValue(true);
    vi.mocked(getBot).mockImplementation(defaultGetBot as typeof getBot);
    vi.mocked(updateCodexCliEffort).mockReset().mockResolvedValue({ status: 'future_only', reason: 'cli_next_turn' });
  });

  it.each(['applied', 'future_only', 'error', 'unavailable', 'invalid'] as const)('replies with the native %s result without creating business input', async status => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex-app' }), lastScreenStatus: 'working' });
    const deps = makeDeps(ds);
    vi.mocked(updateCodexAppEffort).mockResolvedValueOnce({ status, choices: ['low', 'high'] });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort HIGH'), deps, LARK_APP_ID);
    expect(updateCodexAppEffort).toHaveBeenCalledWith(ds, 'high', undefined, expect.any(Function), { source: 'command', setBy: 'ou_sender' });
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID,
      t(`cmd.effort.${status}`, { effort: 'high', choices: 'low, high' }), undefined, LARK_APP_ID, 'msg_001');
    expect(sendWorkerSessionInput).not.toHaveBeenCalled();
    expect(requestSessionRestart).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
  });

  it.each(['step_model_switching_disabled', 'target_unavailable'] as const)('explains future-only updates caused by %s', async reason => {
    const deps = makeDeps(makeDaemonSession({ session: makeSession({ cliId: 'codex-app' }) }));
    vi.mocked(updateCodexAppEffort).mockResolvedValueOnce({ status: 'future_only', reason });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort high'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID,
      t(`cmd.effort.${reason}`, { effort: 'high' }), undefined, LARK_APP_ID, 'msg_001');
    expect(sendWorkerSessionInput).not.toHaveBeenCalled();
    expect(requestSessionRestart).not.toHaveBeenCalled();
  });

  it.each([{ choices: [] }, { choices: undefined }])('omits the choices label when no levels are advertised ($choices)', async ({ choices }) => {
    const deps = makeDeps(makeDaemonSession({ session: makeSession({ cliId: 'codex-app' }) }));
    vi.mocked(updateCodexAppEffort).mockResolvedValueOnce({ status: 'invalid', choices });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort high'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID,
      t('cmd.effort.invalid_without_choices'), undefined, LARK_APP_ID, 'msg_001');
  });

  it.each(['/effort', '/effort invalid', '/effort ultracode'])('shows usage for %s', async text => {
    const deps = makeDeps(makeDaemonSession({ session: makeSession({ cliId: 'codex-app' }) }));
    await handleCommand('/effort', ROOT_ID, makeLarkMessage(text), deps, LARK_APP_ID);
    expect(updateCodexAppEffort).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, t('cmd.effort.usage'), undefined, LARK_APP_ID, 'msg_001');
  });

  it('routes /effort to updateAtomcodeEffort for atomcode sessions without restarting CLI', async () => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'atomcode' }), lastScreenStatus: 'idle' });
    const deps = makeDeps(ds);
    vi.mocked(updateAtomcodeEffort).mockResolvedValueOnce({ status: 'future_only', reason: 'cli_next_turn' });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort max'), deps, LARK_APP_ID);
    expect(updateAtomcodeEffort).toHaveBeenCalledWith(ds, 'max', undefined, expect.any(Function), { source: 'command', setBy: 'ou_sender' });
    expect(updateCodexAppEffort).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID,
      t('cmd.effort.cli_next_turn', { effort: 'max', choices: '' }), undefined, LARK_APP_ID, 'msg_001');
    expect(requestSessionRestart).not.toHaveBeenCalled();

    vi.mocked(updateAtomcodeEffort).mockResolvedValueOnce({ status: 'invalid', choices: ['high', 'max'] });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort low'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID,
      t('cmd.effort.invalid', { effort: 'low', choices: 'high, max' }), undefined, LARK_APP_ID, 'msg_001');

    vi.mocked(updateAtomcodeEffort).mockResolvedValueOnce({ status: 'unavailable' });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort high'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID,
      t('cmd.effort.atomcode_unavailable', { effort: 'high', choices: '' }), undefined, LARK_APP_ID, 'msg_001');

    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID,
      t('cmd.effort.atomcode_usage'), undefined, LARK_APP_ID, 'msg_001');

    // Pre-Turn-1 cliSessionId binding (undefined -> acp-turn1) must keep canApply() returning true.
    ds.session.cliSessionId = undefined;
    let canApplyResult: boolean | undefined;
    vi.mocked(updateAtomcodeEffort).mockImplementationOnce(async (target, _effort, _timeout, canApply) => {
      target.session.cliSessionId = 'acp-turn1';
      canApplyResult = canApply?.();
      return { status: 'future_only', reason: 'cli_next_turn' };
    });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort max'), deps, LARK_APP_ID);
    expect(canApplyResult).toBe(true);
  });

  it('routes Qoder /effort extra levels (auto|none|ultracode), cold-start nativeId binding, and confirmation replay cleanly', async () => {
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'qodercli', cliSessionId: 'qoder-sess-1', workerGeneration: 1 }), lastScreenStatus: 'idle' });
    const deps = makeDeps(ds);
    const submit = vi.fn(async () => true);
    Object.assign(deps, { submitEffortTask: submit });

    for (const effort of ['auto', 'none', 'ultracode'] as const) {
      vi.mocked(updateQoderEffort).mockResolvedValueOnce({ status: 'applied' });
      await handleCommand('/effort', ROOT_ID, makeLarkMessage(`/effort ${effort}\n检查任务`), deps, LARK_APP_ID);
      expect(updateQoderEffort).toHaveBeenLastCalledWith(
        ds,
        effort,
        undefined,
        expect.any(Function),
        { source: 'command', setBy: 'ou_sender' },
        expect.any(Function),
        true,
      );
      expect(submit).toHaveBeenLastCalledWith(ds, expect.objectContaining({ content: `/effort ${effort}\n检查任务` }), '检查任务', undefined);
    }

    // Qoder rejects Codex-only `ultra` with Qoder usage (including extra levels).
    vi.mocked(updateQoderEffort).mockClear();
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort ultra'), deps, LARK_APP_ID);
    expect(updateQoderEffort).not.toHaveBeenCalled();
    expect(deps.sessionReply).toHaveBeenLastCalledWith(ROOT_ID, t('cmd.effort.qoder_usage'), undefined, LARK_APP_ID, 'msg_001');
    const { QODER_REASONING_EFFORTS } = await import('../src/services/qoder-model-catalog.js');
    const qoderUsage = t('cmd.effort.qoder_usage');
    for (const effort of QODER_REASONING_EFFORTS) expect(qoderUsage).toContain(effort);

    // Cold-start nativeId === undefined binding during updateQoderEffort keeps canApply() returning true.
    ds.session.cliSessionId = undefined;
    let canApplyResult: boolean | undefined;
    vi.mocked(updateQoderEffort).mockImplementationOnce(async (target, _effort, _timeout, canApply) => {
      target.session.cliSessionId = 'qoder-cold-1';
      canApplyResult = canApply?.();
      return { status: 'applied' };
    });
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort none'), deps, LARK_APP_ID);
    expect(canApplyResult).toBe(true);

    // Confirmation replay for a Qoder extra-level task uses cmd.effort.cli_next_turn and keeps reconcile active.
    const replayMessage = makeLarkMessage('/effort none 复查结果', { messageId: 'msg_qoder_replay' });
    ds.session.cliSessionId = 'qoder-cold-1';
    ds.session.codexEffortTaskConfirmations = [{
      version: 1,
      messageId: replayMessage.messageId,
      inputHash: 'sha256:qoder-replay',
      effort: 'none',
      cliId: 'qodercli',
      nativeId: 'qoder-cold-1',
      workerGeneration: ds.workerGeneration,
      sessionWorkerGeneration: ds.session.workerGeneration,
    }];
    const replayDeps = {
      ...makeDeps(ds),
      submitEffortTask: vi.fn(async () => true),
      effortTaskReplay: {
        inputHash: 'sha256:qoder-replay',
        checkpoint: vi.fn(async () => {}),
        complete: vi.fn(),
        retry: vi.fn(),
      },
    };
    expect(await reconcileRetiredEffortTaskInput(ds, ROOT_ID, replayMessage, replayDeps, LARK_APP_ID)).toBe(false);
    vi.mocked(updateQoderEffort).mockClear();
    await handleCommand('/effort', ROOT_ID, replayMessage, replayDeps, LARK_APP_ID);
    expect(updateQoderEffort).not.toHaveBeenCalled();
    expect(replayDeps.sessionReply).toHaveBeenCalledWith(
      ROOT_ID,
      t('cmd.effort.cli_next_turn', { effort: 'none', choices: '' }),
      undefined,
      LARK_APP_ID,
      replayMessage.messageId,
    );
    expect(replayDeps.submitEffortTask).toHaveBeenCalledWith(ds, replayMessage, '复查结果', undefined);

    // Generation mismatch retires the Qoder extra-level task and surfaces the exact original task.
    ds.session.workerGeneration = (ds.session.workerGeneration ?? 1) + 1;
    expect(await reconcileRetiredEffortTaskInput(ds, ROOT_ID, replayMessage, replayDeps, LARK_APP_ID)).toBe(true);
    expect(replayDeps.sessionReply).toHaveBeenLastCalledWith(
      ROOT_ID,
      t('cmd.effort.task_not_submitted', { task: '复查结果' }),
    );
  });

  it('rechecks the configured model list after /modelpin awaits the reasoning catalogue', async () => {
    const catalogue = await import('../src/services/codex-bot-reasoning-catalog.js');
    const config = { ...defaultGetBot().config, cliId: 'codex', customModelsOnly: true, customModels: ['gateway/one'] };
    vi.mocked(getBot).mockImplementation(((id?: string) => ({ ...defaultGetBot(id), config })) as any);
    const ds = makeDaemonSession({ session: makeSession({ cliId: 'codex', backendType: 'tmux' }) });
    const deps = makeDeps(ds);
    const load = vi.spyOn(catalogue, 'loadSessionCodexReasoningCatalog').mockImplementationOnce(async () => {
      config.customModels = ['gateway/two'];
      return null;
    });
    try {
      await handleCommand('/modelpin', ROOT_ID, makeLarkMessage('/modelpin gateway/one high'), deps, LARK_APP_ID);
      expect(load).toHaveBeenCalledOnce();
      expect(writeSessionModelPin).not.toHaveBeenCalled();
      expect(ds.session.modelPin).toBeUndefined();
      expect(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]).toContain('customModels');
    } finally { load.mockRestore(); }
  });

  it('confirms /modelpin from the matching Codex App restart without another turn', async () => {
    vi.mocked(getBot).mockImplementation(((id?: string) => ({
      ...defaultGetBot(id), config: { ...defaultGetBot(id).config, cliId: 'codex-app' },
    })) as any);
    const ds = makeDaemonSession({
      worker: { killed: false, send: vi.fn() } as any, workerReady: true, cliReady: true, lastScreenStatus: 'idle',
      session: makeSession({ cliId: 'codex-app', backendType: 'pty', codexProfile: 'fixture' }),
      activeModel: 'old-model', activeReasoningEffort: 'high',
    });
    const deps = makeDeps(ds);
    await handleCommand('/modelpin', ROOT_ID, makeLarkMessage('/modelpin gpt-6.3-astra medium'), deps, LARK_APP_ID);
    const request = vi.mocked(requestSessionRestart).mock;
    const observer = request.calls.at(-1)![1];
    const attemptId = request.results.at(-1)!.value.attemptId;
    const replies = vi.mocked(deps.sessionReply).mock.calls;
    expect(replies).toHaveLength(1);
    ds.codexAppRestartRuntime = { attemptId, model: 'gpt-6.3-astra', reasoningEffort: 'medium' };
    await observer.notify('succeeded', attemptId);
    expect(replies).toHaveLength(2);
    expect(replies[1][1]).toContain('✅');
    expect(replies[1][1]).toContain('gpt-6.3-astra');
    expect(replies[1][1]).toContain('medium');
    await observer.notify('succeeded', 'unrelated');
    expect(replies).toHaveLength(2);
    ds.codexAppRestartRuntime = { attemptId, model: 'different-model', reasoningEffort: 'high' };
    await observer.notify('succeeded', attemptId);
    expect(replies.at(-1)![1]).toContain('⚠️');
    expect(replies.at(-1)![1]).toContain('different-model');
    expect(replies.at(-1)![1]).toContain('high');
    ds.workerReady = false;
    await observer.notify('succeeded', attemptId);
    ds.workerReady = true;
    const currentPin = ds.session.modelPin!;
    ds.session.modelPin = { ...currentPin, model: 'another' };
    await observer.notify('succeeded', attemptId);
    ds.session.modelPin = currentPin;
    deps.activeSessions.clear();
    await observer.notify('succeeded', attemptId);
    deps.activeSessions.set(sessionKey(ROOT_ID, LARK_APP_ID), ds);
    ds.session.modelPin = undefined;
    await observer.notify('failed', attemptId);
    await observer.notify('succeeded', attemptId);
    expect(replies).toHaveLength(3);
  });

  it('hot-switches AtomCode /modelpin live, rolls back on invalid, and falls back to restart on unavailable', async () => {
    vi.mocked(getBot).mockImplementation(((id?: string) => ({
      ...defaultGetBot(id),
      config: { ...defaultGetBot(id).config, cliId: 'atomcode' as const },
    })) as any);
    const worker = { killed: false, send: vi.fn() } as any;
    const ds = makeDaemonSession({
      worker,
      workerReady: true,
      cliReady: true,
      lastScreenStatus: 'idle',
      session: makeSession({
        cliId: 'atomcode',
        backendType: 'pty',
        cliLaunchSnapshot: { cliId: 'atomcode', model: 'AtomGit-qwen3.8-27b', reasoningEffort: 'high' } as any,
      }),
    });
    const deps = makeDeps(ds);

    // 1. Live hot-switch applied -> no restart
    vi.mocked(updateAtomcodeRuntimeConfig).mockResolvedValueOnce({ status: 'applied' });
    await handleCommand('/modelpin', ROOT_ID, makeLarkMessage('/modelpin AtomGit-glm5.3-flash high'), deps, LARK_APP_ID);
    expect(updateAtomcodeRuntimeConfig).toHaveBeenCalledWith(ds);
    expect(requestSessionRestart).not.toHaveBeenCalled();
    expect(ds.session.modelPin).toMatchObject({ model: 'AtomGit-glm5.3-flash', effort: 'high' });
    expect(String(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1])).toContain('已实时热切换生效（无需重启 CLI）');

    // 2. Invalid -> restores previous modelPin
    vi.mocked(updateAtomcodeRuntimeConfig).mockResolvedValueOnce({ status: 'invalid', choices: ['AtomGit-qwen3.8-27b', 'AtomGit-glm5.3-flash'] });
    await handleCommand('/modelpin', ROOT_ID, makeLarkMessage('/modelpin nonexistent-model max'), deps, LARK_APP_ID);
    expect(requestSessionRestart).not.toHaveBeenCalled();
    expect(ds.session.modelPin).toMatchObject({ model: 'AtomGit-glm5.3-flash', effort: 'high' });
    expect(String(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1])).toContain('已恢复原话题模型设置');

    // 3. Invalid after concurrent pin overwrite -> does NOT clobber newer pin
    const concurrentPin = { model: 'AtomGit-qwen3.8-27b', effort: 'max' as const, source: 'command' as const, setBy: 'ou_other', setAt: new Date().toISOString() };
    vi.mocked(updateAtomcodeRuntimeConfig).mockImplementationOnce(async (target) => {
      target.session.modelPin = concurrentPin;
      return { status: 'invalid', choices: ['AtomGit-qwen3.8-27b'] };
    });
    await handleCommand('/modelpin', ROOT_ID, makeLarkMessage('/modelpin stale-bad-model max'), deps, LARK_APP_ID);
    expect(ds.session.modelPin).toBe(concurrentPin);

    // 4. Unavailable -> falls back to requestSessionRestart
    vi.mocked(updateAtomcodeRuntimeConfig).mockResolvedValueOnce({ status: 'unavailable' });
    await handleCommand('/modelpin', ROOT_ID, makeLarkMessage('/modelpin AtomGit-qwen3.8-27b max'), deps, LARK_APP_ID);
    expect(requestSessionRestart).toHaveBeenCalledTimes(1);
  });

  it('AtomCode /modelpin invalid: rollback write failure is reported honestly and the rejected pin stays', async () => {
    // 复审 P2（PR #4273）：首次 pin 写入成功、ACP 判 invalid 后回滚写库抛错时，
    // 不得回复「已恢复原话题模型设置」；必须告知回滚失败、被拒配置仍保存。
    vi.mocked(getBot).mockImplementation(((id?: string) => ({
      ...defaultGetBot(id),
      config: { ...defaultGetBot(id).config, cliId: 'atomcode' as const },
    })) as any);
    const worker = { killed: false, send: vi.fn() } as any;
    const ds = makeDaemonSession({
      worker,
      workerReady: true,
      cliReady: true,
      lastScreenStatus: 'idle',
      session: makeSession({
        cliId: 'atomcode',
        backendType: 'pty',
        cliLaunchSnapshot: { cliId: 'atomcode', model: 'AtomGit-qwen3.8-27b', reasoningEffort: 'high' } as any,
      }),
    });
    const deps = makeDeps(ds);
    // 第一次 writeSessionModelPin（写入被拒新 pin）成功；第二次（回滚到 beforePin）存储失败。
    vi.mocked(writeSessionModelPin)
      .mockImplementationOnce((target: any, pin: any) => { target.session.modelPin = pin; return true; })
      .mockImplementationOnce(() => { throw new Error('SQLITE_READONLY'); });
    vi.mocked(updateAtomcodeRuntimeConfig).mockResolvedValueOnce({
      status: 'invalid', choices: ['AtomGit-qwen3.8-27b', 'AtomGit-glm5.3-flash'],
    });

    await handleCommand('/modelpin', ROOT_ID, makeLarkMessage('/modelpin rejected-model max'), deps, LARK_APP_ID);

    // 回滚失败后内存中仍是本次被拒的 pin（真实实现的写失败补偿同样回到被拒 pin）。
    expect(ds.session.modelPin).toMatchObject({ model: 'rejected-model', effort: 'max' });
    const reply = String(vi.mocked(deps.sessionReply).mock.calls.at(-1)?.[1]);
    expect(reply).toContain('回滚失败');
    expect(reply).not.toContain('已恢复原话题模型设置');
    expect(requestSessionRestart).not.toHaveBeenCalled();
  });

  it('rejects unauthorized callers and missing sessions', async () => {
    const deps = makeDeps(makeDaemonSession({ session: makeSession({ cliId: 'codex-app' }) }));
    vi.mocked(canOperate).mockReturnValueOnce(false);
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort high'), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, t('daemon.cmd_allowed_users_only', { cmd: '/effort' }), undefined, LARK_APP_ID, 'msg_001');
    const missing = makeDeps();
    await handleCommand('/effort', ROOT_ID, makeLarkMessage('/effort high'), missing, LARK_APP_ID);
    expect(missing.sessionReply).toHaveBeenCalledWith(ROOT_ID, t('cmd.no_active_session'), undefined, LARK_APP_ID, 'msg_001');
    expect(updateCodexAppEffort).not.toHaveBeenCalled();
  });
});

// ─── 守卫回复的统一出口（replyNoSession / replyTransferInProgress）────────────────
// handleCommand 里「没有活跃会话」「会话正在搬迁」的拒绝回复原先逐处手写，收口成
// 单点 helper 后，每个调用点的文案键、回复锚点与调用形态（rootId, text, undefined,
// larkAppId, turnId）都必须与原先一致。表驱动，一行一个命令。
describe('command guards — no-session / transfer-in-progress replies', () => {
  const sessionTexts = (deps: CommandHandlerDeps) =>
    vi.mocked(deps.sessionReply).mock.calls.map(c => c[1]);

  // [命令, 含参数的消息文本, 期望的文案键]
  const NO_SESSION: Array<[string, string, string]> = [
    ['/effort', '/effort high', 'cmd.no_active_session'],
    ['/cli', '/cli claude-code', 'cmd.no_active_session'],
    ['/lane', '/lane', 'cmd.no_active_session'],
    ['/insight', '/insight', 'cmd.no_active_session'],
    ['/disconnect', '/disconnect', 'cmd.no_active_session'],
    ['/restart', '/restart', 'cmd.no_active_session'],
    ['/stop', '/stop', 'cmd.no_active_session'],
    ['/cd', '/cd /tmp', 'cmd.no_active_session'],
    ['/rename', '/rename new title', 'cmd.no_active_session'],
    ['/close', '/close', 'cmd.no_active_session'],
    ['/retry', '/retry', 'cmd.retry.no_session'],
    ['/relay', '/relay', 'cmd.relay.no_session'],
    ['/fork', '/fork do something', 'cmd.fork.no_session'],
    ['/forklist', '/forklist', 'cmd.fork.no_session'],
  ];

  it.each(NO_SESSION)('%s 无会话 → 回 %s（锚点 rootId，带 larkAppId 与 turnId）', async (cmd, text, key) => {
    const deps = makeDeps();
    await handleCommand(cmd, ROOT_ID, makeLarkMessage(text), deps, LARK_APP_ID);
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, t(key), undefined, LARK_APP_ID, 'msg_001');
    // 一次拒绝只回一条
    expect(sessionTexts(deps).filter(x => x === t(key))).toHaveLength(1);
  });

  it('没有 appId 与会话时 /card /cot /term 走各自的「无会话」守卫', async () => {
    for (const cmd of ['/card', '/cot', '/term']) {
      const deps = makeDeps();
      await handleCommand(cmd, ROOT_ID, makeLarkMessage(cmd), deps, undefined);
      expect(sessionTexts(deps), cmd).toContain(t('cmd.no_active_session'));
    }
  });

  it.each(['/restart', '/stop', '/cd /tmp'])('%s 在会话搬迁中 → 回 transfer_in_progress，且不执行动作', async (text) => {
    const { isSessionTransferring } = await import('../src/core/worker-pool.js');
    const ds = makeDaemonSession({ worker: { killed: false, send: vi.fn() } as any });
    const deps = makeDeps(ds);
    vi.mocked(isSessionTransferring).mockReturnValue(true);
    try {
      await handleCommand(text.split(' ')[0]!, ROOT_ID, makeLarkMessage(text), deps, LARK_APP_ID);
    } finally {
      vi.mocked(isSessionTransferring).mockReturnValue(false);
    }
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, t('cmd.session.transfer_in_progress'), undefined, LARK_APP_ID, 'msg_001');
    expect(sendWorkerSessionInput).not.toHaveBeenCalled();
    expect(requestSessionRestart).not.toHaveBeenCalled();
  });

  it('/adopt 在会话搬迁中 → transfer_in_progress；无会话时 /adopt 不触发该守卫', async () => {
    const { isSessionTransferring } = await import('../src/core/worker-pool.js');
    const ds = makeDaemonSession({ worker: { killed: false, send: vi.fn() } as any });
    const busy = makeDeps(ds);
    vi.mocked(isSessionTransferring).mockReturnValue(true);
    try {
      await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), busy, LARK_APP_ID);
    } finally {
      vi.mocked(isSessionTransferring).mockReturnValue(false);
    }
    expect(busy.sessionReply).toHaveBeenCalledWith(ROOT_ID, t('cmd.session.transfer_in_progress'), undefined, LARK_APP_ID, 'msg_001');

    const none = makeDeps();
    await handleCommand('/adopt', ROOT_ID, makeLarkMessage('/adopt'), none, LARK_APP_ID);
    expect(sessionTexts(none)).not.toContain(t('cmd.session.transfer_in_progress'));
  });

  it('搬迁守卫先于无会话守卫之外的其它检查：/stop 搬迁中不会再走到 CLI 能力判断', async () => {
    const { isSessionTransferring } = await import('../src/core/worker-pool.js');
    // codex-app 本会回「不支持 /stop」；搬迁中必须先被搬迁守卫拦下。
    const ds = makeDaemonSession({ worker: { killed: false, send: vi.fn() } as any, session: makeSession({ cliId: 'codex-app' as any }) });
    const deps = makeDeps(ds);
    vi.mocked(isSessionTransferring).mockReturnValue(true);
    try {
      await handleCommand('/stop', ROOT_ID, makeLarkMessage('/stop'), deps, LARK_APP_ID);
    } finally {
      vi.mocked(isSessionTransferring).mockReturnValue(false);
    }
    expect(sessionTexts(deps)).toEqual([t('cmd.session.transfer_in_progress')]);
  });
});

describe('case-insensitive slash command prefix stripping (mobile auto-capitalization)', () => {
  it('/Cd strips capitalized prefix identically to /cd', async () => {
    // 无参数：大写与小写必须走到同一个 usage 分支（比较行为而非文案）。
    const depsLowerUsage = makeDeps(makeDaemonSession());
    const depsUpperUsage = makeDeps(makeDaemonSession());
    await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd'), depsLowerUsage, LARK_APP_ID);
    await handleCommand('/cd', ROOT_ID, makeLarkMessage('/Cd'), depsUpperUsage, LARK_APP_ID);
    expect((depsUpperUsage.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual((depsLowerUsage.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]);

    // 带路径：existsSync 命中但无活跃 worker 时，大写与小写回复一致。
    vi.mocked(existsSync).mockReturnValue(true);
    const depsLowerPath = makeDeps(makeDaemonSession());
    const depsUpperPath = makeDeps(makeDaemonSession());
    await handleCommand('/cd', ROOT_ID, makeLarkMessage('/cd /home/testuser/other'), depsLowerPath, LARK_APP_ID);
    await handleCommand('/cd', ROOT_ID, makeLarkMessage('/CD /home/testuser/other'), depsUpperPath, LARK_APP_ID);
    expect((depsUpperPath.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual((depsLowerPath.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]);
  });

  it('/Repo strips capitalized prefix identically to /repo', async () => {
    const ds = makeDaemonSession({ pendingRepo: false });
    const deps = makeDeps(ds);
    deps.lastRepoScan.set(CHAT_ID, [
      { name: 'project-a', path: '/home/testuser/project-a', branch: 'main' },
      { name: 'project-b', path: '/home/testuser/project-b', branch: 'dev' },
    ]);

    await handleCommand('/repo', ROOT_ID, makeLarkMessage('/Repo 2'), deps, LARK_APP_ID);
    expect(ds.workingDir).toBe('/home/testuser/project-b');

    // 无扫描缓存的裸序号：大写与小写走到同一提示分支（比较行为而非文案）。
    const depsBareLower = makeDeps(makeDaemonSession());
    const depsBareUpper = makeDeps(makeDaemonSession());
    await handleCommand('/repo', ROOT_ID, makeLarkMessage('/repo 1'), depsBareLower, LARK_APP_ID);
    await handleCommand('/repo', ROOT_ID, makeLarkMessage('/REPO 1'), depsBareUpper, LARK_APP_ID);
    expect((depsBareUpper.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual((depsBareLower.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]);
  });

  it('/Schedule strips capitalized prefix identically to /schedule', async () => {
    vi.mocked(scheduleStore.listTasks).mockReturnValue([]);
    const ds = makeDaemonSession();
    const depsLower = makeDeps(ds);
    const depsUpper = makeDeps(makeDaemonSession());

    await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/schedule list'), depsLower, LARK_APP_ID);
    await handleCommand('/schedule', ROOT_ID, makeLarkMessage('/Schedule list'), depsUpper, LARK_APP_ID);
    expect((depsUpper.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual((depsLower.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]);
  });

  it('/Dashboard strips capitalized prefix identically to /dashboard', async () => {
    const depsLower = makeDeps(makeDaemonSession());
    const depsUpper = makeDeps(makeDaemonSession());

    await handleCommand('/dashboard', ROOT_ID, makeLarkMessage('/dashboard link'), depsLower, LARK_APP_ID);
    await handleCommand('/dashboard', ROOT_ID, makeLarkMessage('/Dashboard link'), depsUpper, LARK_APP_ID);
    expect((depsUpper.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual((depsLower.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]);
  });

  it('/Role strips capitalized prefix identically to /role', async () => {
    vi.mocked(writeTeamRoleFile).mockClear();
    const deps = makeDeps(makeDaemonSession());
    await handleCommand('/role', ROOT_ID, makeLarkMessage('/Role team set 移动端自动大写角色'), deps, LARK_APP_ID);
    expect(writeTeamRoleFile).toHaveBeenCalledWith(LARK_APP_ID, '移动端自动大写角色');
  });

  it('/Pair strips capitalized prefix identically to /pair', async () => {
    const depsEmpty = makeDeps(makeDaemonSession());
    await handleCommand('/pair', ROOT_ID, makeLarkMessage('/Pair'), depsEmpty, LARK_APP_ID);
    expect((depsEmpty.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual(t('pair.usage', undefined, 'zh'));

    const depsCode = makeDeps(makeDaemonSession());
    await handleCommand('/pair', ROOT_ID, makeLarkMessage('/Pair NONEXISTENT-CODE'), depsCode, LARK_APP_ID);
    expect((depsCode.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual(t('pair.not_found', undefined, 'zh'));
  });

  it('/Login strips capitalized prefix identically to /login', async () => {
    const depsLower = makeDeps(makeDaemonSession());
    const depsUpper = makeDeps(makeDaemonSession());

    await handleCommand('/login', ROOT_ID, makeLarkMessage('/login'), depsLower, LARK_APP_ID);
    await handleCommand('/login', ROOT_ID, makeLarkMessage('/Login'), depsUpper, LARK_APP_ID);
    expect((depsUpper.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual((depsLower.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]);

    const depsStatusLower = makeDeps(makeDaemonSession());
    const depsStatusUpper = makeDeps(makeDaemonSession());
    await handleCommand('/login', ROOT_ID, makeLarkMessage('/login status'), depsStatusLower, LARK_APP_ID);
    await handleCommand('/login', ROOT_ID, makeLarkMessage('/LOGIN status'), depsStatusUpper, LARK_APP_ID);
    expect((depsStatusUpper.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1])
      .toEqual((depsStatusLower.sessionReply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]);
  });
});


describe('handleCommand top-level error feedback', () => {
  it('sends a sanitized cmd.internal_error reply when a command throws unexpectedly', async () => {
    const ds = makeDaemonSession();
    const deps = makeDeps(ds);
    vi.mocked(unbindOncall).mockRejectedValueOnce(new Error('secret_token=abc123\n    at /internal/secret/path.ts:42'));

    await handleCommand('/oncall', ROOT_ID, makeLarkMessage('/oncall unbind'), deps, LARK_APP_ID);

    const replies = vi.mocked(deps.sessionReply).mock.calls.map(c => String(c[1]));
    expect(replies).toEqual([t('cmd.internal_error', { cmd: '/oncall' })]);
    for (const reply of replies) {
      expect(reply).not.toContain('secret_token');
      expect(reply).not.toContain('/internal/secret/path.ts');
    }
  });

  it('swallows secondary sessionReply failure cleanly when reporting cmd.internal_error', async () => {
    const ds = makeDaemonSession();
    const deps = makeDeps(ds);
    vi.mocked(unbindOncall).mockRejectedValueOnce(new Error('unexpected crash'));
    vi.mocked(deps.sessionReply).mockRejectedValueOnce(new Error('lark network down'));

    await expect(
      handleCommand('/oncall', ROOT_ID, makeLarkMessage('/oncall unbind'), deps, LARK_APP_ID),
    ).resolves.toBeUndefined();
    expect(deps.sessionReply).toHaveBeenCalledWith(ROOT_ID, t('cmd.internal_error', { cmd: '/oncall' }), undefined, LARK_APP_ID, 'msg_001');
  });
});
