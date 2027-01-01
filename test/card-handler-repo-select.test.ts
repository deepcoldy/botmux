/**
 * Unit tests for the repo-select card dropdowns in card-handler:
 *
 *   1. pendingRepo + plain selection  → CLI forked with the buffered prompt
 *   2. mid-session plain selection    → close old session, fresh session + fork
 *   3. repo_worktree double click     → one background creation, one commit
 *   4. repo_worktree vs. concurrent plain selection (generation guard)
 *      → worktree is NOT committed once the session moved on
 *
 * Run:  pnpm vitest run test/card-handler-repo-select.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as primaryContracts from '../src/core/session-contract-primary.js';

// ─── Mocks (before importing the module under test) ───────────────────────

vi.mock('../src/im/lark/client.js', () => ({
  updateMessage: vi.fn(),
  deleteMessage: vi.fn(),
  replyMessage: vi.fn(),
  sendMessage: vi.fn(),
  sendUserMessage: vi.fn(),
  sendEphemeralCard: vi.fn(async () => 'om_eph'),
  getMessageDetail: vi.fn(),
  isHumanOpenId: vi.fn(() => true),
  MessageWithdrawnError: class MessageWithdrawnError extends Error {},
}));

vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({
    config: { larkAppId: 'app_test', larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  })),
  getAllBots: vi.fn(() => []),
  getOwnerOpenId: vi.fn(() => 'ou_owner'),
  getBotClient: vi.fn(),
  normalizeCostDisplay: vi.fn(() => 'off'),
  normalizeUsageDisplay: vi.fn(() => 'off'),
}));

vi.mock('../src/services/bot-config-store.js', () => ({
  findConfigField: vi.fn((key: string) => key === 'worktreeMultiPicker'
    ? { key, configKey: 'worktreeMultiPicker', kind: 'boolean', effect: 'immediate', clearable: false }
    : undefined),
  applyConfigField: vi.fn(async () => ({ ok: true, newText: 'on' })),
  coerceConfigValue: vi.fn(),
  getConfigCardData: vi.fn(),
}));

vi.mock('../src/core/cost-calculator.js', () => ({
  getSessionUsageSnapshot: vi.fn(() => ({ context: null, tokens: null })),
}));

vi.mock('../src/config.js', () => ({
  config: {
    web: { externalHost: 'localhost' },
    session: { dataDir: '/tmp/test-sessions' },
    daemon: { backendType: 'pty', cliId: 'claude-code' },
  },
}));

vi.mock('../src/services/session-store.js', () => ({
  listSessions: vi.fn(() => []),
  registerSessionBridgeSendMarkerCleanupFence: vi.fn(),
  cleanupSessionBridgeSendMarkers: vi.fn(),
  cleanupSessionBridgeSendMarkersNow: vi.fn(),
  closeSession: vi.fn(),
  clearLegacyTMatesRetirementNotice: vi.fn(),
  updateSession: vi.fn(),
  createSession: vi.fn(),
  getSession: vi.fn(),
  findActiveSessionsByWorkingDirStrict: vi.fn(() => []),
}));

vi.mock('../src/core/worker-pool.js', () => {
  const lockTails = new WeakMap<Map<string, any>, Map<string, Promise<void>>>();
  const withActiveSessionKeyLock = vi.fn(async <T>(map: Map<string, any>, key: string, action: () => T | Promise<T>) => {
    let tails = lockTails.get(map);
    if (!tails) {
      tails = new Map();
      lockTails.set(map, tails);
    }
    const previous = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => hold);
    tails.set(key, tail);
    await previous.catch(() => {});
    try { return await action(); }
    finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  });
  return {
  dshRuntimeForSession: vi.fn((): 'official' | 'tui' | undefined => undefined),
  forkWorker: vi.fn(),
  recordTurnExplicitMention: vi.fn(),
  killWorker: vi.fn(),
  suspendWorker: vi.fn(() => false),
  teardownAuthoritativePersistentBackingBeforeClose: vi.fn(),
  scheduleCardPatch: vi.fn(),
  parkStreamCard: vi.fn(),
  clearUsageLimitState: vi.fn(),
  cardUsageLimit: vi.fn(() => undefined),
  writableTerminalLinkFor: vi.fn(() => 'http://term'),
  resolvePrivateCardAudience: vi.fn(() => []),
  deliverWriteLinkCard: vi.fn(),
  deliverEphemeralOrReply: vi.fn(),
  closeSession: vi.fn(async () => ({ ok: true, outcome: 'closed', alreadyClosed: false })),
  withActiveSessionKeyLock,
  // Simulate the real freeze: record the decision on the session so
  // runAutoWorktreeCommit's sandboxSnapshot ctx carries the snapshot.
  freezeSessionSandboxDecision: vi.fn((ds: any, botCfg: any) => {
    if (ds.session.sandbox === undefined) ds.session.sandbox = botCfg.sandbox === true || botCfg.readIsolation === true;
  }),
  CARD_POSTING_SENTINEL: '__posting__',
  };
});

vi.mock('../src/core/session-manager.js', () => ({
  getSessionWorkingDir: vi.fn(() => '/tmp'),
  ensureSessionWhiteboard: vi.fn(),
  buildNewTopicPrompt: vi.fn(() => 'mock-prompt'),
  buildNewTopicCliInput: vi.fn(() => ({ content: 'mock-prompt' })),
  getAvailableBots: vi.fn(async () => []),
  persistStreamCardState: vi.fn(),
  resumeSession: vi.fn(),
  rememberLastCliInput: vi.fn(),
}));

vi.mock('../src/im/lark/event-dispatcher.js', () => ({
  canOperate: vi.fn(() => true),
  canTalk: vi.fn(() => true),
}));

vi.mock('../src/core/session-activity.js', () => ({
  publishAttentionPatch: vi.fn(),
  publishClosedSessionPatch: vi.fn(),
  announcePendingRepoSession: vi.fn(),
}));

vi.mock('../src/services/frozen-card-store.js', () => ({
  loadFrozenCards: vi.fn(() => new Map()),
  saveFrozenCards: vi.fn(),
}));

vi.mock('../src/services/git-worktree.js', () => ({
  createRepoWorktree: vi.fn(),
  isLinkedWorktree: vi.fn(async () => true),
  mainWorktreeFor: vi.fn(async () => '/repos/alpha'),
  worktreeRootFor: vi.fn(async (dir: string) => dir),
  withWorktreeTargetLock: vi.fn(async (_path: string, fn: () => Promise<unknown>) => fn()),
  worktreeSafetyStatus: vi.fn(async () => ({
    dirty: false, dirtyCount: 0, dirtyFiles: [], uncommittedCount: 0, uncommittedFiles: [],
    ignoredCount: 0, ignoredFiles: [], ahead: 0, unpushedCommits: [], fingerprint: 'clean-state',
  })),
  restoreDeletedWorktree: vi.fn(),
  removeRepoWorktree: vi.fn(async () => {}),
  pushWorktreeBranch: vi.fn(async () => {}),
  readWorktreeCurrentBranch: vi.fn(async () => undefined as string | undefined),
  isValidBranchName: vi.fn(async () => true),
  dirSuffixForBranch: (branch: string) => branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'branch',
  worktreeTargetPath: (repo: string, dirName: string) => `${repo.slice(0, repo.lastIndexOf('/'))}/${dirName}`,
}));

vi.mock('../src/services/worktree-slug-ai.js', () => ({
  worktreeSlugFromContextAI: vi.fn(async (title?: string, firstPrompt?: string) => {
    const text = title?.trim() || firstPrompt?.trim();
    return text?.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  }),
}));

vi.mock('../src/services/default-worktree.js', () => {
  class AutoWorktreeFailClosedError extends Error {
    constructor(public readonly reason: string) {
      super(reason);
      this.name = 'AutoWorktreeFailClosedError';
    }
  }
  return {
    maybeCreateDefaultWorktree: vi.fn(async (_appId: string, baseDir: string) => ({ dir: `${baseDir}-wt` })),
    AutoWorktreeFailClosedError,
  };
});

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class { constructor() {} },
  WSClient: class { start() {} },
  EventDispatcher: class { register() {} },
  LoggerLevel: { info: 2 },
}));

// ─── Imports ──────────────────────────────────────────────────────────────

import { handleCardAction, runAutoWorktreeCommit, type CardHandlerDeps } from '../src/im/lark/card-handler.js';
import { forkWorker, killWorker, teardownAuthoritativePersistentBackingBeforeClose, deliverEphemeralOrReply, deliverWriteLinkCard, closeSession as closeWorkerPoolSession, withActiveSessionKeyLock, freezeSessionSandboxDecision } from '../src/core/worker-pool.js';
import { buildNewTopicCliInput, getAvailableBots, getSessionWorkingDir } from '../src/core/session-manager.js';
import { getBot } from '../src/bot-registry.js';
import { createSession, closeSession, updateSession, clearLegacyTMatesRetirementNotice } from '../src/services/session-store.js';
import { createRepoWorktree, pushWorktreeBranch, readWorktreeCurrentBranch, removeRepoWorktree, restoreDeletedWorktree } from '../src/services/git-worktree.js';
import { maybeCreateDefaultWorktree, AutoWorktreeFailClosedError } from '../src/services/default-worktree.js';
import { setHideLocalAddressesResolver } from '../src/im/lark/local-address-switch.js';
import { applyConfigField } from '../src/services/bot-config-store.js';
import { deleteMessage, sendUserMessage } from '../src/im/lark/client.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import { publishClosedSessionPatch } from '../src/core/session-activity.js';
import { sessionKey } from '../src/core/types.js';
import { resolveSessionLaunchModel } from '../src/core/session-model.js';
import { buildTopicStartCard, TOPIC_START_DEFAULT, topicStartRawInputSelectsModel } from '../src/im/lark/topic-start-card.js';
import { REPO_SELECT_CARD_MAX_BYTES } from '../src/im/lark/card-limits.js';
import { localeForBot, t } from '../src/i18n/index.js';
import { personalSubstituteSessionRoutingAnchor } from '../src/core/personal-substitute-session-lane.js';
import type { DaemonSession } from '../src/core/types.js';
import type { ProjectInfo } from '../src/services/project-scanner.js';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  __testOnly_resetBotTurnMutationGates,
  withBotTurnMutation,
} from '../src/core/bot-turn-mutation-gate.js';

// ─── Helpers ──────────────────────────────────────────────────────────────

const APP_ID = 'app_test';
const ROOT_ID = 'om_root_repo';
const CHAT_ID = 'oc_chat';
const OWNER = 'ou_owner';

const PROJECTS: ProjectInfo[] = [
  { name: 'alpha', path: '/repos/alpha', type: 'repo', branch: 'master' },
  { name: 'beta', path: '/repos/beta', type: 'repo', branch: 'main' },
];

function makeDs(overrides?: Partial<DaemonSession>): DaemonSession {
  return {
    session: {
      sessionId: 'uuid-old',
      chatId: CHAT_ID,
      rootMessageId: ROOT_ID,
      title: 'repo test',
      status: 'active',
      createdAt: new Date().toISOString(),
      ownerOpenId: OWNER,
    },
    chatId: CHAT_ID,
    chatType: 'group',
    scope: 'thread',
    larkAppId: APP_ID,
    worker: { killed: false, send: vi.fn() },
    workerPort: 8080,
    spawnedAt: Date.now(),
    cliVersion: '1.0.0',
    lastMessageAt: Date.now(),
    hasHistory: true,
    // Every card callback below carries context.open_message_id=om_card. The
    // production handler now requires that capability to match the currently
    // published picker exactly, so the fixture must model a real live card.
    repoCardMessageId: 'om_card',
    ...overrides,
  } as unknown as DaemonSession;
}

function makeDeps(ds: DaemonSession, projects = PROJECTS) {
  const activeSessions = new Map([[sessionKey(ROOT_ID, APP_ID), ds]]);
  const sessionReply = vi.fn(async () => 'om_reply');
  const deps: CardHandlerDeps = { activeSessions, sessionReply, lastRepoScan: new Map([[CHAT_ID, projects]]) };
  return { deps, sessionReply };
}

function makeSelectEvent(key: 'repo_switch' | 'repo_worktree', path: string) {
  return {
    operator: { open_id: OWNER },
    action: { option: path, value: { key, root_id: ROOT_ID } },
    context: { open_message_id: 'om_card' },
  };
}

function makeManualEvent(path: string, operator = OWNER) {
  return {
    operator: { open_id: operator },
    action: {
      value: { action: 'repo_manual_submit', root_id: ROOT_ID },
      form_value: { repo_manual_path: path },
    },
    context: { open_message_id: 'om_card' },
  };
}

function makeSkipEvent(operator = OWNER) {
  return {
    operator: { open_id: operator },
    action: { value: { action: 'skip_repo', root_id: ROOT_ID } },
    context: { open_message_id: 'om_card' },
  };
}

function makeWorktreeSubmitEvent(branch = '', paths?: string[], operator = OWNER) {
  return {
    operator: { open_id: operator },
    action: {
      value: { action: 'repo_worktree_submit', root_id: ROOT_ID },
      form_value: {
        repo_worktree_branch: branch,
        ...(paths ? { repo_worktree_paths: paths } : {}),
      },
    },
    context: { open_message_id: 'om_card' },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function pendingWorktreeFailure() {
  const started = deferred<void>();
  const worktree = deferred<never>();
  vi.mocked(maybeCreateDefaultWorktree).mockImplementationOnce(() => {
    started.resolve();
    return worktree.promise;
  });
  return { started: started.promise, reject: worktree.reject };
}

beforeEach(() => {
  __testOnly_resetBotTurnMutationGates();
  vi.clearAllMocks();
  vi.mocked(deleteMessage).mockReset().mockResolvedValue(true);
  vi.mocked(teardownAuthoritativePersistentBackingBeforeClose).mockImplementation(() => undefined);
  vi.mocked(getBot).mockImplementation(() => ({
    config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' },
    resolvedAllowedUsers: [],
    botName: 'testbot',
    botOpenId: 'ou_bot',
  }) as any);
  let n = 0;
  vi.mocked(createSession).mockImplementation((chatId: string, rootId: string, title: string, chatType?: string, scope?: 'thread' | 'chat') => ({
    sessionId: `uuid-new-${++n}`,
    chatId,
    rootMessageId: rootId,
    scope,
    title,
    status: 'active',
    createdAt: new Date().toISOString(),
    chatType,
  }) as any);
});

afterEach(async () => {
  // Repo-card withdrawal deliberately runs in the next macrotask. Drain it
  // before the following test resets mocks so callbacks cannot leak across
  // test boundaries and pollute another case's call history.
  await new Promise<void>(resolve => setImmediate(resolve));
});

// ─── Tests ────────────────────────────────────────────────────────────────

describe('topic startup form', () => {
  function pendingTopic() {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'first task', worker: null });
    ds.session.pendingRepoSetup = {
      mode: 'picker', requiresConfirmation: true, prompt: 'first task', repoCardMessageId: 'om_card',
    };
    return ds;
  }

  function submit(ds: DaemonSession, form: Record<string, unknown>, worktree = false) {
    const { json } = buildTopicStartCard({
      rootId: ROOT_ID, sessionId: ds.session.sessionId, locale: 'en',
      defaultDir: tmpdir(), projects: PROJECTS, models: ['choose-me'],
    });
    const elements = JSON.parse(json).body.elements[0].elements;
    const button = elements.filter((element: any) => element.action_type === 'form_submit')[worktree ? 1 : 0];
    return {
      operator: { open_id: OWNER },
      action: { value: button.value, form_value: form },
      context: { open_message_id: 'om_card' },
    };
  }

  it.each(['traex', 'claude-code'] as const)('persists the submitted directory and %s model before the opening fork', async (cliId) => {
    const ds = pendingTopic();
    ds.session.cliId = cliId;
    const bot = getBot(APP_ID);
    bot.config = { ...bot.config, cliId, customModels: ['choose-me'], customModelsOnly: true };
    vi.mocked(getBot).mockReturnValue(bot);
    const { deps, sessionReply } = makeDeps(ds);
    const dir = mkdtempSync(join(tmpdir(), 'botmux-topic-start-'));
    try {
      vi.mocked(forkWorker).mockImplementationOnce(runtime => {
        expect(runtime.session.workingDir).toBe(dir);
        expect(runtime.session.modelPin?.model).toBe('choose-me');
        expect(resolveSessionLaunchModel(runtime, bot.config)).toBe('choose-me');
        expect(updateSession).toHaveBeenLastCalledWith(runtime.session, { modelPinWrite: true });
        return true;
      });
      const event = submit(ds, { topic_start_path: dir, topic_start_model: 'choose-me' });
      await handleCardAction(event, deps, APP_ID);
      await handleCardAction(event, deps, APP_ID);
      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(ds.pendingRepo).toBe(false);
      const loc = localeForBot(APP_ID);
      expect(sessionReply).toHaveBeenCalledWith(ROOT_ID, t('card.topic_start.confirmed', {
        name: basename(dir),
        modelChoice: t('card.topic_start.confirmed_model', { model: 'choose-me' }, loc),
      }, loc), undefined, APP_ID);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('revokes the alternate startup pin after route removal (worktree=%s)', async worktree => {
    const ds = pendingTopic();
    Object.assign(ds.session, { cliId: 'codex', larkAppId: APP_ID, chatType: 'group', creationSource: 'ordinary-feishu' });
    const bot = getBot(APP_ID);
    const model = 'extra/model';
    bot.config = {
      ...bot.config, cliId: 'codex', model: 'base/a', codexRpcInput: false, customModelsOnly: true, customModels: ['base/a'],
      codexModelRoute: { model, provider: 'primary', port: 9123, defaultChats: [], defaultTasks: [], excludeChats: [], excludeKeywords: [] },
    };
    bot.resolvedAllowedUsers = [OWNER];
    vi.mocked(getBot).mockReturnValue(bot);
    const root = mkdtempSync(join(tmpdir(), 'botmux-start-route-'));
    try {
      const source = join(root, 'source');
      const path = join(root, 'worktree');
      mkdirSync(source);
      mkdirSync(path);
      const branch = 'feat/example';
      if (worktree) ds.session.pendingRepoSetup!.preparedWorktree = {
        sources: [source], requestedBranch: branch, creation: { path, branch, baseRef: 'main' },
      };
      const form = worktree ? { topic_start_worktree_repos: [source], topic_start_branch: branch } : { topic_start_path: source };
      await handleCardAction(submit(ds, { ...form, topic_start_model: model }, worktree), makeDeps(ds).deps, APP_ID);
      await vi.waitFor(() => expect(forkWorker).toHaveBeenCalledOnce());
      expect(resolveSessionLaunchModel(ds, bot.config)).toBe(model);
      delete bot.config.codexModelRoute;
      expect(resolveSessionLaunchModel(ds, bot.config)).toBe('base/a');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('confirms both the directory and default model choice', async () => {
    const ds = pendingTopic();
    const { deps, sessionReply } = makeDeps(ds);
    const dir = tmpdir();
    await handleCardAction(submit(ds, { topic_start_path: dir, topic_start_model: TOPIC_START_DEFAULT }), deps, APP_ID);
    const loc = localeForBot(APP_ID);
    expect(sessionReply).toHaveBeenCalledWith(ROOT_ID, t('card.topic_start.confirmed', {
      name: basename(dir), modelChoice: t('card.topic_start.default_model', undefined, loc),
    }, loc), undefined, APP_ID);
    expect(ds.session.modelPin).toBeUndefined();
  });

  it('startup model selection does not conflict with a preserved raw /model command', async () => {
    expect(topicStartRawInputSelectsModel('/model other')).toBe(true);
    expect(topicStartRawInputSelectsModel('/modelpin other')).toBe(false);
    const ds = pendingTopic();
    ds.pendingRawInput = '/model other';
    ds.session.pendingRepoSetup!.rawInput = '/model other';
    const bot = getBot(APP_ID);
    bot.config = { ...bot.config, customModels: ['choose-me'], customModelsOnly: true };
    vi.mocked(getBot).mockReturnValue(bot);
    const { deps } = makeDeps(ds);
    let conflictingLaunch = false;
    vi.mocked(forkWorker).mockImplementationOnce(runtime => {
      conflictingLaunch = runtime.session.modelPin?.model === 'choose-me'
        && runtime.pendingRawInput === '/model other';
      return true;
    });
    await handleCardAction(submit(ds, { topic_start_path: tmpdir(), topic_start_model: 'choose-me' }), deps, APP_ID);
    expect(forkWorker).toHaveBeenCalledOnce();
    expect(conflictingLaunch).toBe(false);
    expect(ds.session.modelPin?.model).not.toBe('choose-me');
    const form = JSON.parse(buildTopicStartCard({
      rootId: ROOT_ID, sessionId: ds.session.sessionId, projects: [], defaultDir: tmpdir(),
      models: ['choose-me'], rawModelCommand: true, locale: 'en',
    }).json);
    const elements = form.body.elements[0].elements;
    expect(elements.some((element: any) => element.name === 'topic_start_model')).toBe(false);
    expect(elements).toContainEqual(expect.objectContaining({
      tag: 'markdown', content: t('card.topic_start.raw_model', undefined, 'en'),
    }));
  });

  it.each([
    { escapedChar: '\\', repeat: 50, prefix: 'p'.repeat(450), trimsRepositories: false },
    { escapedChar: '\u0001', repeat: 500, prefix: '', trimsRepositories: true },
  ])('keeps escaped-path forms and numeric choices within budget (repo truncation: $trimsRepositories)', ({
    escapedChar, repeat, prefix, trimsRepositories,
  }) => {
    const projects = Array.from({ length: 50 }, (_, index) => ({
      name: `${'n'.repeat(90)}${index}`,
      path: `/${prefix}${escapedChar.repeat(repeat)}${index}`,
      branch: 'main', type: 'repo' as const,
    }));
    const models = Array.from({ length: 50 }, (_, index) => `model-${index}-${'m'.repeat(80)}`);
    const { json, repoChoices } = buildTopicStartCard({
      rootId: ROOT_ID, sessionId: 'size-session', projects, defaultDir: tmpdir(),
      models, modelLabels: Object.fromEntries(models.map(model => [model, `Native ${'L'.repeat(90)}`])),
      locale: 'en',
    });
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(REPO_SELECT_CARD_MAX_BYTES);
    const elements = JSON.parse(json).body.elements[0].elements;
    expect(elements.some((element: any) => element.name === 'topic_start_path')).toBe(true);
    expect(elements.some((element: any) => element.name === 'topic_start_submit')).toBe(true);
    expect(elements.some((element: any) => element.name === 'topic_start_repo'
      || element.name === 'topic_start_model')).toBe(true);
    const repoPicker = elements.find((element: any) => element.name === 'topic_start_repo');
    expect(repoPicker.options.slice(1).map((option: { value: string }) => option.value))
      .toEqual(repoChoices.map(project => project.path));
    if (trimsRepositories) expect(repoChoices.length).toBeLessThan(projects.length - 1);
  });

  it('leaves the topic waiting when the card is stale or the model disappeared', async () => {
    const ds = pendingTopic();
    const bot = getBot(APP_ID);
    bot.config = { ...bot.config, customModels: ['current'], customModelsOnly: true };
    vi.mocked(getBot).mockReturnValue(bot);
    const { deps } = makeDeps(ds);
    const stale = submit(ds, { topic_start_path: tmpdir() });
    stale.context.open_message_id = 'om_old_card';
    await handleCardAction(stale, deps, APP_ID);
    await handleCardAction(submit(ds, { topic_start_path: tmpdir(), topic_start_model: 'choose-me' }), deps, APP_ID);
    await handleCardAction(makeSelectEvent('repo_switch', tmpdir()), deps, APP_ID);
    await handleCardAction(makeSkipEvent(), deps, APP_ID);
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingPrompt).toBe('first task');
    expect(ds.repoCardMessageId).toBe('om_card');
  });

  it('rolls back a rejected launch and keeps the form usable', async () => {
    const ds = pendingTopic();
    const pin = { model: 'header-model', source: 'topic-header' as const, setAt: '2026-12-22', setBy: OWNER };
    ds.session.modelPin = pin;
    const bot = getBot(APP_ID);
    bot.config = { ...bot.config, customModels: ['choose-me'], customModelsOnly: true };
    vi.mocked(getBot).mockReturnValue(bot);
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(forkWorker).mockReturnValueOnce(false);
    await handleCardAction(submit(ds, { topic_start_path: tmpdir(), topic_start_model: 'choose-me' }), deps, APP_ID);
    expect(ds.session.modelPin).toEqual(pin);
    expect(ds.session.workingDir).toBeUndefined();
    expect(ds.pendingPrompt).toBe('first task');
    expect(ds.repoCardMessageId).toBe('om_card');
    await handleCardAction(submit(ds, { topic_start_path: tmpdir() }), deps, APP_ID);
    expect(ds.session.modelPin).toEqual(pin);
    expect(ds.pendingRepo).toBe(false);
    const loc = localeForBot(APP_ID);
    expect(sessionReply).toHaveBeenCalledWith(ROOT_ID, t('card.topic_start.confirmed', {
      name: basename(tmpdir()),
      modelChoice: t('card.topic_start.pinned_model', { model: pin.model }, loc),
    }, loc), undefined, APP_ID);
  });

  it('restores the prior workingDirSource when a topic-start launch is rejected', async () => {
    const ds = pendingTopic();
    const priorDir = mkdtempSync(join(tmpdir(), 'bmx-prior-'));
    const selectedDir = mkdtempSync(join(tmpdir(), 'bmx-selected-'));
    ds.workingDir = priorDir;
    ds.session.workingDir = priorDir;
    ds.session.workingDirSource = 'bot-default';
    const { deps } = makeDeps(ds);
    vi.mocked(forkWorker).mockReturnValueOnce(false);
    await handleCardAction(submit(ds, { topic_start_path: selectedDir }), deps, APP_ID);
    expect(ds.workingDir).toBe(priorDir);
    expect(ds.session.workingDir).toBe(priorDir);
    expect(ds.session.workingDirSource).toBe('bot-default');
  });

  it('never forks after close during preparation', async () => {
    const ds = pendingTopic();
    const { deps } = makeDeps(ds);
    const bots = deferred<Awaited<ReturnType<typeof getAvailableBots>>>();
    vi.mocked(getAvailableBots).mockReturnValueOnce(bots.promise);
    const running = handleCardAction(submit(ds, { topic_start_path: tmpdir() }), deps, APP_ID);
    await vi.waitFor(() => expect(getAvailableBots).toHaveBeenCalled());
    await handleCardAction(submit(ds, { topic_start_path: tmpdir() }), deps, APP_ID);
    deps.activeSessions.delete(sessionKey(ROOT_ID, APP_ID));
    bots.resolve([]);
    await running;
    expect(forkWorker).not.toHaveBeenCalled();
  });

  it('retries a failed worktree creation and starts only the successful attempt', async () => {
    const ds = pendingTopic();
    const { deps } = makeDeps(ds);
    const event = submit(ds, { topic_start_worktree_repos: [tmpdir()] }, true);
    vi.mocked(createRepoWorktree).mockRejectedValueOnce(new Error('git fetch failed'));
    vi.mocked(createRepoWorktree).mockResolvedValueOnce({ path: tmpdir(), branch: 'topic', baseRef: 'main' });
    await handleCardAction(event, deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.repoCardMessageId).toBe('om_card');
    await handleCardAction(event, deps, APP_ID);
    await vi.waitFor(() => expect(ds.pendingRepo).toBe(false));
    expect(createRepoWorktree).toHaveBeenCalledTimes(2);
    expect(forkWorker).toHaveBeenCalledTimes(1);
  });

  it('reuses a completed worktree if the first confirmed launch is rejected', async () => {
    const ds = pendingTopic();
    const { deps } = makeDeps(ds);
    const event = submit(ds, { topic_start_worktree_repos: [tmpdir()] }, true);
    vi.mocked(createRepoWorktree).mockResolvedValueOnce({ path: tmpdir(), branch: 'topic', baseRef: 'main' });
    vi.mocked(forkWorker).mockReturnValueOnce(false);
    await handleCardAction(event, deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));
    expect(ds.pendingRepo).toBe(true);
    expect(ds.session.pendingRepoSetup?.preparedWorktree?.creation.path).toBe(tmpdir());
    await handleCardAction(event, deps, APP_ID);
    await vi.waitFor(() => expect(ds.pendingRepo).toBe(false));
    expect(createRepoWorktree).toHaveBeenCalledTimes(1);
    expect(forkWorker).toHaveBeenCalledTimes(2);
  });

  it('republishes every restored Riff worktree branch before the opening fork', async () => {
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'riff', backendType: 'riff' },
      resolvedAllowedUsers: [], botName: 'testbot', botOpenId: 'ou_bot',
    }) as any);
    const root = mkdtempSync(join(tmpdir(), 'botmux-riff-restored-'));
    try {
      const sourceA = join(root, 'source-a');
      const sourceB = join(root, 'source-b');
      const combined = join(root, 'combined');
      const worktreeA = join(root, 'worktree-a');
      const worktreeB = join(root, 'worktree-b');
      for (const path of [sourceA, sourceB, combined, worktreeA, worktreeB]) mkdirSync(path);
      const ds = pendingTopic();
      ds.session.cliId = 'riff';
      ds.session.pendingRepoSetup!.preparedWorktree = {
        sources: [sourceA, sourceB],
        creation: { path: combined, branch: 'aggregate-label', baseRef: 'main' },
        repoDirs: [worktreeA, worktreeB],
        worktrees: [
          { path: worktreeA, branch: 'feat/alpha' },
          { path: worktreeB, branch: 'feat/beta' },
        ],
      };
      const { deps } = makeDeps(ds);
      const firstPush = deferred<void>();
      const secondPush = deferred<void>();
      vi.mocked(pushWorktreeBranch)
        .mockReturnValueOnce(firstPush.promise)
        .mockReturnValueOnce(secondPush.promise);
      try {
        await handleCardAction(submit(ds, { topic_start_worktree_repos: [sourceA, sourceB] }, true), deps, APP_ID);
        await vi.waitFor(() => expect(pushWorktreeBranch).toHaveBeenCalledTimes(1));
        expect(forkWorker).not.toHaveBeenCalled();

        firstPush.resolve();
        await vi.waitFor(() => expect(pushWorktreeBranch).toHaveBeenCalledTimes(2));
        expect(forkWorker).not.toHaveBeenCalled();

        secondPush.resolve();
        await vi.waitFor(() => expect(ds.pendingRepo).toBe(false));
      } finally {
        firstPush.resolve();
        secondPush.resolve();
        await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));
      }

      expect(createRepoWorktree).not.toHaveBeenCalled();
      expect(forkWorker).toHaveBeenCalledOnce();
      expect(pushWorktreeBranch).toHaveBeenCalledWith(worktreeA, 'feat/alpha');
      expect(pushWorktreeBranch).toHaveBeenCalledWith(worktreeB, 'feat/beta');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reuses a legacy single-worktree record with an explicit branch instead of recreating it', async () => {
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'riff', backendType: 'riff' },
      resolvedAllowedUsers: [], botName: 'testbot', botOpenId: 'ou_bot',
    }) as any);
    const root = mkdtempSync(join(tmpdir(), 'botmux-riff-legacy-single-'));
    try {
      const source = join(root, 'source');
      const worktree = join(root, 'worktree');
      mkdirSync(source);
      mkdirSync(worktree);
      const ds = pendingTopic();
      ds.session.cliId = 'riff';
      ds.session.pendingRepoSetup!.preparedWorktree = {
        sources: [source], requestedBranch: 'feat/legacy',
        creation: { path: worktree, branch: 'feat/legacy', baseRef: 'main' },
      };
      const { deps } = makeDeps(ds);
      await handleCardAction(submit(ds, {
        topic_start_worktree_repos: [source], topic_start_branch: 'feat/legacy',
      }, true), deps, APP_ID);
      await vi.waitFor(() => expect(ds.pendingRepo).toBe(false));
      expect(createRepoWorktree).not.toHaveBeenCalled();
      expect(pushWorktreeBranch).toHaveBeenCalledWith(worktree, 'feat/legacy');
      expect(forkWorker).toHaveBeenCalledOnce();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('recovers exact branches from a legacy multi-worktree record before Riff launch', async () => {
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'riff', backendType: 'riff' },
      resolvedAllowedUsers: [], botName: 'testbot', botOpenId: 'ou_bot',
    }) as any);
    const root = mkdtempSync(join(tmpdir(), 'botmux-riff-legacy-multi-'));
    try {
      const sourceA = join(root, 'source-a');
      const sourceB = join(root, 'source-b');
      const combined = join(root, 'combined');
      const worktreeA = join(root, 'worktree-a');
      const worktreeB = join(root, 'worktree-b');
      for (const path of [sourceA, sourceB, combined, worktreeA, worktreeB]) mkdirSync(path);
      const ds = pendingTopic();
      ds.session.cliId = 'riff';
      ds.session.pendingRepoSetup!.preparedWorktree = {
        sources: [sourceA, sourceB],
        creation: { path: combined, branch: 'legacy aggregate', baseRef: 'main' },
        repoDirs: [worktreeA, worktreeB],
      };
      vi.mocked(readWorktreeCurrentBranch).mockImplementation(async path =>
        path === worktreeA ? 'feat/legacy-alpha' : path === worktreeB ? 'feat/legacy-beta' : undefined);
      const { deps } = makeDeps(ds);
      await handleCardAction(submit(ds, { topic_start_worktree_repos: [sourceA, sourceB] }, true), deps, APP_ID);
      await vi.waitFor(() => expect(ds.pendingRepo).toBe(false));
      expect(createRepoWorktree).not.toHaveBeenCalled();
      expect(pushWorktreeBranch).toHaveBeenCalledTimes(2);
      expect(pushWorktreeBranch).toHaveBeenNthCalledWith(1, worktreeA, 'feat/legacy-alpha');
      expect(pushWorktreeBranch).toHaveBeenNthCalledWith(2, worktreeB, 'feat/legacy-beta');
      expect(forkWorker).toHaveBeenCalledOnce();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('retries every failed Riff push before the retry fork after the first launch is rejected', async () => {
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'riff', backendType: 'riff' },
      resolvedAllowedUsers: [], botName: 'testbot', botOpenId: 'ou_bot',
    }) as any);
    const root = mkdtempSync(join(tmpdir(), 'botmux-riff-push-retry-'));
    try {
      const sourceA = join(root, 'source-a');
      const sourceB = join(root, 'source-b');
      mkdirSync(sourceA);
      mkdirSync(sourceB);
      const createdBySource = new Map<string, { path: string; branch: string; baseRef: string }>();
      const ds = pendingTopic();
      ds.session.cliId = 'riff';
      const { deps, sessionReply } = makeDeps(ds);
      vi.mocked(createRepoWorktree).mockImplementation(async (repoPath, options) => {
        const path = options.worktreePath!;
        mkdirSync(dirname(path), { recursive: true });
        mkdirSync(path, { recursive: true });
        const created = { path, branch: repoPath === sourceA ? 'feat/alpha' : 'feat/beta', baseRef: 'main' };
        createdBySource.set(repoPath, created);
        return created;
      });
      vi.mocked(pushWorktreeBranch).mockRejectedValueOnce(new Error('push unavailable'));
      vi.mocked(forkWorker).mockReturnValueOnce(false);
      const event = submit(ds, { topic_start_worktree_repos: [sourceA, sourceB] }, true);

      await handleCardAction(event, deps, APP_ID);
      await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));
      expect(ds.pendingRepo).toBe(true);
      expect(sessionReply.mock.calls.map(call => String(call[1])).join('\n')).toContain('push unavailable');
      const expectedWorktrees = [sourceA, sourceB].map(source => {
        const created = createdBySource.get(source)!;
        return { path: created.path, branch: created.branch };
      });
      expect(ds.session.pendingRepoSetup?.preparedWorktree?.worktrees).toEqual(expectedWorktrees);

      ds.session.pendingRepoSetup = JSON.parse(JSON.stringify(ds.session.pendingRepoSetup));
      await handleCardAction(event, deps, APP_ID);
      await vi.waitFor(() => expect(ds.pendingRepo).toBe(false));
      expect(createRepoWorktree).toHaveBeenCalledTimes(2);
      expect(pushWorktreeBranch).toHaveBeenCalledTimes(4);
      for (const [index, expected] of [
        [1, expectedWorktrees[0]!], [2, expectedWorktrees[1]!],
        [3, expectedWorktrees[0]!], [4, expectedWorktrees[1]!],
      ] as const) expect(pushWorktreeBranch).toHaveBeenNthCalledWith(index, expected.path, expected.branch);
      expect(forkWorker).toHaveBeenCalledTimes(2);
      const pushes = vi.mocked(pushWorktreeBranch).mock.invocationCallOrder;
      const forks = vi.mocked(forkWorker).mock.invocationCallOrder;
      expect(Math.max(...pushes.slice(0, 2))).toBeLessThan(forks[0]!);
      expect(Math.max(...pushes.slice(2))).toBeLessThan(forks[1]!);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('repo select card — plain switch', () => {
  it('refuses a card repo switch over a live Riff generation before teardown or refork', async () => {
    const ds = makeDs({
      pendingRepo: false,
      workingDir: '/remote/riff',
      worker: { killed: false } as any,
      initConfig: { backendType: 'riff' } as any,
    });
    ds.session.cliId = 'riff';
    ds.session.backendType = 'riff';
    ds.session.riffParentTaskId = 'task-live';
    ds.session.workingDir = '/remote/riff';
    const oldSession = ds.session;
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(teardownAuthoritativePersistentBackingBeforeClose).not.toHaveBeenCalled();
    expect(closeWorkerPoolSession).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.session).toBe(oldSession);
    expect(ds.workingDir).toBe('/remote/riff');
    expect(ds.session.riffParentTaskId).toBe('task-live');
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('/close');
  });

  it('does not create a replacement session when the old close left a residual', async () => {
    // Picking a directory is not consent to leave a remote session running. The old
    // row DID close (quarantined lineage cannot be cancelled safely), so this is not
    // a failure — but the switch must stop and say so rather than silently spawning
    // a replacement on top of an uncancelled remote session.
    const ds = makeDs({ pendingRepo: false, workingDir: '/repos/alpha', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(closeWorkerPoolSession).mockResolvedValueOnce({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'mojo_lineage_quarantined', taskId: 'mojo-parked-9' },
      alreadyClosed: false,
      known: true,
    } as never);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    const said = sessionReply.mock.calls.map(c => c[1]).join();
    expect(said).toContain('mojo-parked-9');
    expect(said).toContain('未创建新会话');
  });

  it('a LOCAL-subtree residual on card repo switch points at the host process, not a phantom remote (round-11 P1-2)', async () => {
    const ds = makeDs({ pendingRepo: false, workingDir: '/repos/alpha', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(closeWorkerPoolSession).mockResolvedValueOnce({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'local_subtree_boundary_unproven' }, // no taskId
      alreadyClosed: false,
      known: true,
    } as never);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

    expect(createSession).not.toHaveBeenCalled();
    const said = sessionReply.mock.calls.map(c => c[1]).join();
    expect(said).toContain('本机');
    expect(said).toContain('未创建新会话');
    expect(said).not.toContain('undefined');
    expect(said).not.toMatch(/远端会话.*未.*取消/);
  });

  it('acks a legacy repo-switch warning through owner DM when the topic reply is suppressed', async () => {
    const ds = makeDs({ pendingRepo: false, workingDir: '/repos/alpha', worker: null });
    ds.session.ownerOpenId = 'ou_session_owner';
    const { deps, sessionReply } = makeDeps(ds);
    sessionReply.mockResolvedValue('');
    vi.mocked(sendUserMessage).mockResolvedValue('om_owner_dm');
    vi.mocked(closeWorkerPoolSession).mockResolvedValueOnce({
      ok: true,
      outcome: 'closed_with_residual',
      residual: { reason: 'legacy_tmates_integration_removed', taskId: '123456' },
      alreadyClosed: false,
      known: true,
    } as never);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(sendUserMessage).toHaveBeenCalledWith(APP_ID, 'ou_session_owner', expect.any(String), 'text');
    expect(clearLegacyTMatesRetirementNotice).toHaveBeenCalledWith(ds.session.sessionId, { remoteTaskIds: ['123456'] });
  });

  it('rejects a callback from any card id other than the currently published picker', async () => {
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'OPENING_N',
      worker: null,
      repoCardMessageId: 'om_current_picker',
    });
    const { deps, sessionReply } = makeDeps(ds);
    const stale = makeSelectEvent('repo_switch', '/repos/alpha');
    stale.context.open_message_id = 'om_stale_picker';

    await handleCardAction(stale, deps, APP_ID);

    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingPrompt).toBe('OPENING_N');
    expect(ds.repoCardMessageId).toBe('om_current_picker');
    expect(forkWorker).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
  });

  it('invalidates the exact picker before awaiting confirmation and keeps replays inert when confirmation fails', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'OPENING_N', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    sessionReply.mockRejectedValueOnce(new Error('confirmation unavailable'));
    const event = makeSelectEvent('repo_switch', '/repos/alpha');

    await expect(handleCardAction(event, deps, APP_ID)).resolves.toBeUndefined();

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.repoCardMessageId).toBeUndefined();

    await handleCardAction(event, deps, APP_ID);
    expect(forkWorker).toHaveBeenCalledTimes(1);
  });

  it('mid-session selection publishes the closed preview patch for the displaced session', async () => {
    const ds = makeDs();
    const oldSession = ds.session;
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    // PR #597 routes the displaced-session teardown through the canonical
    // worker-pool closeSession (atomic under the anchor key lock), which itself
    // publishes the closed-preview dashboard patch. The card handler no longer
    // calls sessionStore.closeSession / publishClosedSessionPatch directly.
    expect(closeWorkerPoolSession).toHaveBeenCalledWith(oldSession.sessionId);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('pendingRepo selection resolves the personal lane by its exact picker card, not the legacy visible sibling', async () => {
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(ROOT_ID, 'unrestricted');
    const lane = makeDs({ pendingRepo: true, pendingPrompt: 'owner opening', worker: null });
    lane.session.personalSubstituteSessionLane = 'unrestricted';
    lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
    const legacy = makeDs({ pendingRepo: false, repoCardMessageId: 'om_legacy_picker' });
    legacy.session.sessionId = 'uuid-legacy';
    const { deps, sessionReply } = makeDeps(legacy);
    deps.activeSessions.set(sessionKey(runtimeRoutingAnchor, APP_ID), lane);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(lane.pendingRepo).toBe(false);
    expect(lane.workingDir).toBe('/repos/alpha');
    expect(forkWorker).toHaveBeenCalledWith(lane, { content: 'mock-prompt' }, expect.anything());
    expect(forkWorker).not.toHaveBeenCalledWith(legacy, expect.anything(), expect.anything());
    expect(sessionReply).toHaveBeenCalledOnce();
    expect(sessionReply.mock.calls[0]![1]).toContain('已选择');
    expect(sessionReply.mock.calls.every(call => call[0] === ROOT_ID)).toBe(true);
  });

  it('skip_repo resolves the same personal lane through the value-action path', async () => {
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(ROOT_ID, 'read-only');
    const lane = makeDs({ pendingRepo: true, pendingPrompt: 'read only opening', worker: null });
    lane.session.personalSubstituteSessionLane = 'read-only';
    lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
    const legacy = makeDs({ pendingRepo: false, repoCardMessageId: 'om_legacy_picker' });
    legacy.session.sessionId = 'uuid-legacy';
    const { deps } = makeDeps(legacy);
    deps.activeSessions.set(sessionKey(runtimeRoutingAnchor, APP_ID), lane);

    await handleCardAction(makeSkipEvent(), deps, APP_ID);

    expect(lane.pendingRepo).toBe(false);
    expect(forkWorker).toHaveBeenCalledWith(lane, { content: 'mock-prompt' }, expect.anything());
    expect(forkWorker).not.toHaveBeenCalledWith(legacy, expect.anything(), expect.anything());
  });

  it('pendingRepo selection forks the CLI with the buffered prompt', async () => {
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hello world',
      pendingTurnId: 'om_initial_turn',
      currentReplyTarget: {
        rootMessageId: ROOT_ID,
        turnId: 'om_stale_reply_target',
        updatedAt: new Date().toISOString(),
      },
      worker: null,
    });
    ds.session.workingDirSource = 'bot-default';
    ds.session.riffRepoDirs = ['/stale/riff/repo'];
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(ds.pendingRepo).toBe(false);
    expect(ds.workingDir).toBe('/repos/alpha');
    expect(ds.session.workingDir).toBe('/repos/alpha');
    expect(ds.session.workingDirSource).toBe('pinned');
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(forkWorker).toHaveBeenCalledWith(
      ds,
      { content: 'mock-prompt' },
      { turnId: 'om_initial_turn' },
    );
    // Merge-artifact guard: the buffered-prompt commit must read the bot roster
    // EXACTLY ONCE across the whole transaction. A prior merge left master's
    // pre-fetch (needsPromptContext → getAvailableBots) AND HEAD's inline
    // buildNewTopicCliInput re-fetch both live, so the same repo commit read the
    // roster twice — extra calls plus a snapshot that could straddle the CAS
    // guard. Assert the full-transaction count (not just "not called while the
    // first Promise is pending") so any re-introduced double-read turns red.
    expect(getAvailableBots).toHaveBeenCalledTimes(1);
    expect(ds.pendingTurnId).toBeUndefined();
    expect(ds.session.riffRepoDirs).toBeUndefined();
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('已选择');
    expect(killWorker).not.toHaveBeenCalled();
    // First-spawn (pendingRepo) closes nothing, so no "session closed" card.
    expect(deliverEphemeralOrReply).not.toHaveBeenCalled();
    // The buffered message IS the first real user turn — nothing left pending.
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });

  it('settles a selected opening only after the repo-card fork accepts it', async () => {
    const ds = makeDs({
      hasHistory: false,
      pendingRepo: true,
      pendingPrompt: 'hello world',
      pendingTurnId: 'om_initial_turn',
      worker: null,
    });
    ds.session.initialUserTurnPending = true;
    const { deps } = makeDeps(ds);

    vi.mocked(forkWorker).mockReturnValueOnce(false);
    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingPrompt).toBe('hello world');

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(ds.pendingRepo).toBe(false);
    expect(forkWorker).toHaveBeenCalledTimes(2);
  });

  it('uses the selected CLI snapshot when pendingRepo is submitted from the card', async () => {
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hello world',
      worker: null,
      session: {
        ...makeDs().session,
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
      },
    });
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]?.[2]).toBe('codex');
  });

  // ─── empty start (no buffered user input at all) ─────────────────────────
  //
  // Reached when the session was created by a bare `/repo` (the message IS the
  // command, so pendingPrompt is ''). The CLI must boot idle — NOT with an
  // empty `<user_message>` opening — and leave a durable marker so the user's
  // next real message gets the full new-topic opening context.

  it('pendingRepo card selection with nothing buffered boots the CLI idle and marks the first turn pending', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: '', pendingTurnId: 'om_bare_worktree', worker: null });
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
    // No empty/boilerplate `<user_message>` opening burned on the cold start.
    expect(buildNewTopicCliInput).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(false);
    expect(ds.session.initialUserTurnPending).toBe(true);
    expect(updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('skip_repo with nothing buffered marks the first turn pending too', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: '', worker: null });
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSkipEvent(), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
    expect(ds.session.initialUserTurnPending).toBe(true);
  });

  it('raw-passthrough cold start does NOT mark the first turn pending', async () => {
    // `/goal …` owns the first turn (delivered literally on prompt_ready), so
    // this is not an "empty start awaiting its first user turn".
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: '',
      pendingRawInput: '/goal 发布 onboarding',
      pendingRawTurnId: 'om_goal_first',
      worker: null,
    });
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
    expect(ds.pendingRawInput).toBe('/goal 发布 onboarding');
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });

  it('keeps the raw display text on the buffered follow-up stashed for a raw cold start', async () => {
    // Regression: the builder's displayText (original user text for OnlyLoops's
    // [user] echo) was dropped while staging pendingFollowUpInput at the card
    // commit, so the model received the follow-up but the terminal replay did
    // not show the original text.
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: '',
      pendingRawInput: '/goal 发布 onboarding',
      pendingRawTurnId: 'om_goal_first',
      pendingFollowUps: ['顺手看下 CI'],
      worker: null,
    });
    const { deps } = makeDeps(ds);
    vi.mocked(buildNewTopicCliInput).mockReturnValueOnce({
      content: 'mock-prompt',
      displayText: '顺手看下 CI',
    } as any);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
    expect(ds.pendingFollowUpInput).toMatchObject({
      cliInput: 'mock-prompt',
      displayText: '顺手看下 CI',
    });
  });

  it('mid-session card switch empty-starts the replacement CLI and marks its first turn pending', async () => {
    const ds = makeDs({ pendingRepo: false });
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

    // Displaced session is torn down through the canonical worker-pool
    // closeSession (kills the worker internally), not a bare killWorker.
    expect(closeWorkerPoolSession).toHaveBeenCalledWith('uuid-old');
    expect(killWorker).not.toHaveBeenCalled();
    expect(forkWorker).toHaveBeenCalledWith(ds, '', false);
    expect(ds.hasHistory).toBe(false);
    expect(ds.session.initialUserTurnPending).toBe(true);
  });

  it('pendingRepo selection forwards the complete Codex App sidecar to forkWorker', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: '', pendingTurnId: 'om_group_join', worker: null });
    ds.session.cliId = 'codex-app';
    ds.pendingChatContext = {
      chatId: CHAT_ID,
      name: '【Pippit】【BUG】测试群',
      description: 'https://example.test/issue/detail/123',
      mode: 'group',
      fetchStatus: 'ok',
    };
    const substituteTrigger = {
      target: { userId: 'u_configured' },
      observedMention: { name: 'Observed Person', userId: 'u_configured' },
      disclosure: 'prefix' as const,
    };
    ds.pendingSubstituteTrigger = substituteTrigger;
    const codexAppInput = {
      text: '',
      additionalContext: {
        botmux_substitute_policy: { kind: 'application' as const, value: 'fixed policy' },
        botmux_substitute_target: { kind: 'untrusted' as const, value: 'observed identity' },
      },
    };
    vi.mocked(buildNewTopicCliInput).mockReturnValueOnce({ content: 'mock-prompt', codexAppInput });
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(vi.mocked(forkWorker).mock.calls[0]![1]).toEqual({
      content: 'mock-prompt',
      codexAppInput,
    });
    expect(vi.mocked(forkWorker).mock.calls[0]![2]).toEqual({ turnId: 'om_group_join' });
    expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]![11]).toEqual(expect.objectContaining({
      substituteTrigger,
      chatContext: expect.objectContaining({
        chatId: CHAT_ID,
        description: 'https://example.test/issue/detail/123',
      }),
    }));
    expect(ds.pendingChatContext).toBeUndefined();
  });

  it('preserves group-join provenance and caller through the repo picker without other buffered input', async () => {
    const groupJoinContext = {
        event: 'chat.bot_added' as const,
        larkAppId: APP_ID,
        chatId: CHAT_ID,
        turnId: 'om_group_join',
        operatorOpenId: 'ou_inviter',
        gateMatched: true,
      };
    const trustedCaller = { requestLarkAppId: APP_ID, requestUserOpenId: 'ou_inviter' };
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: '',
      pendingTurnId: groupJoinContext.turnId,
      pendingGroupJoinContext: groupJoinContext,
      pendingTrustedCaller: trustedCaller,
      worker: null,
    });
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]?.[11]).toMatchObject({ groupJoinContext });
    expect(forkWorker).toHaveBeenCalledWith(ds, { content: 'mock-prompt' }, {
      turnId: groupJoinContext.turnId, trustedCaller,
    });
    expect(ds.session.initialUserTurnPending).toBeUndefined();
    expect(ds.pendingGroupJoinContext).toBeUndefined();
    expect(ds.pendingTrustedCaller).toBeUndefined();
  });

  it('skip_repo also forwards the complete Codex App sidecar to forkWorker', async () => {
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hello world',
      pendingTurnId: 'om_skip_turn',
      worker: null,
    });
    ds.session.cliId = 'codex-app';
    const substituteTrigger = {
      target: { userId: 'u_configured' },
      observedMention: { name: 'Observed Person', userId: 'u_configured' },
      disclosure: 'prefix' as const,
    };
    ds.pendingSubstituteTrigger = substituteTrigger;
    const codexAppInput = {
      text: 'hello world',
      additionalContext: {
        botmux_substitute_policy: { kind: 'application' as const, value: 'fixed policy' },
        botmux_substitute_target: { kind: 'untrusted' as const, value: 'observed identity' },
      },
    };
    vi.mocked(buildNewTopicCliInput).mockReturnValueOnce({ content: 'mock-prompt', codexAppInput });
    const { deps } = makeDeps(ds);

    await handleCardAction(makeSkipEvent(), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(forkWorker).toHaveBeenCalledWith(
      ds,
      {
        content: 'mock-prompt',
        codexAppInput,
      },
      { turnId: 'om_skip_turn' },
    );
    expect(ds.pendingTurnId).toBeUndefined();
    expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]![11]).toEqual(expect.objectContaining({
      substituteTrigger,
    }));
  });

  it('keeps the pending reservation and opening buffers when forkWorker throws synchronously', async () => {
    const ds = makeDs({
      pendingRepo: true,
      initialStartPending: true,
      pendingPrompt: 'first prompt',
      pendingFollowUps: ['buffered follow-up'],
      worker: null,
    });
    const { deps } = makeDeps(ds);
    vi.mocked(forkWorker).mockImplementationOnce(() => {
      expect(ds.pendingRepo).toBe(true);
      expect(ds.initialStartPending).toBe(true);
      expect(ds.pendingPrompt).toBe('first prompt');
      expect(ds.pendingFollowUps).toEqual(['buffered follow-up']);
      throw new Error('fork preaccept failed');
    });

    await expect(handleCardAction(
      makeSelectEvent('repo_switch', '/repos/alpha'),
      deps,
      APP_ID,
    )).rejects.toThrow('fork preaccept failed');

    expect(ds.pendingRepo).toBe(true);
    expect(ds.initialStartPending).toBe(true);
    expect(ds.pendingPrompt).toBe('first prompt');
    expect(ds.pendingFollowUps).toEqual(['buffered follow-up']);
  });

  it('skip_repo keeps its reservation through roster lookup and cannot resurrect a closed session', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'first prompt', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    const roster = deferred<any[]>();
    vi.mocked(getAvailableBots).mockReturnValueOnce(roster.promise);

    const action = handleCardAction(makeSkipEvent(), deps, APP_ID);
    await vi.waitFor(() => expect(getAvailableBots).toHaveBeenCalledTimes(1));
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingPrompt).toBe('first prompt');

    deps.activeSessions.delete(sessionKey(ROOT_ID, APP_ID));
    ds.session.status = 'closed';
    roster.resolve([]);
    await action;

    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingPrompt).toBe('first prompt');
    expect(ds.pendingTurnId).toBeUndefined();
    expect(ds.repoCardMessageId).toBe('om_card');
    expect(deleteMessage).not.toHaveBeenCalled();
  });

  it('lets a pending plain selection win over a concurrent skip_repo during prompt preparation', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hello world', worker: null });
    const { deps } = makeDeps(ds);
    let releaseBots: (() => void) | undefined;
    vi.mocked(getAvailableBots).mockImplementationOnce(() => new Promise(resolve => {
      releaseBots = () => resolve([]);
    }));

    const first = handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(releaseBots).toBeTruthy());
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingRepoCommitInFlight).toBe(true);

    const late = await handleCardAction(makeSkipEvent(), deps, APP_ID);
    expect(late?.toast?.content).toContain('已有一个 worktree 正在创建');
    expect(forkWorker).not.toHaveBeenCalled();

    releaseBots!();
    await first;

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.workingDir).toBe('/repos/alpha');
    expect(ds.pendingRepo).toBe(false);
    expect(ds.pendingRepoCommitInFlight).toBe(false);
  });

  it('lets skip_repo win over a concurrent plain selection during prompt preparation', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hello world', worker: null });
    const { deps } = makeDeps(ds);
    let releaseBots: (() => void) | undefined;
    vi.mocked(getAvailableBots).mockImplementationOnce(() => new Promise(resolve => {
      releaseBots = () => resolve([]);
    }));

    const first = handleCardAction(makeSkipEvent(), deps, APP_ID);
    await vi.waitFor(() => expect(releaseBots).toBeTruthy());
    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingRepoCommitInFlight).toBe(true);

    const late = await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);
    expect(late?.toast?.content).toContain('已有一个 worktree 正在创建');
    expect(forkWorker).not.toHaveBeenCalled();

    releaseBots!();
    await first;

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.pendingRepoCommitInFlight).toBe(false);
  });

  it('holds the pending claim through post-fork confirmation so a second card click cannot mid-session-switch', async () => {
    // Regression: previously pendingRepoCommitInFlight was cleared right after
    // forkWorker, while sessionReply was still awaiting. A second card option
    // in that window saw pendingRepo=false + claim released → treated as
    // mid-session switch → killWorker + empty new session.
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hello world',
      pendingTurnId: 'om_first_turn',
      repoCardMessageId: 'om_card',
      worker: null,
    });
    const { deps, sessionReply } = makeDeps(ds);
    let releaseReply: (() => void) | undefined;
    sessionReply.mockImplementation(async () => new Promise<string>(res => {
      releaseReply = () => res('om_confirm');
    }));

    const first = handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(forkWorker).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(releaseReply).toBeTruthy());
    expect(ds.pendingRepo).toBe(false);
    expect(ds.pendingRepoCommitInFlight).toBe(true);
    expect(ds.session.sessionId).toBe('uuid-old');

    const late = await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    // After successful fork the card is marked consumed before confirm reply,
    // so the second click is rejected even while claim is still held.
    expect(late?.toast?.content).toMatch(/失效|最新卡片|仓库已选定|worktree 正在创建|ignore the old card/i);
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(killWorker).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(ds.session.sessionId).toBe('uuid-old');
    expect(ds.workingDir).toBe('/repos/alpha');
    expect(ds.consumedRepoCardMessageIds).toContain('om_card');

    releaseReply!();
    await first;

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.pendingRepoCommitInFlight).toBe(false);
    expect(ds.session.sessionId).toBe('uuid-old');
    await vi.waitFor(() => expect(deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_card'));
    expect(ds.repoCardMessageId).toBeUndefined();
  });

  it('skip_repo does not persist the default $HOME cwd onto session.workingDir', async () => {
    // Regression: skip reused commitRepoSelection which always pinned dirPath.
    // getSessionWorkingDir falls back to $HOME when unset; pinning that lets a
    // sibling bot inherit HOME instead of getting its own repo card.
    const home = homedir();
    vi.mocked(getSessionWorkingDir).mockReturnValueOnce(home);
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hello world',
      pendingTurnId: 'om_skip_home',
      repoCardMessageId: 'om_card',
      worker: null,
    });
    // Explicitly unpinned — the default-dir case.
    ds.workingDir = undefined;
    ds.session.workingDir = undefined;
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeSkipEvent(), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.workingDir).toBeUndefined();
    expect(ds.session.workingDir).toBeUndefined();
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('已直接开启会话');
    await vi.waitFor(() => expect(deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_card'));
  });

  it('returns before pending-card withdrawal settles and still rejects stale clicks', async () => {
    // The callback must complete before the card-withdraw request settles, or
    // Feishu can observe a missing/late ACK after the original card disappears.
    // The local consume mark, rather than the network request, keeps stale
    // clicks from entering the mid-session switch path.
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hello world',
      pendingTurnId: 'om_first_turn',
      repoCardMessageId: 'om_card',
      worker: null,
    });
    // Simulate a live worker after the first fork so a mid-session path would
    // call killWorker if the stale click were allowed through.
    vi.mocked(forkWorker).mockImplementationOnce((session) => {
      (session as any).worker = { killed: false, send: vi.fn() };
    });
    const { deps } = makeDeps(ds);
    let releaseDelete: (() => void) | undefined;
    vi.mocked(deleteMessage).mockImplementationOnce(() => new Promise<boolean>(res => {
      releaseDelete = () => res(false); // withdraw "failed" / no-op
    }) as any);

    const first = handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);
    const returnedBeforeWithdrawStarted = first.then(() => !vi.mocked(deleteMessage).mock.calls.length);
    await vi.waitFor(() => expect(forkWorker).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(releaseDelete).toBeTruthy());
    // Consume is local and synchronous before the background delete.
    expect(ds.consumedRepoCardMessageIds).toContain('om_card');
    expect(ds.session.sessionId).toBe('uuid-old');

    const lateWhileDeletePending = await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    expect(lateWhileDeletePending?.toast?.content).toMatch(/失效|最新卡片|仓库已选定|worktree 正在创建|ignore the old card/i);
    expect(killWorker).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).toHaveBeenCalledTimes(1);

    releaseDelete!();
    await first;
    expect(await returnedBeforeWithdrawStarted).toBe(true);
    expect(ds.pendingRepoCommitInFlight).toBe(false);
    expect(ds.session.sessionId).toBe('uuid-old');
    expect(ds.workingDir).toBe('/repos/alpha');

    // After claim release, Feishu may still show the card (delete returned false).
    // Consume mark alone must keep rejecting.
    const lateAfter = await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    expect(lateAfter?.toast?.content).toMatch(/失效|最新卡片|仓库已选定|ignore the old card/i);
    expect(killWorker).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.sessionId).toBe('uuid-old');
  });

  it('returns before a mid-session card withdrawal settles', async () => {
    const ds = makeDs();
    ds.session.workingDir = '/repos/gamma';
    const { deps } = makeDeps(ds);
    let releaseDelete: (() => void) | undefined;
    vi.mocked(deleteMessage).mockImplementationOnce(() => new Promise<boolean>(res => {
      releaseDelete = () => res(false);
    }) as any);

    const action = handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    const returnedBeforeWithdrawStarted = action.then(() => !vi.mocked(deleteMessage).mock.calls.length);
    await vi.waitFor(() => expect(releaseDelete).toBeTruthy());

    releaseDelete!();
    await action;
    expect(await returnedBeforeWithdrawStarted).toBe(true);
    expect(ds.workingDir).toBe('/repos/beta');
    expect(ds.consumedRepoCardMessageIds).toContain('om_card');
  });

  it('defers current-repo skip-card withdrawal until the action returns', async () => {
    const ds = makeDs();
    const { deps } = makeDeps(ds);

    const action = handleCardAction(makeSkipEvent(), deps, APP_ID);
    const returnedBeforeWithdrawStarted = action.then(() => !vi.mocked(deleteMessage).mock.calls.length);

    await action;
    expect(await returnedBeforeWithdrawStarted).toBe(true);
    await vi.waitFor(() => expect(deleteMessage).toHaveBeenCalledWith(APP_ID, 'om_card'));
    expect(ds.repoCardMessageId).toBeUndefined();
  });

  it('keeps the first-spawn session when confirm sessionReply throws (card still marked consumed)', async () => {
    // Sibling window: sessionReply throws → finally releases claim, card may
    // still be visible. Consume mark must still reject the second click.
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hello world',
      pendingTurnId: 'om_first_turn',
      repoCardMessageId: 'om_card',
      worker: null,
    });
    vi.mocked(forkWorker).mockImplementationOnce((session) => {
      (session as any).worker = { killed: false, send: vi.fn() };
    });
    const { deps, sessionReply } = makeDeps(ds);
    sessionReply.mockRejectedValueOnce(new Error('reply boom'));

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.pendingRepoCommitInFlight).toBe(false);
    expect(ds.consumedRepoCardMessageIds).toContain('om_card');
    expect(ds.workingDir).toBe('/repos/alpha');

    const late = await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    expect(late?.toast?.content).toMatch(/失效|最新卡片|仓库已选定|ignore the old card/i);
    expect(killWorker).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.sessionId).toBe('uuid-old');
  });

  it('keeps pending buffers and releases the claim when forkWorker throws, then allows retry', async () => {
    const pendingFollowUps = ['buffered follow-up'];
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hello world',
      pendingFollowUps,
      pendingTurnId: 'om_buffered_turn',
      worker: null,
    });
    const { deps } = makeDeps(ds);
    vi.mocked(forkWorker).mockImplementationOnce(() => { throw new Error('fork boom'); });

    await expect(
      handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID),
    ).rejects.toThrow('fork boom');

    expect(ds.pendingRepo).toBe(true);
    expect(ds.pendingRepoCommitInFlight).toBe(false);
    expect(ds.pendingPrompt).toBe('hello world');
    expect(ds.pendingFollowUps).toBe(pendingFollowUps);
    expect(ds.pendingTurnId).toBe('om_buffered_turn');
    expect(deleteMessage).not.toHaveBeenCalled();

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);

    expect(forkWorker).toHaveBeenCalledTimes(2);
    expect(ds.pendingRepo).toBe(false);
    expect(ds.pendingRepoCommitInFlight).toBe(false);
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.pendingFollowUps).toBeUndefined();
    expect(ds.pendingTurnId).toBeUndefined();
  });

  it('mid-session selection closes the old session and forks a fresh one', async () => {
    const ds = makeDs(); // no pendingRepo
    ds.session.workingDir = '/repos/gamma'; // old session's actual repo
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

    expect(killWorker).not.toHaveBeenCalled();
    expect(closeWorkerPoolSession).toHaveBeenCalledWith('uuid-old');
    expect(ds.session.sessionId).toMatch(/^uuid-new-/);
    expect(ds.workingDir).toBe('/repos/beta');
    expect(ds.session.workingDir).toBe('/repos/beta');
    expect(ds.session.durablePrimaryPredecessor).toBeUndefined();
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(vi.mocked(forkWorker).mock.calls[0]![1]).toBe('');
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('已切换');
    // The displaced session gets a "session closed" card (Option C safety net)
    // so its context stays visible/recoverable instead of vanishing silently.
    expect(deliverEphemeralOrReply).toHaveBeenCalledTimes(1);
    const closedCard = vi.mocked(deliverEphemeralOrReply).mock.calls[0]![2] as string;
    expect(closedCard).toContain('uuid-old');
    // Regression guard: the closed card must carry the OLD session's repo, NOT
    // the switch target — otherwise `claude --resume` reopens it in the wrong cwd.
    expect(closedCard).toContain('gamma');
    expect(closedCard).not.toContain('beta');
    expect(ds.repoCardMessageId).toBeUndefined();
    expect(ds.consumedRepoCardMessageIds).toContain('om_card');
  });

  it('persists the primary predecessor before starting the replacement worker', async () => {
    const registration = vi.spyOn(primaryContracts, 'sessionContractPrimary').mockReturnValue({} as never);
    try {
      const ds = makeDs();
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
      const { deps } = makeDeps(ds);
      let persisted: typeof ds.session.durablePrimaryPredecessor;
      const observedAtFork: Array<typeof persisted> = [];
      vi.mocked(updateSession).mockImplementationOnce(session => {
        persisted = session.durablePrimaryPredecessor;
      });
      vi.mocked(forkWorker).mockImplementationOnce(() => {
        observedAtFork.push(persisted);
      });

      await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

      expect(forkWorker).toHaveBeenCalledOnce();
      expect(observedAtFork).toEqual([predecessor]);
      expect(ds.session.durablePrimaryPredecessor).toEqual(predecessor);
    } finally { registration.mockRestore(); }
  });

  it('keeps the old ZMX session and repo card active when authoritative teardown is refused', async () => {
    const ds = makeDs();
    ds.session.backendType = 'zmx';
    ds.session.workingDir = '/repos/gamma';
    const oldSession = ds.session;
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(teardownAuthoritativePersistentBackingBeforeClose).mockImplementationOnce(() => {
      throw new Error('ownership probe unavailable');
    });

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

    expect(teardownAuthoritativePersistentBackingBeforeClose).toHaveBeenCalledWith(ds);
    expect(killWorker).not.toHaveBeenCalled();
    expect(closeSession).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.session).toBe(oldSession);
    expect(ds.session.status).toBe('active');
    expect(ds.session.workingDir).toBe('/repos/gamma');
    expect(ds.repoCardMessageId).toBe('om_card');
    expect(ds.consumedRepoCardMessageIds).toBeUndefined();
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('ownership probe unavailable');
  });

  it('mid-session claims the card before confirm await so a second click cannot double kill/fork', async () => {
    // Regression: mid-session used to mark consumed only after sessionReply.
    // Park the "已切换" reply; a second click on the same card must toast and
    // not kill/create/fork again.
    const ds = makeDs();
    ds.session.workingDir = '/repos/gamma';
    const { deps, sessionReply } = makeDeps(ds);
    let releaseReply: (() => void) | undefined;
    sessionReply.mockImplementation(async (_root, text) => {
      if (typeof text === 'string' && text.includes('已切换') && !releaseReply) {
        return new Promise<string>(res => { releaseReply = () => res('om_switched'); });
      }
      return 'om_reply';
    });

    const first = handleCardAction(makeSelectEvent('repo_switch', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(forkWorker).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(releaseReply).toBeTruthy());
    // Card must already be claimed before the hung confirm reply.
    expect(ds.repoCardMessageId).toBeUndefined();
    expect(ds.consumedRepoCardMessageIds).toContain('om_card');
    expect(ds.session.sessionId).toMatch(/^uuid-new-/);
    const sessionAfterFirst = ds.session.sessionId;

    const late = await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    expect(late?.toast?.content).toMatch(/失效|最新卡片|仓库已选定|ignore the old card/i);
    expect(killWorker).not.toHaveBeenCalled();
    expect(closeWorkerPoolSession).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.sessionId).toBe(sessionAfterFirst);
    expect(ds.workingDir).toBe('/repos/alpha');

    releaseReply!();
    await first;
    expect(killWorker).not.toHaveBeenCalled();
    expect(closeWorkerPoolSession).toHaveBeenCalledTimes(1);
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.session.sessionId).toBe(sessionAfterFirst);
  });

  it('rejects a card click after restart-like state (no live repoCardMessageId)', async () => {
    // P2: consumed list is in-memory; after daemon restart both it and
    // repoCardMessageId are empty. Old Feishu cards must still be rejected.
    const ds = makeDs({ repoCardMessageId: undefined, consumedRepoCardMessageIds: undefined });
    ds.session.workingDir = '/repos/gamma';
    const { deps } = makeDeps(ds);

    const late = await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    expect(late?.toast?.content).toMatch(/失效|最新卡片|仓库已选定|ignore the old card/i);
    expect(killWorker).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.session.sessionId).toBe('uuid-old');
    expect(ds.session.workingDir).toBe('/repos/gamma');
  });

  it('mid-session chat selection preserves scope and the original message root', async () => {
    const originalRoot = 'om_original_chat_start';
    const ds = makeDs({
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
      session: {
        ...makeDs().session,
        scope: 'chat',
        rootMessageId: originalRoot,
      },
    });
    ds.session.currentReplyTarget = ds.currentReplyTarget;
    ds.session.replyThreadAliases = ds.replyThreadAliases;
    ds.session.streamCardReplyTargetKey = 'thread:om_old_reply_topic';
    ds.session.workingDir = '/repos/gamma';
    const activeSessions = new Map([[sessionKey(CHAT_ID, APP_ID), ds]]);
    const sessionReply = vi.fn(async () => 'om_reply');
    const deps: CardHandlerDeps = {
      activeSessions,
      sessionReply,
      lastRepoScan: new Map([[CHAT_ID, PROJECTS]]),
    };
    const event = {
      ...makeSelectEvent('repo_switch', '/repos/beta'),
      action: {
        option: '/repos/beta',
        value: { key: 'repo_switch' as const, root_id: CHAT_ID },
      },
    };

    const oldSession = ds.session;
    await handleCardAction(event, deps, APP_ID);

    expect(createSession).toHaveBeenCalledWith(
      CHAT_ID,
      originalRoot,
      'beta (main)',
      'group',
      'chat',
      expect.objectContaining({ source: 'ordinary-feishu', replaces: oldSession }),
    );
    expect(ds.session.scope).toBe('chat');
    expect(ds.session.rootMessageId).toBe(originalRoot);
    expect(ds.currentReplyTarget).toBeUndefined();
    expect(ds.replyThreadAliases).toBeUndefined();
    expect(ds.streamCardReplyTargetKey).toBeUndefined();
    expect(ds.session.currentReplyTarget).toBeUndefined();
    expect(ds.session.replyThreadAliases).toBeUndefined();
    expect(ds.session.streamCardReplyTargetKey).toBeUndefined();
    const persisted = vi.mocked(updateSession).mock.calls.find(
      ([s]) => s.sessionId.startsWith('uuid-new-'),
    )?.[0];
    expect(persisted).toEqual(expect.objectContaining({
      scope: 'chat',
      rootMessageId: originalRoot,
    }));
  });

  it('holds the canonical anchor lock across mid-session close and replacement publication', async () => {
    const ds = makeDs();
    const { deps } = makeDeps(ds);
    const close = deferred<any>();
    vi.mocked(closeWorkerPoolSession).mockReturnValueOnce(close.promise);

    const switching = handleCardAction(
      makeSelectEvent('repo_switch', '/repos/beta'),
      deps,
      APP_ID,
    );
    await vi.waitFor(() => expect(closeWorkerPoolSession).toHaveBeenCalledWith('uuid-old'));

    let contenderEntered = false;
    const contender = withActiveSessionKeyLock(
      deps.activeSessions,
      sessionKey(ROOT_ID, APP_ID),
      () => {
        contenderEntered = true;
        return deps.activeSessions.get(sessionKey(ROOT_ID, APP_ID));
      },
    );
    await Promise.resolve();
    expect(contenderEntered).toBe(false);

    close.resolve({ ok: true, outcome: 'closed', alreadyClosed: false });
    await switching;
    const ownerAfterSwitch = await contender;
    expect(contenderEntered).toBe(true);
    expect(ownerAfterSwitch).toBe(ds);
    expect(ds.session.sessionId).toMatch(/^uuid-new-/);
  });

  it('ignores a keyless dropdown (option + root_id, no repo_switch/repo_worktree key)', async () => {
    // Security seal: a hand-crafted card (e.g. via `botmux send --card-json`) can
    // supply a bare `option + value.root_id` with no recognized key. It must NOT
    // fall through to a plain switch — otherwise it drives the session's working
    // dir to an attacker-picked path. botmux's own cards always set the key.
    const ds = makeDs(); // no pendingRepo
    ds.session.workingDir = '/repos/gamma';
    const { deps } = makeDeps(ds);

    await handleCardAction({
      operator: { open_id: OWNER },
      action: { option: '/etc', value: { root_id: ROOT_ID } },
      context: { open_message_id: 'om_card' },
    }, deps, APP_ID);

    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.workingDir).not.toBe('/etc');
    expect(ds.session.workingDir).toBe('/repos/gamma');
  });
});

describe('repo select card — worktree open', () => {
  it('rejects a live Riff worktree picker before create or push side effects', async () => {
    const ds = makeDs({
      pendingRepo: false,
      initConfig: { backendType: 'riff' } as any,
      session: { ...makeDs().session, backendType: 'riff' },
    });
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);

    expect(createRepoWorktree).not.toHaveBeenCalled();
    expect(pushWorktreeBranch).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).not.toBe(true);
    expect(vi.mocked(sessionReply).mock.calls.map(c => c[1]).join()).toContain('/close');
  });

  it('rejects a stale direct single-select picker before any worktree side effect', async () => {
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hi',
      worker: null,
      repoCardMessageId: 'om_current_picker',
    });
    const { deps, sessionReply } = makeDeps(ds);

    const result = await handleCardAction(
      makeSelectEvent('repo_worktree', '/repos/alpha'),
      deps,
      APP_ID,
    );

    expect(result?.toast?.type).toBe('warning');
    expect(createRepoWorktree).not.toHaveBeenCalled();
    expect(pushWorktreeBranch).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).not.toBe(true);
  });

  it('runAutoWorktreeCommit bails when pendingRepo was consumed mid-build (e.g. notifier adopt)', async () => {
    // A takeover (Codex-notifier「继续处理」, etc.) can consume pendingRepo while
    // the up-to-30s worktree build runs. The late completion must NOT funnel into
    // commitRepoSelection and kill+replace the just-adopted session.
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: { killed: false } as any });
    const { deps } = makeDeps(ds);
    const d = deferred<{ dir: string }>();
    vi.mocked(maybeCreateDefaultWorktree).mockReturnValueOnce(d.promise as any);

    const run = runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      activeSessions: deps.activeSessions,
      notify: vi.fn(),
    });
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(true));

    // Simulate the takeover consuming pendingRepo while git runs.
    ds.pendingRepo = false;
    d.resolve({ dir: '/repos/alpha-wt' });
    await run;

    // Guard fired: no commit, no fork/kill, workingDir untouched.
    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.workingDir).toBeUndefined();
    expect(ds.worktreeCreating).toBe(false);
  });

  it('runAutoWorktreeCommit fail-closes when the sandbox is on and the worktree cannot be created', async () => {
    // The oncall file sandbox binds workingDir read-write to the real host dir, so a
    // fallback to the real default dir on a worktree failure would be a sandbox
    // escape. The session must be REFUSED (closed), not degraded to the real dir.
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    const notify = vi.fn();
    vi.mocked(maybeCreateDefaultWorktree).mockRejectedValueOnce(
      new AutoWorktreeFailClosedError('默认目录不是 git 仓库（或暂时无法确认）'),
    );

    await runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      activeSessions: deps.activeSessions,
      notify,
    });

    // No spawn in the real default dir.
    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    // The never-started pending session was closed and removed from the map.
    expect(ds.pendingRepo).toBe(false);
    expect(deps.activeSessions.get(sessionKey(ROOT_ID, APP_ID))).toBeUndefined();
    expect(closeSession).toHaveBeenCalledWith('uuid-old');
    // The user got a fail-closed notice naming the dir and the reason — not a
    // "fell back to the default dir" notice.
    expect(notify).toHaveBeenCalledTimes(1);
    const notice = notify.mock.calls[0]![0] as string;
    expect(notice).toContain('文件沙盒已开启');
    expect(notice).toContain('/repos/alpha');
    expect(notice).not.toContain('已回退');
    expect(ds.worktreeCreating).toBe(false);
  });

  it('runAutoWorktreeCommit redacts group notices and passes redactPaths when hideLocalAddresses is on (#4961)', async () => {
    // The group/topic audience is public even for an admin operator: the
    // fail-closed refusal must not name baseDir or the path-bearing reason, and
    // the service ctx must carry the redaction decision for its own templates.
    const restoreResolver = setHideLocalAddressesResolver(() => true);
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', hideLocalAddresses: true },
      resolvedAllowedUsers: ['ou_owner'],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    try {
      const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, chatType: 'group' });
      const { deps } = makeDeps(ds);
      const notify = vi.fn();
      vi.mocked(maybeCreateDefaultWorktree).mockRejectedValueOnce(
        new AutoWorktreeFailClosedError('fatal: cannot create /repos/alpha-wt/.git: Permission denied'),
      );

      await runAutoWorktreeCommit({
        ds,
        anchor: ROOT_ID,
        larkAppId: APP_ID,
        baseDir: '/repos/alpha',
        operatorOpenId: OWNER,
        activeSessions: deps.activeSessions,
        notify,
      });

      expect(vi.mocked(maybeCreateDefaultWorktree).mock.calls[0]?.[2]).toMatchObject({ redactPaths: true });
      const notice = notify.mock.calls[0]![0] as string;
      expect(notice).not.toContain('/repos/alpha');
      expect(notice).not.toContain('/repos/alpha-wt');
      expect(notice).toContain('Permission denied');
    } finally {
      restoreResolver();
      vi.mocked(getBot).mockImplementation(() => ({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' },
        resolvedAllowedUsers: [],
        botName: 'testbot',
        botOpenId: 'ou_bot',
      }) as any);
    }
  });

  it('runAutoWorktreeCommit keeps raw paths for a strict admin in a private chat (#4961)', async () => {
    const restoreResolver = setHideLocalAddressesResolver(() => true);
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', hideLocalAddresses: true },
      resolvedAllowedUsers: [OWNER],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    try {
      const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, chatType: 'p2p' });
      const { deps } = makeDeps(ds);
      const notify = vi.fn();
      vi.mocked(maybeCreateDefaultWorktree).mockRejectedValueOnce(
        new AutoWorktreeFailClosedError('默认目录不是 git 仓库（或暂时无法确认）'),
      );

      await runAutoWorktreeCommit({
        ds,
        anchor: ROOT_ID,
        larkAppId: APP_ID,
        baseDir: '/repos/alpha',
        operatorOpenId: OWNER,
        activeSessions: deps.activeSessions,
        notify,
      });

      expect(vi.mocked(maybeCreateDefaultWorktree).mock.calls[0]?.[2]).toMatchObject({ redactPaths: false });
      const notice = notify.mock.calls[0]![0] as string;
      expect(notice).toContain('/repos/alpha');
    } finally {
      restoreResolver();
      vi.mocked(getBot).mockImplementation(() => ({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' },
        resolvedAllowedUsers: [],
        botName: 'testbot',
        botOpenId: 'ou_bot',
      }) as any);
    }
  });

  it('runAutoWorktreeCommit fail-closed does NOT close a session whose pendingRepo was consumed mid-build (takeover)', async () => {
    // Same mid-build takeover window as the success-path bail test, but with a
    // FAIL-CLOSED rejection: a notifier adoption consumes pendingRepo and starts
    // its own live session while the (slow, failing) worktree build runs. The
    // late refusal must NOT closeSession / publishClosedSessionPatch the freshly
    // adopted session — that would kill a live session the user just started.
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: { killed: false } as any });
    const { deps } = makeDeps(ds);
    const notify = vi.fn();
    const worktree = pendingWorktreeFailure();

    const run = runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      activeSessions: deps.activeSessions,
      notify,
    });
    await worktree.started;
    expect(ds.worktreeCreating).toBe(true);

    // Simulate the takeover consuming pendingRepo and owning the session.
    ds.pendingRepo = false;
    worktree.reject(new AutoWorktreeFailClosedError('git fetch failed'));
    await run;

    // The adopted session is untouched: not closed, still in the map, no
    // refusal notice (the adopted session IS running — "session refused" would
    // be a lie), no fork/kill from this path.
    expect(closeSession).not.toHaveBeenCalled();
    expect(deps.activeSessions.get(sessionKey(ROOT_ID, APP_ID))).toBe(ds);
    expect(notify).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).toBe(false);
  });

  it('runAutoWorktreeCommit fail-closed does NOT close a session taken over WHILE the refusal notice is in flight', async () => {
    // P2 review: the refusal cleanup used to run AFTER `await notify()`. The
    // pendingRepo guard only proved ownership when the notice STARTED — a notifier
    // adoption can consume pendingRepo while the network notice is in flight and
    // start its own live session on this same ds. The post-await cleanup then
    // deleted the freshly-adopted session from activeSessions and marked its
    // durable record closed, orphaning the adopted worker (the exact race the
    // preceding guard exists to prevent). The cleanup must re-check pendingRepo
    // after the await — the cleanup itself is synchronous, so the recheck makes
    // refusal+cleanup atomic with respect to the takeover.
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: { killed: false } as any });
    const { deps } = makeDeps(ds);
    const notice = deferred<unknown>();
    const notify = vi.fn(() => notice.promise);
    vi.mocked(maybeCreateDefaultWorktree).mockRejectedValueOnce(
      new AutoWorktreeFailClosedError('默认目录不是 git 仓库（或暂时无法确认）'),
    );

    const run = runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      activeSessions: deps.activeSessions,
      notify,
    });

    // Wait until the refusal notice is IN FLIGHT (ownership held, cleanup not yet run).
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    expect(closeSession).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true);

    // Simulate the notifier adoption consuming pendingRepo while the notice is
    // in flight, then let the notice settle.
    ds.pendingRepo = false;
    notice.resolve(undefined);
    await run;

    // The adopted session is untouched: not closed, still in the map, no closed
    // patch — the recheck after the await caught the takeover.
    expect(closeSession).not.toHaveBeenCalled();
    expect(deps.activeSessions.get(sessionKey(ROOT_ID, APP_ID))).toBe(ds);
    expect(publishClosedSessionPatch).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).toBe(false);
  });

  it('runAutoWorktreeCommit freezes the sandbox decision BEFORE the worktree build and hands the snapshot to the gate', async () => {
    // R2: the fail-closed gate and the later fork must consume ONE sandbox
    // snapshot. runAutoWorktreeCommit freezes the decision on the session
    // (freezeSessionSandboxDecision) before any git/notice await, and passes
    // the frozen values to maybeCreateDefaultWorktree via sandboxSnapshot.
    // A dashboard sandbox toggle landing during the build then changes neither.
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', sandbox: true },
      resolvedAllowedUsers: [],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    const notify = vi.fn();
    const gateCtx: any = {};
    vi.mocked(maybeCreateDefaultWorktree).mockImplementationOnce(async (_app, _dir, ctx) => {
      Object.assign(gateCtx, ctx);
      return { dir: '/repos/alpha-wt' };
    });

    await runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      activeSessions: deps.activeSessions,
      notify,
    });

    // The freeze ran and recorded the decision on the session.
    expect(freezeSessionSandboxDecision).toHaveBeenCalledTimes(1);
    expect(ds.session.sandbox).toBe(true);
    // The gate received the FROZEN snapshot (not a live-config re-read).
    expect(gateCtx.sandboxSnapshot).toEqual({ sandbox: true, cliId: ds.session.cliId, backendType: ds.session.backendType });
    // The freeze happened BEFORE the gate (no live-config window between them).
    const freezeOrder = vi.mocked(freezeSessionSandboxDecision).mock.invocationCallOrder[0]!;
    const gateOrder = vi.mocked(maybeCreateDefaultWorktree).mock.invocationCallOrder[0]!;
    expect(freezeOrder).toBeLessThan(gateOrder);
  });

  it('runAutoWorktreeCommit: sandbox off→on flip while the worktree build/notice is in flight cannot sandbox the degraded real dir', async () => {
    // Regression for the fail-open window: freeze OFF → the gate degrades to the
    // real default dir → a dashboard PUT /api/bot-sandbox flips the LIVE config
    // ON mid-build. The fork must still see the frozen OFF decision; otherwise
    // the worker would start the oncall sandbox (workingDir bound read-write)
    // on the real default dir the gate degraded to.
    let liveSandbox = false;
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', sandbox: liveSandbox },
      resolvedAllowedUsers: [],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    let snapshotSeen: any;
    vi.mocked(maybeCreateDefaultWorktree).mockImplementationOnce(async (_app, baseDir, ctx: any) => {
      snapshotSeen = { ...ctx.sandboxSnapshot };
      liveSandbox = true;                 // toggle lands while the build/notice is in flight
      return { dir: baseDir };            // degraded (the gate judged on the frozen OFF value)
    });
    let sandboxAtFork: unknown = 'not-forked';
    vi.mocked(forkWorker).mockImplementationOnce(((forked: DaemonSession) => {
      // forkWorker re-runs the (idempotent) freeze with the LIVE config first.
      freezeSessionSandboxDecision(forked, getBot(APP_ID).config as any);
      sandboxAtFork = forked.session.sandbox;
      return true;
    }) as any);

    await runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      activeSessions: deps.activeSessions,
      notify: vi.fn(),
    });

    expect(snapshotSeen.sandbox).toBe(false);
    expect(getBot(APP_ID).config.sandbox).toBe(true); // the flip really happened
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(sandboxAtFork).toBe(false);                // fork consumed the SAME frozen snapshot
  });

  it('runAutoWorktreeCommit records the degrade verdict on the session (persisted) BEFORE the fork', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    vi.mocked(maybeCreateDefaultWorktree).mockImplementationOnce(async (_app, baseDir) => ({ dir: baseDir }));
    let markerAtFork: unknown;
    vi.mocked(forkWorker).mockImplementationOnce(((forked: DaemonSession) => {
      markerAtFork = forked.session.autoWorktreeFallbackDir;
      return true;
    }) as any);

    await runAutoWorktreeCommit({
      ds, anchor: ROOT_ID, larkAppId: APP_ID, baseDir: '/repos/alpha',
      activeSessions: deps.activeSessions, notify: vi.fn(),
    });

    expect(markerAtFork).toBe('/repos/alpha');
    expect(updateSession).toHaveBeenCalledWith(expect.objectContaining({ autoWorktreeFallbackDir: '/repos/alpha' }));
  });

  it('runAutoWorktreeCommit does NOT mark a session that got a real worktree', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    await runAutoWorktreeCommit({
      ds, anchor: ROOT_ID, larkAppId: APP_ID, baseDir: '/repos/alpha',
      activeSessions: deps.activeSessions, notify: vi.fn(),
    });
    expect(ds.session.autoWorktreeFallbackDir).toBeUndefined();
  });

  it('double click starts ONE background creation and commits once', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    const d = deferred<{ path: string; branch: string; baseRef: string }>();
    vi.mocked(createRepoWorktree).mockReturnValue(d.promise as any);

    const first = await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    const second = await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);

    expect(createRepoWorktree).toHaveBeenCalledTimes(1);
    expect(createRepoWorktree).toHaveBeenCalledWith('/repos/alpha', { slug: 'repo-test' });
    expect(first?.toast?.content).toContain('正在创建');
    expect(second?.toast?.content).toContain('已有一个 worktree 正在创建');
    expect(ds.worktreeCreating).toBe(true);

    d.resolve({ path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master' });
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.workingDir).toBe('/repos/alpha-wt-1');
    expect(ds.session.workingDir).toBe('/repos/alpha-wt-1');
    expect(ds.pendingRepo).toBe(false);
    const replies = sessionReply.mock.calls.map(c => c[1]).join();
    expect(replies).toContain('worktree 已创建');
    // The redundant "已选择" confirmation is suppressed in the worktree flow —
    // the "worktree 已创建：…" line above is the single message the user sees.
    expect(replies).not.toContain('已选择');
  });

  it('blocks a plain switch while git runs — and does NOT commit when the session moved on out-of-band', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    const d = deferred<{ path: string; branch: string; baseRef: string }>();
    vi.mocked(createRepoWorktree).mockReturnValue(d.promise as any);

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    // While git runs, a plain repo pick bounces off the worktree lock…
    const res = await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    expect(res?.toast?.content).toContain('已有一个 worktree 正在创建');
    expect(forkWorker).not.toHaveBeenCalled();
    // …but a non-repo path (e.g. /close + respawn) can still replace the
    // session — the generation guard must catch that.
    ds.session = { ...ds.session, sessionId: 'replaced-out-of-band' };
    ds.pendingRepo = false;

    d.resolve({ path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master' });
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    // Generation guard: no fork, no kill, workingDir untouched.
    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.workingDir).toBeUndefined();
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('未自动切换');
  });

  it('re-checks the generation AFTER the created notice — a plain switch landing during the reply wins', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(createRepoWorktree).mockResolvedValue({ path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master' });
    // The created notice is a Lark round-trip; a plain selection (NOT gated by
    // worktreeCreating) can consume pendingRepo in that window. Simulate it
    // from inside the reply itself.
    vi.mocked(deps.sessionReply).mockImplementation(async (_root, text) => {
      if (typeof text === 'string' && text.includes('worktree 已创建：') && ds.pendingRepo) ds.pendingRepo = false;
      return 'om_reply';
    });

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    // The post-reply guard must catch the swap: no fork, no kill, no switch.
    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.workingDir).toBeUndefined();
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('未自动切换');
  });

  it('blocks a plain switch while the worktree commit is preparing the prompt (post-guard window)', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree).mockResolvedValue({ path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master' });
    // Park the worktree commit inside prompt prep — AFTER its final generation
    // check. This is the window where an ungated plain switch used to
    // double-fork (close the session, then the worktree fork resumes on top).
    let releaseBots: (() => void) | undefined;
    vi.mocked(getAvailableBots).mockImplementationOnce(() => new Promise(res => { releaseBots = () => res([]); }));

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(releaseBots).toBeTruthy());

    // The plain switch must bounce off the lock instead of interleaving.
    const res = await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
    expect(res?.toast?.content).toContain('已有一个 worktree 正在创建');
    expect(killWorker).not.toHaveBeenCalled();

    releaseBots!();
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.workingDir).toBe('/repos/alpha-wt-1');
  });

  it('aborts the pending fork when the session is replaced during prompt prep (last-line defence)', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree).mockResolvedValue({ path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master' });
    // A non-repo interleaver (e.g. /close + respawn) swaps the session while
    // prompt prep awaits — the repo lock can't see it, the final check must.
    vi.mocked(getAvailableBots).mockImplementationOnce(async () => {
      ds.session = { ...ds.session, sessionId: 'replaced-mid-prep' };
      return [];
    });

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(forkWorker).not.toHaveBeenCalled();
  });

  it('does NOT switch when the session is /close\'d while git runs (identity guard)', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    const d = deferred<{ path: string; branch: string; baseRef: string }>();
    vi.mocked(createRepoWorktree).mockReturnValue(d.promise as any);

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    // /close deletes the active-map entry but mutates neither sessionId nor
    // pendingRepo — identity against the map is the only tell.
    deps.activeSessions.delete(sessionKey(ROOT_ID, APP_ID));

    d.resolve({ path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master' });
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(forkWorker).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('未自动切换');
  });

  it('aborts the pending fork when the session is /close\'d during prompt prep (last-line defence)', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree).mockResolvedValue({ path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master' });
    // The close lands inside commitSelection's prompt prep — past every
    // earlier guard; only the pre-fork identity check can stop the fork.
    vi.mocked(getAvailableBots).mockImplementationOnce(async () => {
      deps.activeSessions.delete(sessionKey(ROOT_ID, APP_ID));
      return [];
    });

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(forkWorker).not.toHaveBeenCalled();
  });

  it('reports a switch failure as such — the worktree DOES exist on disk', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(createRepoWorktree).mockResolvedValue({ path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master' });
    vi.mocked(forkWorker).mockImplementationOnce(() => { throw new Error('fork boom'); });

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    const replies = sessionReply.mock.calls.map(c => c[1]).join();
    expect(replies).toContain('自动切换失败');
    expect(replies).toContain('fork boom');
    // NOT a creation failure — retrying as one would trip "already exists".
    expect(replies).not.toContain('创建 worktree 失败');
  });

  it('auto-worktree completion submits chat context for an empty group-join prompt', async () => {
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: '',
      pendingTurnId: 'om_group_join_worktree',
      worker: null,
    });
    ds.pendingChatContext = {
      chatId: CHAT_ID,
      name: '【Pippit】【BUG】测试群',
      description: 'https://example.test/issue/detail/123',
      mode: 'group',
      fetchStatus: 'ok',
    };
    const groupJoinContext = {
        event: 'chat.bot_added' as const,
        larkAppId: APP_ID,
        chatId: CHAT_ID,
        turnId: 'om_group_join_worktree',
        operatorOpenId: 'ou_inviter',
        gateMatched: true,
      };
    ds.pendingGroupJoinContext = groupJoinContext;
    const trustedCaller = { requestLarkAppId: APP_ID, requestUserOpenId: 'ou_inviter' };
    ds.pendingTrustedCaller = trustedCaller;
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree).mockResolvedValue({
      path: '/repos/alpha-wt-1', branch: 'wt/1', baseRef: 'origin/master',
    });

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(buildNewTopicCliInput).toHaveBeenCalled();
    expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]![0]).toBe('');
    expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]![11]).toMatchObject({
      chatContext: { chatId: CHAT_ID },
      groupJoinContext,
    });
    expect(forkWorker).toHaveBeenCalledWith(
      ds,
      { content: 'mock-prompt' },
      { turnId: 'om_group_join_worktree', trustedCaller },
    );
    expect(ds.session.initialUserTurnPending).toBeUndefined();
  });

  it('creation failure replies an error and releases the in-flight lock', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(createRepoWorktree).mockRejectedValue(new Error('fetch blew up'));

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true); // still recoverable — card stays
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('fetch blew up');
  });

  it('multi-select creates all selected repos under one parent path and opens that parent', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(createRepoWorktree)
      .mockResolvedValueOnce({ path: '/repos/feat-multi/alpha', branch: 'feat/multi', baseRef: 'origin/master' })
      .mockResolvedValueOnce({ path: '/repos/feat-multi/beta', branch: 'feat/multi', baseRef: 'origin/master' });

    const res = await handleCardAction(makeWorktreeSubmitEvent('feat/multi', ['/repos/alpha', '/repos/beta']), deps, APP_ID);
    expect(res?.toast?.content).toContain('正在创建');
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(createRepoWorktree).toHaveBeenCalledTimes(2);
    expect(createRepoWorktree).toHaveBeenNthCalledWith(1, '/repos/alpha', {
      branch: 'feat/multi',
      slug: undefined,
      worktreePath: '/repos/feat-multi/alpha',
    });
    expect(createRepoWorktree).toHaveBeenNthCalledWith(2, '/repos/beta', {
      branch: 'feat/multi',
      slug: undefined,
      worktreePath: '/repos/feat-multi/beta',
    });
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.workingDir).toBe('/repos/feat-multi');
    expect(ds.session.workingDir).toBe('/repos/feat-multi');
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('worktree 已创建');
  });

  it('Riff multi-repo pushes every branch and preserves the user-selected repo order', async () => {
    vi.mocked(getBot).mockImplementation(() => ({
      config: {
        larkAppId: APP_ID,
        larkAppSecret: 'secret',
        cliId: 'riff',
        backendType: 'riff',
      },
      resolvedAllowedUsers: [],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    ds.session.cliId = 'riff';
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree)
      .mockResolvedValueOnce({ path: '/repos/feat-riff/alpha', branch: 'feat/riff-alpha', baseRef: 'origin/master' })
      .mockResolvedValueOnce({ path: '/repos/feat-riff/beta', branch: 'feat/riff-beta', baseRef: 'origin/master' });

    await handleCardAction(makeWorktreeSubmitEvent('feat/riff', ['/repos/alpha', '/repos/beta']), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(pushWorktreeBranch).toHaveBeenCalledTimes(2);
    expect(pushWorktreeBranch).toHaveBeenNthCalledWith(1, '/repos/feat-riff/alpha', 'feat/riff-alpha');
    expect(pushWorktreeBranch).toHaveBeenNthCalledWith(2, '/repos/feat-riff/beta', 'feat/riff-beta');
    expect(ds.session.riffRepoDirs).toEqual([
      '/repos/feat-riff/alpha',
      '/repos/feat-riff/beta',
    ]);
  });

  it('uses the reconciled CLI/backend pair when deciding whether to push a worktree branch', async () => {
    vi.mocked(getBot).mockImplementation(() => ({
      config: {
        larkAppId: APP_ID,
        larkAppSecret: 'secret',
        cliId: 'codex-app',
        backendType: 'riff',
      },
      resolvedAllowedUsers: [],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    const invalidNonRiffDs = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    invalidNonRiffDs.session.cliId = 'codex-app';
    const { deps: invalidDeps } = makeDeps(invalidNonRiffDs);
    vi.mocked(createRepoWorktree).mockResolvedValueOnce({
      path: '/repos/codex-app-wt', branch: 'feat/codex-app', baseRef: 'origin/master',
    });

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), invalidDeps, APP_ID);
    await vi.waitFor(() => expect(invalidNonRiffDs.worktreeCreating).toBe(false));
    expect(pushWorktreeBranch).not.toHaveBeenCalled();

    vi.clearAllMocks();
    vi.mocked(getBot).mockImplementation(() => ({
      config: {
        larkAppId: APP_ID,
        larkAppSecret: 'secret',
        cliId: 'riff',
        backendType: 'pty',
      },
      resolvedAllowedUsers: [],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    const invalidRiffDs = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    invalidRiffDs.session.cliId = 'riff';
    const { deps: riffDeps } = makeDeps(invalidRiffDs);
    vi.mocked(createRepoWorktree).mockResolvedValueOnce({
      path: '/repos/riff-wt', branch: 'feat/riff-local', baseRef: 'origin/master',
    });

    await handleCardAction(makeSelectEvent('repo_worktree', '/repos/alpha'), riffDeps, APP_ID);
    await vi.waitFor(() => expect(invalidRiffDs.worktreeCreating).toBe(false));
    expect(pushWorktreeBranch).toHaveBeenCalledOnce();
    expect(pushWorktreeBranch).toHaveBeenCalledWith('/repos/riff-wt', 'feat/riff-local');
  });

  it('stamps multi-repo Riff directories on the fresh mid-session replacement', async () => {
    vi.mocked(getBot).mockImplementation(() => ({
      config: {
        larkAppId: APP_ID,
        larkAppSecret: 'secret',
        cliId: 'riff',
        backendType: 'riff',
      },
      resolvedAllowedUsers: [],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    const ds = makeDs();
    const oldSession = ds.session;
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree)
      .mockResolvedValueOnce({ path: '/repos/mid-riff/alpha', branch: 'feat/mid-alpha', baseRef: 'origin/master' })
      .mockResolvedValueOnce({ path: '/repos/mid-riff/beta', branch: 'feat/mid-beta', baseRef: 'origin/master' });

    await handleCardAction(makeWorktreeSubmitEvent('feat/mid', ['/repos/alpha', '/repos/beta']), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(closeWorkerPoolSession).toHaveBeenCalledWith('uuid-old');
    expect(ds.session).not.toBe(oldSession);
    expect(oldSession.riffRepoDirs).toBeUndefined();
    expect(ds.session.riffRepoDirs).toEqual([
      '/repos/mid-riff/alpha',
      '/repos/mid-riff/beta',
    ]);
    expect(forkWorker).toHaveBeenCalledTimes(1);
  });

  it('redacts the worktree_created path in the repo-card flow for a group when hideLocalAddresses is on (#4961)', async () => {
    const restoreResolver = setHideLocalAddressesResolver(() => true);
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', hideLocalAddresses: true },
      resolvedAllowedUsers: ['ou_owner'],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    try {
      const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, chatType: 'group' });
      const { deps, sessionReply } = makeDeps(ds);
      vi.mocked(createRepoWorktree).mockResolvedValueOnce({
        path: '/repos/alpha-wt-secret', branch: 'feat/redact', baseRef: 'origin/master',
      });

      await handleCardAction(makeWorktreeSubmitEvent('feat/redact', ['/repos/alpha']), deps, APP_ID);
      await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

      const replies = sessionReply.mock.calls.map((c: any[]) => String(c[1])).join('\n');
      expect(replies).not.toContain('/repos/alpha-wt-secret');
      expect(replies).not.toContain('/repos/alpha');
      expect(replies).toContain('feat/redact');
    } finally {
      restoreResolver();
      vi.mocked(getBot).mockImplementation(() => ({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' },
        resolvedAllowedUsers: [],
        botName: 'testbot',
        botOpenId: 'ou_bot',
      }) as any);
    }
  });

  it('scrubs the mid-session closed card on the visible fallback for a thread group (#4961 P1)', async () => {
    // Positive control: an ACTIVE session (pendingRepo:false) running in an old
    // worktree. Switching via the wt card closes it and posts a closed card
    // whose 工作目录 row + resume command carry the old absolute path. The
    // ephemeral attempt is private to the operator; force its visible reply
    // callback and assert the card handed to sessionReply is redacted.
    const restoreResolver = setHideLocalAddressesResolver(() => true);
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', hideLocalAddresses: true },
      resolvedAllowedUsers: ['ou_owner'],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    vi.mocked(deliverEphemeralOrReply).mockImplementationOnce(
      async (_ds: unknown, _op: unknown, _content: unknown, _type: unknown, reply?: () => Promise<unknown>) => {
        await reply?.();
      },
    );
    try {
      const oldDir = '/data00/secret-old-wt-abc';
      const ds = makeDs({
        pendingRepo: false,
        worker: { killed: false, send: vi.fn() } as any,
        chatType: 'group',
        scope: 'thread',
        workingDir: oldDir,
      });
      ds.session.workingDir = oldDir;
      const { deps, sessionReply } = makeDeps(ds);
      vi.mocked(createRepoWorktree).mockResolvedValueOnce({
        path: '/repos/alpha-new-wt', branch: 'wt/new', baseRef: 'origin/master',
      });

      await handleCardAction(makeWorktreeSubmitEvent('wt/new', ['/repos/alpha']), deps, APP_ID);
      await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

      const allReplies = sessionReply.mock.calls.map(c => String(c[1])).join('\n');
      expect(allReplies).not.toContain(oldDir);
    } finally {
      restoreResolver();
      vi.mocked(getBot).mockImplementation(() => ({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' },
        resolvedAllowedUsers: [],
        botName: 'testbot',
        botOpenId: 'ou_bot',
      }) as any);
    }
  });

  it('reads official form multi-select values from action.form_value and creates all selected repos', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree)
      .mockResolvedValueOnce({ path: '/repos/feat-selected/alpha', branch: 'feat/selected', baseRef: 'origin/master' })
      .mockResolvedValueOnce({ path: '/repos/feat-selected/beta', branch: 'feat/selected', baseRef: 'origin/master' });

    await handleCardAction(makeWorktreeSubmitEvent('feat/selected', ['/repos/alpha', '/repos/beta']), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(createRepoWorktree).toHaveBeenCalledTimes(2);
    expect(createRepoWorktree).toHaveBeenNthCalledWith(1, '/repos/alpha', {
      branch: 'feat/selected',
      slug: undefined,
      worktreePath: '/repos/feat-selected/alpha',
    });
    expect(createRepoWorktree).toHaveBeenNthCalledWith(2, '/repos/beta', {
      branch: 'feat/selected',
      slug: undefined,
      worktreePath: '/repos/feat-selected/beta',
    });
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.workingDir).toBe('/repos/feat-selected');
  });

  it('multi-select without explicit branch uses the default slug parent and child naming', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree)
      .mockResolvedValueOnce({ path: '/repos/repo-test/alpha', branch: 'repo-test', baseRef: 'origin/master' })
      .mockResolvedValueOnce({ path: '/repos/repo-test/beta', branch: 'repo-test', baseRef: 'origin/master' });

    const res = await handleCardAction(makeWorktreeSubmitEvent('', ['/repos/alpha', '/repos/beta']), deps, APP_ID);
    expect(res?.toast?.content).toContain('正在创建');
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(createRepoWorktree).toHaveBeenCalledTimes(2);
    expect(createRepoWorktree).toHaveBeenNthCalledWith(1, '/repos/alpha', {
      branch: undefined,
      slug: 'repo-test',
      worktreePath: '/repos/repo-test/alpha',
    });
    expect(createRepoWorktree).toHaveBeenNthCalledWith(2, '/repos/beta', {
      branch: undefined,
      slug: 'repo-test',
      worktreePath: '/repos/repo-test/beta',
    });
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(ds.workingDir).toBe('/repos/repo-test');
  });

  it('rejects empty repo_worktree_paths from the official form value', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);

    const res = await handleCardAction(makeWorktreeSubmitEvent('feat/empty', []), deps, APP_ID);

    expect(res?.toast?.type).toBe('error');
    expect(res?.toast?.content).toContain('至少选择一个仓库');
    expect(createRepoWorktree).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).not.toBe(true);
  });

  it('rejects missing repo_worktree_paths and does not fall back to standalone multi-select options', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    const event = {
      operator: { open_id: OWNER },
      action: {
        value: { action: 'repo_worktree_submit', root_id: ROOT_ID },
        form_value: { repo_worktree_branch: 'feat/missing' },
        options: ['/repos/alpha', '/repos/beta'],
      },
      context: { open_message_id: 'om_card' },
    };

    const res = await handleCardAction(event, deps, APP_ID);

    expect(res?.toast?.type).toBe('error');
    expect(res?.toast?.content).toContain('至少选择一个仓库');
    expect(createRepoWorktree).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).not.toBe(true);
  });

  it('rejects multi-select repos that map to the same child directory before creating worktrees', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const duplicateProjects: ProjectInfo[] = [
      { name: 'same', path: '/repos/team-a/same', type: 'repo', branch: 'master' },
      { name: 'same', path: '/repos/team-b/same', type: 'repo', branch: 'main' },
    ];
    const { deps } = makeDeps(ds, duplicateProjects);

    const res = await handleCardAction(makeWorktreeSubmitEvent('feat/collision', ['/repos/team-a/same', '/repos/team-b/same']), deps, APP_ID);

    expect(res?.toast?.type).toBe('error');
    expect(res?.toast?.content).toContain('相同 worktree 子目录');
    expect(res?.toast?.content).toContain('same');
    expect(createRepoWorktree).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).not.toBe(true);
  });

  it('single selection from the new form keeps the existing single-repo path convention and passes branch', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);
    vi.mocked(createRepoWorktree).mockResolvedValue({ path: '/repos/alpha-feat-one', branch: 'feat/one', baseRef: 'origin/master' });

    await handleCardAction(makeWorktreeSubmitEvent('feat/one', ['/repos/alpha']), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(createRepoWorktree).toHaveBeenCalledWith('/repos/alpha', {
      branch: 'feat/one',
      slug: undefined,
      worktreePath: undefined,
    });
    expect(ds.workingDir).toBe('/repos/alpha-feat-one');
  });

  it('rejects a stale worktree form before slug generation or git work', async () => {
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'hi',
      worker: null,
      repoCardMessageId: 'om_current_picker',
    });
    const { deps, sessionReply } = makeDeps(ds);

    const result = await handleCardAction(
      makeWorktreeSubmitEvent('feat/stale', ['/repos/alpha']),
      deps,
      APP_ID,
    );

    expect(result?.toast?.type).toBe('warning');
    expect(createRepoWorktree).not.toHaveBeenCalled();
    expect(pushWorktreeBranch).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).not.toBe(true);
  });

  it('worktree_toggle_mode flips the persisted picker mode and re-sends a fresh repo card', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, repoCardMessageId: 'om_old_card' });
    ds.session.pendingRepoSetup = { mode: 'picker', prompt: 'hi', repoCardMessageId: 'om_old_card' };
    const { deps, sessionReply } = makeDeps(ds);
    const event = {
      operator: { open_id: OWNER },
      action: { value: { action: 'worktree_toggle_mode', root_id: ROOT_ID } },
      context: { open_message_id: 'om_old_card' },
    };

    const res = await handleCardAction(event, deps, APP_ID);

    expect(res?.toast?.type).toBe('info');
    // persisted the flipped mode (config undefined → true)
    expect(vi.mocked(applyConfigField)).toHaveBeenCalledWith('app_test', expect.objectContaining({ configKey: 'worktreeMultiPicker' }), true);
    // withdrew the old card and posted a fresh interactive repo card
    expect(vi.mocked(deleteMessage)).toHaveBeenCalledWith('app_test', 'om_old_card');
    const interactiveCall = sessionReply.mock.calls.find(c => c[2] === 'interactive');
    expect(interactiveCall).toBeDefined();
    expect(ds.repoCardMessageId).toBe('om_reply');
    expect(ds.session.pendingRepoSetup.repoCardMessageId).toBe('om_reply');
    expect(createRepoWorktree).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.worktreeCreating).not.toBe(true);
  });

  it('rejects a stale worktree mode toggle before config, publish, or deletion', async () => {
    const ds = makeDs({ pendingRepo: true, worker: null, repoCardMessageId: 'om_current_picker' });
    const { deps, sessionReply } = makeDeps(ds);

    const result = await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: { action: 'worktree_toggle_mode', root_id: ROOT_ID } },
      context: { open_message_id: 'om_old_picker' },
    }, deps, APP_ID);

    expect(result?.toast?.type).toBe('warning');
    expect(applyConfigField).not.toHaveBeenCalled();
    expect(sessionReply).not.toHaveBeenCalled();
    expect(deleteMessage).not.toHaveBeenCalled();
    expect(ds.repoCardMessageId).toBe('om_current_picker');
  });

  it('keeps the old picker authoritative when replacement publication fails', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, repoCardMessageId: 'om_old_card' });
    ds.session.pendingRepoSetup = { mode: 'picker', prompt: 'hi', repoCardMessageId: 'om_old_card' };
    const { deps, sessionReply } = makeDeps(ds);
    sessionReply.mockRejectedValueOnce(new Error('publish unavailable'));

    const result = await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: { action: 'worktree_toggle_mode', root_id: ROOT_ID } },
      context: { open_message_id: 'om_old_card' },
    }, deps, APP_ID);

    expect(result?.toast?.type).toBe('error');
    expect(ds.repoCardMessageId).toBe('om_old_card');
    expect(ds.session.pendingRepoSetup.repoCardMessageId).toBe('om_old_card');
    expect(deleteMessage).not.toHaveBeenCalled();
  });

  it('keeps the old picker authoritative when the replacement id cannot persist', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, repoCardMessageId: 'om_old_card' });
    ds.session.pendingRepoSetup = { mode: 'picker', prompt: 'hi', repoCardMessageId: 'om_old_card' };
    const { deps } = makeDeps(ds);
    vi.mocked(updateSession).mockImplementationOnce(() => {
      throw new Error('picker id save unavailable');
    });

    const result = await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: { action: 'worktree_toggle_mode', root_id: ROOT_ID } },
      context: { open_message_id: 'om_old_card' },
    }, deps, APP_ID);

    expect(result?.toast?.type).toBe('error');
    expect(ds.repoCardMessageId).toBe('om_old_card');
    expect(ds.session.pendingRepoSetup.repoCardMessageId).toBe('om_old_card');
    expect(deleteMessage).not.toHaveBeenCalled();
  });

  it('worktree_toggle_mode requires canOperate — a non-operator (even the pending-session owner) cannot flip bot config', async () => {
    // It writes bot-level worktreeMultiPicker (bots.json), so it must NOT ride
    // the pendingRepoOwnerException that lets talk-only users start their own session.
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, repoCardMessageId: 'om_card' });
    const { deps } = makeDeps(ds);
    vi.mocked(canOperate).mockReturnValueOnce(false); // non-operator
    const event = {
      operator: { open_id: OWNER }, // session owner, but NOT an operator
      action: { value: { action: 'worktree_toggle_mode', root_id: ROOT_ID } },
      context: { open_message_id: 'om_card' },
    };

    const res = await handleCardAction(event, deps, APP_ID);

    expect(res?.toast).toBeUndefined();                // sensitive gate blocks silently (logs only)
    expect(vi.mocked(applyConfigField)).not.toHaveBeenCalled(); // no bot-config write
    expect(vi.mocked(deleteMessage)).not.toHaveBeenCalled();
  });

  it('close_worktree_confirm executes against the exact personal lane through command handling', async () => {
    const runtimeRoutingAnchor = personalSubstituteSessionRoutingAnchor(ROOT_ID, 'read-only');
    const lane = makeDs({ workingDir: '/repos/alpha-wt-task', worker: null });
    lane.session.sessionId = 'uuid-read-only-lane';
    lane.session.personalSubstituteSessionLane = 'read-only';
    lane.runtimeRoutingAnchor = runtimeRoutingAnchor;
    const legacy = makeDs({ workingDir: '/repos/alpha-wt-task', worker: null });
    legacy.session.sessionId = 'uuid-unrestricted-legacy';
    const { deps } = makeDeps(legacy);
    deps.activeSessions.set(sessionKey(runtimeRoutingAnchor, APP_ID), lane);
    const confirmationState = createHash('sha256').update(JSON.stringify({
      sessionId: lane.session.sessionId,
      worktreeDir: resolve('/repos/alpha-wt-task'),
      siblingSessionIds: [], safetyFingerprint: 'clean-state', invokerOpenId: OWNER,
    })).digest('hex');

    const res = await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: {
        action: 'close_worktree_confirm', root_id: ROOT_ID,
        session_id: lane.session.sessionId, invoker_open_id: OWNER,
        confirmation_state: confirmationState,
      } },
      context: { open_message_id: 'om_card' },
    }, deps, APP_ID);

    expect(res?.toast?.type).toBe('success');
    expect(closeWorkerPoolSession).toHaveBeenCalledWith(
      lane.session.sessionId,
      expect.objectContaining({ explicitClose: true }),
    );
    expect(closeWorkerPoolSession).not.toHaveBeenCalledWith(legacy.session.sessionId, expect.anything());
  });

  it('close_worktree_confirm rejects a non-operator before running the destructive command', async () => {
    const ds = makeDs({ workingDir: '/repos/alpha-wt-task' });
    const { deps } = makeDeps(ds);
    vi.mocked(canOperate).mockReturnValueOnce(false);

    const res = await handleCardAction({
      operator: { open_id: 'ou_stranger' },
      action: { value: {
        action: 'close_worktree_confirm',
        root_id: ROOT_ID,
        session_id: ds.session.sessionId,
        invoker_open_id: OWNER,
      } },
      context: { open_message_id: 'om_card' },
    }, deps, APP_ID);

    expect(res?.toast?.type).toBe('error');
    expect(res?.toast?.content).toContain('操作员');
    expect(closeWorkerPoolSession).not.toHaveBeenCalled();
    expect(removeRepoWorktree).not.toHaveBeenCalled();
  });

  it('close_worktree_confirm is pinned to the operator who requested the confirmation', async () => {
    const ds = makeDs({ workingDir: '/repos/alpha-wt-task' });
    const { deps } = makeDeps(ds);

    const res = await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: {
        action: 'close_worktree_confirm',
        root_id: ROOT_ID,
        session_id: ds.session.sessionId,
        invoker_open_id: 'ou_other_operator',
      } },
      context: { open_message_id: 'om_card' },
    }, deps, APP_ID);

    expect(res?.toast?.type).toBe('error');
    expect(res?.toast?.content).toContain('发起本次确认');
    expect(closeWorkerPoolSession).not.toHaveBeenCalled();
    expect(removeRepoWorktree).not.toHaveBeenCalled();
  });

  it('close_worktree_confirm fails closed in durable primary before local close or worktree deletion', async () => {
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    try {
      const ds = makeDs({ workingDir: '/repos/alpha-wt-task' });
      const { deps, sessionReply } = makeDeps(ds);

      const res = await handleCardAction({
        operator: { open_id: OWNER },
        action: { value: {
          action: 'close_worktree_confirm',
          root_id: ROOT_ID,
          session_id: ds.session.sessionId,
          invoker_open_id: OWNER,
          confirmation_state: 'unsafe',
        } },
        context: { open_message_id: 'om_card' },
      }, deps, APP_ID);

      expect(res?.toast?.type).toBe('success');
      expect(closeWorkerPoolSession).not.toHaveBeenCalled();
      expect(removeRepoWorktree).not.toHaveBeenCalled();
      expect(sessionReply).toHaveBeenCalledWith(
        ROOT_ID,
        expect.stringContaining('已拒绝本地关闭'),
        undefined,
        APP_ID,
        'om_card',
      );
    } finally {
      delete process.env.BOTMUX_COORDINATION_MODE;
    }
  });

  it('get_write_link 破例：非 operator 点击得到「无操作权限」toast，而非像其它敏感动作那样静默', async () => {
    // 与上面的 worktree_toggle_mode 对照：敏感门控默认静默 block（仅日志），但
    //「获取操作链接」是用户主动点的取权动作，静默会让人以为按钮坏了 —— 破例给提示。
    const ds = makeDs({ worker: null });
    const { deps } = makeDeps(ds);
    vi.mocked(canOperate).mockReturnValueOnce(false); // non-operator
    const event = {
      operator: { open_id: 'ou_stranger' },
      action: { value: { action: 'get_write_link', root_id: ROOT_ID } },
      context: { open_message_id: 'om_card' },
    };

    const res = await handleCardAction(event, deps, APP_ID);

    expect(res?.toast?.type).toBe('warning');
    expect(res?.toast?.content).toContain('没有操作权限');
    expect(vi.mocked(deliverWriteLinkCard)).not.toHaveBeenCalled(); // 门控就拦下，未投递
  });

  it('rolls back already-created worktrees when a later repo in the batch fails', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(createRepoWorktree)
      .mockResolvedValueOnce({ path: '/repos/feat-multi/alpha', branch: 'feat/multi', baseRef: 'origin/master' })
      .mockRejectedValueOnce(new Error('boom on beta'));

    await handleCardAction(makeWorktreeSubmitEvent('feat/multi', ['/repos/alpha', '/repos/beta']), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(createRepoWorktree).toHaveBeenCalledTimes(2);
    // the first repo's worktree (already on disk) is rolled back, not leaked
    expect(removeRepoWorktree).toHaveBeenCalledTimes(1);
    expect(removeRepoWorktree).toHaveBeenCalledWith('/repos/alpha', '/repos/feat-multi/alpha');
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true); // still recoverable — card stays
    const replies = sessionReply.mock.calls.map(c => c[1]).join();
    expect(replies).toContain('回滚');
    expect(replies).toContain('boom on beta');
  });
});

describe('auto-worktree detached commit admission', () => {
  it('fails closed when the preserved target subdirectory is absent', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'delayed first turn', worker: null });
    const { deps } = makeDeps(ds);
    const notify = vi.fn();
    vi.mocked(maybeCreateDefaultWorktree).mockResolvedValueOnce({ dir: '/repos/alpha-wt' });

    await runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha/packages/app',
      prompt: 'delayed first turn',
      activeSessions: deps.activeSessions,
      notify,
      force: true,
      targetSubdir: 'packages/app',
    });

    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('packages/app'));
  });

  it('keeps an explicit failed worktree start actionable while pending', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'delayed first turn', worker: null });
    const { deps } = makeDeps(ds);
    const notify = vi.fn();
    vi.mocked(maybeCreateDefaultWorktree).mockRejectedValueOnce(new Error('cannot create worktree'));

    await runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      prompt: 'delayed first turn',
      activeSessions: deps.activeSessions,
      notify,
      force: true,
    });

    expect(ds.pendingRepo).toBe(true);
    expect(ds.worker).toBeNull();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('cannot create worktree'));
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('/repo'));
    // 不再建议「重发 /tw」：thread 入口把 `/tw` 当指令头，在已有会话里只会回「只在新话题第一条生效」。
    for (const call of notify.mock.calls) expect(String(call[0])).not.toContain('/tw');
  });

  it('redacts a space-containing baseDir in the force plain-Error outer notice (Kimi R4 P2-1)', async () => {
    const restoreResolver = setHideLocalAddressesResolver(() => true);
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', hideLocalAddresses: true },
      resolvedAllowedUsers: ['ou_owner'],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    try {
      const baseDir = '/data00/My Secret Dir';
      const ds = makeDs({ pendingRepo: true, pendingPrompt: 'delayed first turn', worker: null, chatType: 'group' });
      const { deps } = makeDeps(ds);
      const notify = vi.fn();
      // A plain (non-WorktreePathError) git error that names the baseDir verbatim.
      vi.mocked(maybeCreateDefaultWorktree).mockRejectedValueOnce(new Error(`git failed at ${baseDir}`));

      await runAutoWorktreeCommit({
        ds,
        anchor: ROOT_ID,
        larkAppId: APP_ID,
        baseDir,
        prompt: 'delayed first turn',
        activeSessions: deps.activeSessions,
        notify,
        force: true,
      });

      // The first notice is the worktree_failed receipt; the second is the
      // generic /repo recovery hint (which legitimately contains "/repo").
      const failedNotice = String(notify.mock.calls[0]![0]);
      expect(failedNotice).toContain('git failed at');
      expect(failedNotice).not.toContain(baseDir);
      // Whitespace truncation must not leave any tail segment of the path.
      expect(failedNotice).not.toContain('Secret');
      expect(failedNotice).not.toContain('Dir');
      expect(failedNotice).not.toMatch(/My Secret/);
      // The recovery hint stays readable.
      expect(notify.mock.calls.map(c => String(c[0])).join('\n')).toContain('/repo');
    } finally {
      restoreResolver();
      vi.mocked(getBot).mockImplementation(() => ({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' },
        resolvedAllowedUsers: [],
        botName: 'testbot',
        botOpenId: 'ou_bot',
      }) as any);
    }
  });

  it('holds the delayed commit/fork behind a same-bot mutation after the caller lease ended', async () => {
    const ds = makeDs({
      pendingRepo: true,
      pendingPrompt: 'delayed first turn',
      worker: null,
    });
    const { deps } = makeDeps(ds);
    const { activeSessions } = deps;
    const worktreeReady = deferred<{ dir: string }>();
    vi.mocked(maybeCreateDefaultWorktree).mockReturnValueOnce(worktreeReady.promise);

    const detached = runAutoWorktreeCommit({
      ds,
      anchor: ROOT_ID,
      larkAppId: APP_ID,
      baseDir: '/repos/alpha',
      prompt: 'delayed first turn',
      activeSessions,
      notify: vi.fn(),
    });
    await vi.waitFor(() => expect(maybeCreateDefaultWorktree).toHaveBeenCalledOnce());

    const finishMutation = deferred<void>();
    const mutation = withBotTurnMutation(APP_ID, () => finishMutation.promise);
    worktreeReady.resolve({ dir: '/repos/alpha-wt' });
    await Promise.resolve();
    await Promise.resolve();
    expect(forkWorker).not.toHaveBeenCalled();

    finishMutation.resolve();
    await Promise.all([mutation, detached]);
    expect(forkWorker).toHaveBeenCalledOnce();
    expect(ds.workingDir).toBe('/repos/alpha-wt');
  });
});

describe('repo select card — manual directory entry', () => {
  let tmpDir: string;
  beforeEach(() => { tmpDir = mkdtempSync(join(tmpdir(), 'botmux-manual-repo-')); });
  afterEach(() => { rmSync(tmpDir, { recursive: true, force: true }); });

  it('pendingRepo manual submit forks the CLI in the typed directory', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'queued task', worker: null });
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeManualEvent(tmpDir), deps, APP_ID);

    expect(ds.pendingRepo).toBe(false);
    expect(ds.workingDir).toBe(tmpDir);
    expect(ds.session.workingDir).toBe(tmpDir);
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(vi.mocked(forkWorker).mock.calls[0]![1]).toEqual({ content: 'mock-prompt' });
    const reply = sessionReply.mock.calls.map(c => c[1]).join();
    expect(reply).toContain('已选择');
    expect(reply).toContain(basename(tmpDir));
    expect(killWorker).not.toHaveBeenCalled();
  });

  it('mid-session manual submit closes the old session and forks a fresh one', async () => {
    const ds = makeDs(); // no pendingRepo
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeManualEvent(tmpDir), deps, APP_ID);

    expect(killWorker).not.toHaveBeenCalled();
    expect(closeWorkerPoolSession).toHaveBeenCalledWith('uuid-old');
    expect(ds.session.sessionId).toMatch(/^uuid-new-/);
    expect(ds.session.workingDir).toBe(tmpDir);
    expect(forkWorker).toHaveBeenCalledTimes(1);
    expect(sessionReply.mock.calls.map(c => c[1]).join()).toContain('已切换');
  });

  it('rejects a non-existent path with an error toast and does not fork', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);

    const res = await handleCardAction(makeManualEvent(join(tmpDir, 'nope-does-not-exist')), deps, APP_ID);

    expect(res?.toast?.type).toBe('error');
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true); // recoverable — card stays
  });

  it('rejects an empty path with an error toast and does not fork', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null });
    const { deps } = makeDeps(ds);

    const res = await handleCardAction(makeManualEvent('   '), deps, APP_ID);

    expect(res?.toast?.type).toBe('error');
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true);
  });

  it('blocks a manual submit while a worktree creation holds the commit lock', async () => {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, worktreeCreating: true });
    const { deps } = makeDeps(ds);

    const res = await handleCardAction(makeManualEvent(tmpDir), deps, APP_ID);

    expect(res?.toast?.content).toContain('已有一个 worktree 正在创建');
    expect(forkWorker).not.toHaveBeenCalled();
    expect(ds.pendingRepo).toBe(true);
  });
});

describe('repo select card — working-directory recovery', () => {
  // forkWorker refused to start this session because its worktree is gone and
  // published the recovery card (om_card). Every way out keeps the SAME session
  // — unlike a mid-session switch on an ordinary card, which closes it.
  const GONE = '/gone/botmux-wt-review-pr-1809';

  function makeRecoveryDs(overrides?: Partial<DaemonSession>): DaemonSession {
    return makeDs({
      pendingRepo: false,
      worker: null,
      workingDir: GONE,
      workingDirRecovery: {
        path: GONE,
        cardMessageId: 'om_card',
        rebuild: { repo: '/repos/alpha', branch: 'wt/review-pr-1809' },
      },
      ...overrides,
    });
  }

  /** Every text the handler posted, joined — replies carry rootId + content first. */
  function repliedText(sessionReply: ReturnType<typeof vi.fn>): string {
    return sessionReply.mock.calls.map(call => String(call[1])).join('\n');
  }

  function makeRebuildEvent(cardId = 'om_card') {
    return {
      operator: { open_id: OWNER },
      action: { value: { action: 'repo_rebuild_worktree', root_id: ROOT_ID } },
      context: { open_message_id: cardId },
    };
  }

  beforeEach(() => {
    vi.mocked(getSessionWorkingDir).mockImplementation((ds?: DaemonSession) => ds?.workingDir ?? '/tmp');
  });
  afterEach(() => {
    vi.mocked(getSessionWorkingDir).mockReset().mockReturnValue('/tmp');
  });

  it('a dropdown switch moves the same session (no close, no new session, no fork)', async () => {
    const ds = makeRecoveryDs();
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

    expect(closeWorkerPoolSession).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect(forkWorker).not.toHaveBeenCalled();
    // Same retirement as /cd: no worker, so the leftover backing pane goes.
    expect(killWorker).toHaveBeenCalledWith(ds);
    expect(ds.session.sessionId).toBe('uuid-old');
    expect(ds.workingDir).toBe('/repos/beta');
    expect(ds.session.workingDir).toBe('/repos/beta');
    expect(ds.workingDirRecovery).toBeUndefined();
    expect(ds.repoCardMessageId).toBeUndefined();
    expect(deps.activeSessions.get(sessionKey(ROOT_ID, APP_ID))).toBe(ds);
    expect(repliedText(sessionReply)).toContain('/repos/beta');
  });

  it('a manually entered directory also keeps the session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-recovery-manual-'));
    try {
      const ds = makeRecoveryDs();
      const { deps } = makeDeps(ds);

      await handleCardAction(makeManualEvent(dir), deps, APP_ID);

      expect(createSession).not.toHaveBeenCalled();
      expect(ds.session.sessionId).toBe('uuid-old');
      expect(ds.session.workingDir).toBe(dir);
      expect(ds.workingDirRecovery).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a card left over after /cd moved the session is retired, not turned into a session switch', async () => {
    const ds = makeRecoveryDs({ workingDir: '/repos/alpha' });
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

    expect(createSession).not.toHaveBeenCalled();
    expect(closeWorkerPoolSession).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.workingDir).toBe('/repos/alpha');
    expect(ds.workingDirRecovery).toBeUndefined();
    expect(repliedText(sessionReply)).toContain('无需再处理');
  });

  it('「重建 worktree」puts the worktree back at its path and resumes the same session there', async () => {
    const ds = makeRecoveryDs();
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(restoreDeletedWorktree).mockResolvedValue({ path: GONE, branch: 'wt/review-pr-1809', baseRef: 'wt/review-pr-1809' });

    const result = await handleCardAction(makeRebuildEvent(), deps, APP_ID);
    expect(result).toMatchObject({ toast: { type: 'info' } });
    await vi.waitFor(() => expect(ds.workingDirRecovery).toBeUndefined());

    expect(restoreDeletedWorktree).toHaveBeenCalledWith({ repo: '/repos/alpha', branch: 'wt/review-pr-1809' }, GONE);
    expect(killWorker).toHaveBeenCalledWith(ds);
    expect(createSession).not.toHaveBeenCalled();
    expect(ds.session.workingDir).toBe(GONE);
    expect(ds.worktreeCreating).toBe(false);
    expect(repliedText(sessionReply)).toContain('wt/review-pr-1809');
  });

  it('redacts the rebuild success/failure receipts for a group when hideLocalAddresses is on (#4961)', async () => {
    const restoreResolver = setHideLocalAddressesResolver(() => true);
    vi.mocked(getBot).mockImplementation(() => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', hideLocalAddresses: true },
      resolvedAllowedUsers: ['ou_owner'],
      botName: 'testbot',
      botOpenId: 'ou_bot',
    }) as any);
    try {
      const ds = makeRecoveryDs();
      const { deps, sessionReply } = makeDeps(ds);
      vi.mocked(restoreDeletedWorktree).mockResolvedValue({ path: GONE, branch: 'wt/review-pr-1809', baseRef: 'wt/review-pr-1809' });

      await handleCardAction(makeRebuildEvent(), deps, APP_ID);
      await vi.waitFor(() => expect(ds.workingDirRecovery).toBeUndefined());

      const okText = repliedText(sessionReply);
      expect(okText).not.toContain(GONE);
      expect(okText).toContain('wt/review-pr-1809');
    } finally {
      restoreResolver();
      vi.mocked(getBot).mockImplementation(() => ({
        config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' },
        resolvedAllowedUsers: [],
        botName: 'testbot',
        botOpenId: 'ou_bot',
      }) as any);
    }
  });

  it('a failed rebuild says why and leaves the card usable', async () => {
    const ds = makeRecoveryDs();
    const { deps, sessionReply } = makeDeps(ds);
    vi.mocked(restoreDeletedWorktree).mockRejectedValue(new Error("'wt/review-pr-1809' is already checked out"));

    await handleCardAction(makeRebuildEvent(), deps, APP_ID);
    await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

    expect(repliedText(sessionReply)).toContain('already checked out');
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.workingDirRecovery?.cardMessageId).toBe('om_card');
    expect(ds.repoCardMessageId).toBe('om_card');
  });

  it('rebuilding is refused for a remote-backend session, like every other recovery outlet', async () => {
    const ds = makeRecoveryDs({ initConfig: { backendType: 'riff' } as any });
    const { deps, sessionReply } = makeDeps(ds);

    await handleCardAction(makeRebuildEvent(), deps, APP_ID);

    expect(restoreDeletedWorktree).not.toHaveBeenCalled();
    expect(killWorker).not.toHaveBeenCalled();
    expect(ds.workingDirRecovery?.cardMessageId).toBe('om_card');
    expect(sessionReply).toHaveBeenCalledTimes(1);
  });

  it('a rebuild click from a stale card does nothing', async () => {
    const ds = makeRecoveryDs();
    const { deps } = makeDeps(ds);

    const result = await handleCardAction(makeRebuildEvent('om_old_card'), deps, APP_ID);

    expect(result).toMatchObject({ toast: { type: 'info' } });
    expect(restoreDeletedWorktree).not.toHaveBeenCalled();
  });

  it('rebuilding needs operate permission (mid-session management action)', async () => {
    vi.mocked(canOperate).mockReturnValueOnce(false);
    const ds = makeRecoveryDs();
    const { deps } = makeDeps(ds);

    await handleCardAction(makeRebuildEvent(), deps, APP_ID);

    expect(restoreDeletedWorktree).not.toHaveBeenCalled();
  });

  describe('a first message whose start was refused (staged opening)', () => {
    // The incident shape: the opening was staged for repo selection, left the
    // picker (no projects → start directly) and forkWorker refused the missing
    // directory. The session is no longer pendingRepo but its opening — queued,
    // setup journal, start gate — still holds it.
    const OPENING = '用一句话回答 1+1 等于几';

    function makeRefusedOpeningDs(sessionOverrides: Record<string, unknown> = {}): DaemonSession {
      const base = makeRecoveryDs();
      return makeRecoveryDs({
        initialStartPending: true,
        pendingPrompt: OPENING,
        pendingTurnId: 'om_opening',
        session: {
          ...base.session,
          queued: true,
          queuedPrompt: OPENING,
          pendingRepoSetup: { mode: 'picker', linkRefMode: 'disabled', prompt: OPENING, turnId: 'om_opening' },
          ...sessionOverrides,
        } as any,
      });
    }

    it('「使用此目录」 starts that message in the chosen directory instead of refusing', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'botmux-recovery-opening-'));
      try {
        const ds = makeRefusedOpeningDs();
        const { deps, sessionReply } = makeDeps(ds);

        await handleCardAction(makeManualEvent(dir), deps, APP_ID);

        expect(repliedText(sessionReply)).not.toContain('待提交');
        expect(forkWorker).toHaveBeenCalledTimes(1);
        expect(vi.mocked(forkWorker).mock.calls[0]![0]).toBe(ds);
        expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]![0]).toBe(OPENING);
        expect(createSession).not.toHaveBeenCalled();
        expect(ds.session.sessionId).toBe('uuid-old');
        expect(ds.workingDir).toBe(dir);
        expect(ds.pendingRepo).toBe(false);
        expect(ds.workingDirRecovery).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('messages queued behind that opening ride along — the opening starts, the queue is kept', async () => {
      const tail = [{ userPrompt: 'second message', turnId: 'om_second' }];
      const ds = makeRefusedOpeningDs({ queuedActivationTail: tail });
      const { deps, sessionReply } = makeDeps(ds);

      await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

      expect(repliedText(sessionReply)).not.toContain('待提交');
      expect(forkWorker).toHaveBeenCalledTimes(1);
      expect(ds.workingDir).toBe('/repos/beta');
      expect(ds.session.queuedActivationTail).toEqual(tail);
    });

    it('「重建 worktree」 rebuilds it and starts that message there', async () => {
      const ds = makeRefusedOpeningDs();
      const { deps, sessionReply } = makeDeps(ds);
      vi.mocked(restoreDeletedWorktree).mockResolvedValue({ path: GONE, branch: 'wt/review-pr-1809', baseRef: 'wt/review-pr-1809' });

      await handleCardAction(makeRebuildEvent(), deps, APP_ID);
      await vi.waitFor(() => expect(forkWorker).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));

      expect(vi.mocked(buildNewTopicCliInput).mock.calls[0]![0]).toBe(OPENING);
      expect(ds.workingDir).toBe(GONE);
      expect(ds.pendingRepo).toBe(false);
      expect(repliedText(sessionReply)).not.toContain('待提交');
      expect(repliedText(sessionReply)).toContain('这条消息开始在那里处理');
    });

    it('「重建 worktree」 on a session still waiting for its repo starts the message there too', async () => {
      // The other refusal shape: the start came from the picker itself (e.g.
      // 「直接开启会话」 into a missing default dir), so pendingRepo never cleared.
      const base = makeRefusedOpeningDs();
      const ds = makeRecoveryDs({ ...base, pendingRepo: true, initialStartPending: false });
      const { deps, sessionReply } = makeDeps(ds);
      vi.mocked(restoreDeletedWorktree).mockResolvedValue({ path: GONE, branch: 'wt/review-pr-1809', baseRef: 'wt/review-pr-1809' });

      await handleCardAction(makeRebuildEvent(), deps, APP_ID);
      await vi.waitFor(() => expect(forkWorker).toHaveBeenCalledTimes(1));

      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe(GONE);
      expect(repliedText(sessionReply)).not.toContain('待提交');
    });

    it('an activation actually in flight still blocks the switch', async () => {
      const ds = makeRefusedOpeningDs({ queuedActivationPending: true });
      const { deps, sessionReply } = makeDeps(ds);

      await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

      expect(repliedText(sessionReply)).toContain('排队中的待办消息');
      expect(repliedText(sessionReply)).toContain('暂不能切换仓库');
      expect(repliedText(sessionReply)).not.toContain('Codex App');
      expect(forkWorker).not.toHaveBeenCalled();
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.pendingRepo).toBe(false);
      expect(ds.workingDir).toBe(GONE);
    });

    it('an unsettled principal-lane turn still blocks the switch', async () => {
      const ds = makeRefusedOpeningDs({ principalLaneQueuedTurns: [{ turnId: 'om_lane' }] });
      const { deps, sessionReply } = makeDeps(ds);

      await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

      expect(repliedText(sessionReply)).toContain('排队中的待办消息');
      expect(repliedText(sessionReply)).toContain('暂不能切换仓库');
      expect(repliedText(sessionReply)).not.toContain('Codex App');
      expect(forkWorker).not.toHaveBeenCalled();
    });

    it('an ordinary repo card (not the recovery card) keeps the owner-specific refusal', async () => {
      const ds = makeRefusedOpeningDs();
      ds.workingDirRecovery = undefined;
      const { deps, sessionReply } = makeDeps(ds);

      await handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);

      expect(repliedText(sessionReply)).toContain('仓库选择');
      expect(repliedText(sessionReply)).toContain('暂不能切换仓库');
      expect(repliedText(sessionReply)).not.toContain('Codex App');
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.pendingRepo).toBe(false);
    });

    it('reports the post-gate blocking owner when a card repo switch loses the mutation gate race', async () => {
      const ds = makeDs({
        pendingRepo: false,
        workingDir: '/repos/alpha',
        repoCardMessageId: 'om_card',
      });
      const { deps, sessionReply } = makeDeps(ds);
      let releaseGate!: () => void;
      const gateHeld = new Promise<void>(resolve => { releaseGate = resolve; });
      const holder = withBotTurnMutation(APP_ID, async () => {
        await gateHeld;
        ds.session.principalLaneQueuedTurns = [{ turnId: 'om_raced_turn' } as any];
      });

      const pending = handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
      await Promise.resolve();
      releaseGate();
      await Promise.all([holder, pending]);

      expect(repliedText(sessionReply)).toContain('排队中的消息');
      expect(repliedText(sessionReply)).toContain('暂不能切换仓库');
      expect(repliedText(sessionReply)).not.toContain('Codex App');
      expect(forkWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe('/repos/alpha');
    });

    it('reports the post-gate blocking owner when a recovery card move loses the mutation gate race', async () => {
      const ds = makeRecoveryDs();
      const { deps, sessionReply } = makeDeps(ds);
      let releaseGate!: () => void;
      const gateHeld = new Promise<void>(resolve => { releaseGate = resolve; });
      const holder = withBotTurnMutation(APP_ID, async () => {
        await gateHeld;
        ds.session.principalLaneQueuedTurns = [{ turnId: 'om_recovery_raced' } as any];
      });

      const pending = handleCardAction(makeSelectEvent('repo_switch', '/repos/beta'), deps, APP_ID);
      await Promise.resolve();
      releaseGate();
      await Promise.all([holder, pending]);

      expect(repliedText(sessionReply)).toContain('排队中的消息');
      expect(repliedText(sessionReply)).toContain('暂不能切换仓库');
      expect(repliedText(sessionReply)).not.toContain('Codex App');
      expect(killWorker).not.toHaveBeenCalled();
      expect(ds.workingDir).toBe(GONE);
      expect(ds.workingDirRecovery?.path).toBe(GONE);
    });
  });

  it('toggling the worktree picker mode keeps the recovery form', async () => {
    const ds = makeRecoveryDs();
    const { deps, sessionReply } = makeDeps(ds);
    sessionReply.mockResolvedValueOnce('om_card_2');

    await handleCardAction({
      operator: { open_id: OWNER },
      action: { value: { action: 'worktree_toggle_mode', root_id: ROOT_ID } },
      context: { open_message_id: 'om_card' },
    }, deps, APP_ID);

    const [, cardJson] = sessionReply.mock.calls.find(([, , msgType]) => msgType === 'interactive')!;
    expect(cardJson).toContain('repo_rebuild_worktree');
    expect(cardJson).not.toContain('skip_repo');
    expect(ds.repoCardMessageId).toBe('om_card_2');
    expect(ds.workingDirRecovery?.cardMessageId).toBe('om_card_2');
  });
});

describe('preparation-stage failure and ownership', () => {
  async function fixture(turnId: string) {
    const ds = makeDs({ pendingRepo: true, pendingPrompt: 'hi', worker: null, pendingTurnId: turnId });
    const { deps } = makeDeps(ds);
    const unifiedBot = () => ({
      config: { larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code', replyCardMode: 'unified' },
      resolvedAllowedUsers: [], botName: 'testbot', botOpenId: 'ou_bot',
    }) as any;
    vi.mocked(getBot).mockImplementation(unifiedBot);
    const client = await import('../src/im/lark/client.js');
    vi.mocked(client.replyMessage).mockResolvedValue(`om_card_${turnId}`);
    vi.mocked(client.updateMessage).mockResolvedValue(undefined);
    const { config: mockedConfig } = await import('../src/config.js');
    const dataDir = mkdtempSync(join(tmpdir(), 'preparation-stage-test-'));
    mockedConfig.session.dataDir = dataDir;
    const { TurnReplyCardStore } = await import('../src/services/turn-reply-card.js');
    const store = new TurnReplyCardStore(dataDir);
    const key = { larkAppId: APP_ID, sessionId: ds.session.sessionId, turnId };
    await store.prepare(key, { mode: 'unified', chatId: CHAT_ID, rootId: ROOT_ID });
    return { ds, deps, client, store, key, dataDir, TurnReplyCardStore };
  }

  it('settles the visible preparation stage on a forced worktree failure', async () => {
    const { ds, deps, store, key, dataDir } = await fixture('om_forced_preparation_failure');
    const notify = vi.fn();
    try {
      vi.mocked(maybeCreateDefaultWorktree).mockRejectedValueOnce(new Error('forced worktree add failed'));
      await runAutoWorktreeCommit({
        ds, anchor: ROOT_ID, larkAppId: APP_ID, baseDir: '/repos/alpha', activeSessions: deps.activeSessions,
        notify, force: true,
      });
      expect(store.read(key)).toMatchObject({ phase: 'ambiguous', messageId: `om_card_${key.turnId}` });
      expect(store.read(key)?.stage).toBeUndefined();
      expect(vi.mocked(maybeCreateDefaultWorktree).mock.calls[0]?.[2]).toMatchObject({
        suppressCreatingNotice: true, suppressFailureNotice: true,
      });
      // The card carries the failure; only the recovery instruction needs text.
      expect(notify).toHaveBeenCalledTimes(1);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it('does not fail the preparation card after ownership is lost during its lock wait', async () => {
    const { ds, deps, client, store, key, dataDir, TurnReplyCardStore } = await fixture('om_takeover_preparation');
    const notify = vi.fn();
    try {
      const worktree = pendingWorktreeFailure();
      const run = runAutoWorktreeCommit({
        ds, anchor: ROOT_ID, larkAppId: APP_ID, baseDir: '/repos/alpha', activeSessions: deps.activeSessions,
        notify,
      });
      await worktree.started;
      expect(client.replyMessage).toHaveBeenCalledTimes(1);
      expect(store.read(key)?.stage).toBe('worktree_preparing');

      const { withFileLock } = await import('../src/utils/file-lock.js');
      const lockEntered = deferred<void>();
      const unlock = deferred<void>();
      const holder = withFileLock((store as any).path(key), async () => {
        lockEntered.resolve();
        await unlock.promise;
      });
      await lockEntered.promise;
      const prepare = vi.spyOn(TurnReplyCardStore.prototype, 'prepare');
      try {
        worktree.reject(new AutoWorktreeFailClosedError('policy fetch failed'));
        await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith(key, expect.anything()));
        ds.pendingRepo = false;
      } finally {
        prepare.mockRestore();
        unlock.resolve();
        await Promise.all([holder, run]);
      }

      expect(closeSession).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(client.updateMessage).not.toHaveBeenCalled();
      expect(store.read(key)).toMatchObject({ phase: 'working', stage: 'worktree_preparing' });
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
});
