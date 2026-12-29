import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __testOnly_resetBotRegistry,
  getBot,
  loadBotConfigs,
  registerBot,
} from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { setIpcAuthSecret, setLarkAppId, startIpcServer } from '../src/core/dashboard-ipc-server.js';
import {
  initCompiledWiki,
  lintCompiledWiki,
  prepareSessionWikiPointer,
  renderWikiL1Index,
  writeWikiInboxNote,
} from '../src/core/wiki/index.js';
import { parseWikiFrontmatter } from '../src/core/wiki/linter.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { logger } from '../src/utils/logger.js';
import {
  BOT_MEMORY_DEFAULT_MUTATION_MAX_BYTES,
  BOT_MEMORY_NOTES_POST_MAX_BYTES,
  BOT_MEMORY_PAGE_PUT_MAX_BYTES,
  handleBotMemoryProxy,
} from '../src/dashboard/bot-memory-proxy.js';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import {
  __botMemoryCompilerBridge,
  abortBotMemoryCompile,
  addBotMemoryNote,
  approveBotMemoryProposal,
  BOT_MEMORY_APP_HEADER,
  BOT_MEMORY_MAX_FILE_BYTES,
  BotMemoryError,
  compileBotMemory,
  defaultBotMemoryTimeZone,
  deleteBotMemoryPage,
  disableBotMemory,
  enableBotMemory,
  getBotMemoryHistory,
  getBotMemoryOverview,
  getBotMemoryPage,
  getBotMemoryProposal,
  inspectGitRepoState,
  isBotMemoryScheduleDue,
  lintBotMemory,
  probeGitHead,
  registerBotMemoryProposalHooks,
  rejectBotMemoryProposal,
  resolveBotMemoryStateDir,
  rollbackBotMemory,
  saveBotMemoryPage,
  setBotMemoryProposalCardRef,
  startBotMemoryScheduler,
  toMemorySlug,
  triggerBotMemoryCompile,
  updateBotMemorySettings,
  __testOnly_resetBotMemoryProposalHooks,
  __testOnly_setBotMemoryStateWriter,
  __testOnly_setMemoryTraceFullReadObserver,
  __testOnly_setProposalAfterCommitHook,
  type BotMemoryAnalyzerFactory,
  type BotMemoryAutoCompileConfig,
  type BotMemoryOptions,
  type ResolveBotMemoryProposalResult,
} from '../src/services/bot-memory.js';
import { readGlobalCompiledWikiStatus } from '../src/services/compiled-wiki-config-store.js';
import { parseMemoryTraceTurns, readMemoryProgress, writeMemoryProgress } from '../src/services/bot-memory-progress.js';
import { readMemoryRejections, writeMemoryRejections } from '../src/services/bot-memory-rejections.js';
import { readOwnerNoteRecords } from '../src/services/bot-memory-owner-notes.js';
import { resolveOncallTraceLockTarget, withOncallTraceLocks } from '../src/services/oncall-trace.js';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
    }
  }
  return { Client: FakeClient };
});

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function createMockMemoryAnalyzer(): BotMemoryAnalyzerFactory {
  return () => ({
    async analyze(_system, input) {
      const match = /<untrusted_materials>\n([\s\S]*?)\n<\/untrusted_materials>/.exec(input);
      const payload = match?.[1]
        ? JSON.parse(match[1]) as {
            existingPagesCatalog: Array<{ path: string; category: string; title: string }>;
            recentPagesContent: Array<{ path: string; excerpt: string }>;
            pendingInboxNotes: Array<{ path: string; sourceId: string; title: string; kind: string; content: string }>;
            pendingTraces: Array<{ sessionId: string; sourceId: string; title: string; content: string }>;
          }
        : { existingPagesCatalog: [], recentPagesContent: [], pendingInboxNotes: [], pendingTraces: [] };

      const recentByPath = new Map(payload.recentPagesContent.map((p) => [p.path, p.excerpt]));
      const catalogByTitle = new Map(payload.existingPagesCatalog.map((p) => [p.title, p]));
      const updatedTargets = new Set<string>();
      const operations: Array<Record<string, unknown>> = [];

      for (const note of payload.pendingInboxNotes) {
        const existing = catalogByTitle.get(note.title);
        if (existing && !updatedTargets.has(existing.path)) {
          updatedTargets.add(existing.path);
          const prevBody = recentByPath.get(existing.path) ?? '';
          operations.push({
            action: 'update',
            targetPath: existing.path,
            title: existing.title,
            summary: `${existing.title}（已合并最新便签）`,
            body: `${prevBody}\n\n### 最新补充\n\n${note.content}`.trim(),
            sources: [note.sourceId],
          });
        } else {
          const category = ['topic', 'preference', 'decision', 'entity', 'pattern'].includes(note.kind)
            ? note.kind
            : 'topic';
          operations.push({
            action: 'create',
            category,
            title: note.title,
            summary: note.title,
            body: note.content,
            sources: [note.sourceId],
          });
        }
      }

      for (const trace of payload.pendingTraces) {
        operations.push({
          action: 'create',
          category: 'topic',
          title: `${trace.title} ${trace.sessionId}`,
          summary: trace.title,
          body: typeof trace.content === 'string' ? trace.content : JSON.stringify(trace.content),
          sources: [trace.sourceId],
        });
      }

      return JSON.stringify({
        operations,
        consumedInbox: payload.pendingInboxNotes.map((n) => n.path),
        consumedTraces: payload.pendingTraces.map((t) => t.sessionId),
        skippedTraces: [],
      });
    },
  });
}

async function expectMemoryError(
  promise: Promise<unknown>,
  expectedStatus: number,
  expectedCode: string,
): Promise<BotMemoryError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(BotMemoryError);
    const memErr = err as BotMemoryError;
    expect(memErr.status).toBe(expectedStatus);
    expect(memErr.code).toBe(expectedCode);
    return memErr;
  }
  throw new Error(`Expected BotMemoryError(${expectedStatus}, ${expectedCode}), but promise resolved`);
}

function writeTraceSession(opts: {
  traceRoot: string;
  day: string;
  folder: string;
  larkAppId: string;
  sessionId: string;
  chatId: string;
  chatName?: string;
  chatType?: 'group' | 'p2p';
  summary?: { signal?: string; finding?: string; problem?: string; notes?: string };
  events?: Array<Record<string, unknown>>;
}): string {
  const dir = join(opts.traceRoot, opts.day, opts.folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'meta.json'),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: opts.sessionId,
      larkAppId: opts.larkAppId,
      cliId: 'codex',
      chatId: opts.chatId,
      chatType: opts.chatType ?? 'group',
      chatName: opts.chatName ?? '项目协作群',
      createdAt: `${opts.day}T10:00:00.000Z`,
      updatedAt: `${opts.day}T10:05:00.000Z`,
      closedAt: `${opts.day}T10:05:00.000Z`,
      status: 'closed',
      turnCount: 1,
      recordedTurnIds: [],
      loadedSkills: [],
    }),
  );
  if (opts.summary) {
    writeFileSync(
      join(dir, 'summary.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'summary.json',
        larkAppId: opts.larkAppId,
        sessionId: opts.sessionId,
        chatId: opts.chatId,
        at: `${opts.day}T10:05:00.000Z`,
        value: opts.summary,
      }),
    );
  }
  const events = opts.events ?? (opts.summary ? [{
    type: 'turn', conversationDelta: { messages: [{ role: 'user', text: Object.values(opts.summary).filter(Boolean).join('；'), turnIndex: 0 }] },
  }] : undefined);
  if (events) {
    writeFileSync(join(dir, 'events.jsonl'), events.map((event, i) => JSON.stringify({
      ...(event.type === 'turn' || event.type === 'turn_redacted'
        ? { turnId: `fictional-${i}`, at: `${opts.day}T10:00:00.000Z` } : {}), ...event,
    })).join('\n') + '\n');
  }
  return dir;
}

class TestBodyTooLargeError extends Error {}

async function readTestJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown> {
  const declared = req.headers['content-length'];
  if (maxBytes !== undefined && typeof declared === 'string' && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    req.resume();
    throw new TestBodyTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const raw of req) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += buf.byteLength;
    if (maxBytes !== undefined && total > maxBytes) {
      req.resume();
      throw new TestBodyTooLargeError();
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

describe('Bot long-term memory service', () => {
  const APP_ID = 'cli_mem_primary_1';
  let sandbox: string;
  let fakeHome: string;
  let configDir: string;
  let botsPath: string;
  let dataDir: string;
  let stateDir: string;
  let prevDataDir: string;

  function makeOpts(overrides?: Partial<BotMemoryOptions>): BotMemoryOptions {
    return {
      homeDir: fakeHome,
      dataDir,
      stateDir,
      loadedBotsConfigPath: botsPath,
      listSessions: () => [],
      ...overrides,
    };
  }

  function setupBots(entries: Array<Record<string, unknown>>): void {
    writeFileSync(botsPath, JSON.stringify(entries, null, 2));
    vi.stubEnv('BOTS_CONFIG', botsPath);
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) {
      registerBot(bot);
    }
  }

  beforeEach(() => {
    prevDataDir = config.session.dataDir;
    sandbox = mkdtempSync(join(tmpdir(), 'botmux-bot-memory-'));
    fakeHome = join(sandbox, 'home');
    configDir = join(sandbox, 'cfg');
    botsPath = join(configDir, 'bots.json');
    dataDir = join(fakeHome, '.botmux', 'data');
    stateDir = join(sandbox, 'mem-state');
    mkdirSync(join(fakeHome, '.botmux'), { recursive: true });
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    config.session.dataDir = dataDir;
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(fakeHome, '.botmux', 'config.json'));
    __testOnly_resetBotRegistry();
  });

  afterEach(() => {
    abortBotMemoryCompile();
    config.session.dataDir = prevDataDir;
    __testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('resolves default stateDir beside dataDir and falls back inside dataDir when parent is home or root', () => {
    expect(resolveBotMemoryStateDir(join(fakeHome, '.botmux', 'data'), fakeHome)).toBe(
      join(fakeHome, '.botmux', 'bot-memory'),
    );
    expect(resolveBotMemoryStateDir(join(fakeHome, 'data'), fakeHome)).toBe(
      join(fakeHome, 'data', 'bot-memory'),
    );
    expect(resolveBotMemoryStateDir('/data', fakeHome)).toBe('/data/bot-memory');
  });

  it('reads global compiledWiki status with tri-state semantics (missing, ok, unreadable)', () => {
    expect(readGlobalCompiledWikiStatus({ homeDir: fakeHome })).toEqual({ status: 'missing' });

    const cfgFile = join(fakeHome, '.botmux', 'config.json');
    writeFileSync(cfgFile, JSON.stringify({ compiledWiki: { root: join(fakeHome, 'shared-wiki') } }));
    const ok = readGlobalCompiledWikiStatus({ homeDir: fakeHome });
    expect(ok.status).toBe('ok');
    expect(ok.compiledWiki).toEqual({ root: join(fakeHome, 'shared-wiki') });

    writeFileSync(cfgFile, '{not valid json');
    expect(readGlobalCompiledWikiStatus({ homeDir: fakeHome })).toEqual({ status: 'unreadable' });

    // Oversized file -> unreadable
    writeFileSync(cfgFile, JSON.stringify({ pad: 'x'.repeat(256) }));
    expect(readGlobalCompiledWikiStatus({ homeDir: fakeHome, maxBytes: 64 })).toEqual({ status: 'unreadable' });

    // Relative BOTMUX_GLOBAL_CONFIG_FILE -> unreadable
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', 'relative/config.json');
    expect(readGlobalCompiledWikiStatus({ homeDir: fakeHome })).toEqual({ status: 'unreadable' });
  });

  it('enables memory in one click (new wiki + git + trace) and respects includePrivate only when no saved policy exists', async () => {
    setupBots([
      { larkAppId: APP_ID, larkAppSecret: 'sec', name: 'HelperBot', cliId: 'codex' },
      { larkAppId: 'cli_mem_priv', larkAppSecret: 'sec', name: 'PrivBot', cliId: 'codex' },
    ]);

    const res = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(res.ok).toBe(true);
    expect(res.enabled).toBe(true);
    expect(res.needsRepair).toBe(false);
    expect(res.source).toBe('bot');
    expect(res.createdWiki).toBe(true);
    expect(res.createdTrace).toBe(true);
    expect(res.preservedTracePolicy).toBe(false);
    expect(res.traceSupported).toBe(true);
    expect(res.traceEnabled).toBe(true);
    expect(res.traceIncludePrivate).toBe(false);
    expect(res.root).toBeTruthy();
    expect(res.compiledWiki?.root).toBeTruthy();
    expect(lintCompiledWiki(res.root!).ok).toBe(true);

    const botCfg = getBot(APP_ID).config;
    expect(botCfg.defaultOncall?.traceScope).toBe('all_chats');
    expect(botCfg.defaultOncall?.traceIncludePrivate).toBe(false);

    const logOut = execFileSync('git', ['-C', res.root!, 'log', '--oneline'], { encoding: 'utf8' });
    expect(logOut).toContain('init: bot memory');

    const privRes = await enableBotMemory('cli_mem_priv', { includePrivate: true, template: 'team' }, makeOpts());
    expect(privRes.traceIncludePrivate).toBe(true);
    expect(getBot('cli_mem_priv').config.defaultOncall?.traceIncludePrivate).toBe(true);
    expect(lintCompiledWiki(privRes.root!).ok).toBe(true);
  });

  it('reuses existing valid wiki, handles non-git hand-initialized wiki safely, and rejects non-empty non-wiki dir', async () => {
    const existingWiki = join(sandbox, 'existing-wiki');
    initCompiledWiki(existingWiki, { template: 'personal' });
    execFileSync('git', ['-C', existingWiki, 'init', '-b', 'main']);
    execFileSync('git', ['-C', existingWiki, 'add', '--', '.']);
    execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=t@localhost',
      '-C', existingWiki, 'commit', '--no-gpg-sign', '-m', 'existing commit',
    ]);

    const handWiki = join(sandbox, 'hand-wiki');
    initCompiledWiki(handWiki, { template: 'personal' });
    writeFileSync(join(handWiki, 'custom-user-file.txt'), 'do not auto-commit me');

    const dirtyDir = join(sandbox, 'not-a-wiki');
    mkdirSync(dirtyDir, { recursive: true });
    writeFileSync(join(dirtyDir, 'README.md'), 'hello');

    setupBots([
      { larkAppId: 'cli_reuse', larkAppSecret: 'sec', cliId: 'codex', compiledWiki: { root: existingWiki } },
      { larkAppId: 'cli_hand', larkAppSecret: 'sec', cliId: 'codex', compiledWiki: { root: handWiki } },
      { larkAppId: 'cli_dirty', larkAppSecret: 'sec', cliId: 'codex', compiledWiki: { root: dirtyDir } },
    ]);

    const reused = await enableBotMemory('cli_reuse', {}, makeOpts());
    expect(reused.createdWiki).toBe(false);
    expect(reused.enabled).toBe(true);
    const hist = await getBotMemoryHistory('cli_reuse', makeOpts());
    expect(hist.commits[0]?.message).toBe('existing commit');

    const hand = await enableBotMemory('cli_hand', {}, makeOpts());
    expect(hand.createdWiki).toBe(false);
    expect(hand.enabled).toBe(true);
    expect(existsSync(join(handWiki, '.git'))).toBe(false);
    expect(await getBotMemoryHistory('cli_hand', makeOpts())).toEqual({ ok: true, commits: [] });
    await expectMemoryError(rollbackBotMemory('cli_hand', { sha: 'deadbeef' }, makeOpts()), 409, 'git_unavailable');

    await expectMemoryError(enableBotMemory('cli_dirty', {}, makeOpts()), 409, 'wiki_dir_not_empty');
  });

  it('reuses inherited global wiki unless forceSeparate is true, and repairs missing bot wiki', async () => {
    const globalWiki = join(sandbox, 'global-wiki');
    initCompiledWiki(globalWiki, { template: 'research' });
    writeFileSync(
      join(fakeHome, '.botmux', 'config.json'),
      JSON.stringify({ compiledWiki: { root: globalWiki } }),
    );
    const missingBotWiki = join(sandbox, 'missing-bot-wiki');
    setupBots([
      { larkAppId: 'cli_global', larkAppSecret: 'sec', name: 'GlobalBot', cliId: 'codex' },
      { larkAppId: 'cli_repair', larkAppSecret: 'sec', name: 'RepairBot', cliId: 'codex', compiledWiki: { root: missingBotWiki } },
    ]);

    const inherited = await enableBotMemory('cli_global', {}, makeOpts());
    expect(inherited.source).toBe('global');
    expect(inherited.createdWiki).toBe(false);
    expect(inherited.compiledWiki).toBeNull();

    const separate = await enableBotMemory('cli_global', { forceSeparate: true }, makeOpts());
    expect(separate.source).toBe('bot');
    expect(separate.createdWiki).toBe(true);
    expect(separate.root).not.toBe(inherited.root);

    const beforeRepair = await getBotMemoryOverview('cli_repair', makeOpts());
    expect(beforeRepair.enabled).toBe(false);
    expect(beforeRepair.needsRepair).toBe(true);
    expect(beforeRepair.issueCode).toBe('wiki_root_missing');

    const repaired = await enableBotMemory('cli_repair', {}, makeOpts());
    expect(repaired.enabled).toBe(true);
    expect(repaired.needsRepair).toBe(false);
    expect(repaired.createdWiki).toBe(true);
  });

  it('preserves saved group_regex trace policy after disable and skips trace write when traceEnabled is already true', async () => {
    const existingTraceDir = join(sandbox, 'existing-trace');
    mkdirSync(existingTraceDir, { recursive: true });
    const missingTraceDir = join(sandbox, 'missing-trace');
    setupBots([
      {
        larkAppId: 'cli_saved_policy',
        larkAppSecret: 'sec',
        name: 'SavedPolicyBot',
        cliId: 'codex',
        defaultOncall: {
          enabled: false,
          workingDir: '',
          since: 0,
          traceScope: 'group_regex',
          traceGroupNameRegexEnabled: true,
          traceGroupNameRegex: '^incident|p0',
          traceIncludePrivate: true,
        },
      },
      {
        larkAppId: 'cli_missing_trace_dir',
        larkAppSecret: 'sec',
        name: 'MissingTraceBot',
        cliId: 'codex',
        defaultOncall: {
          enabled: false,
          workingDir: '',
          since: 0,
          traceDir: missingTraceDir,
          traceScope: 'group_regex',
          traceGroupNameRegexEnabled: true,
          traceGroupNameRegex: '^sev1',
          traceIncludePrivate: true,
          traceRetentionDays: 30,
        },
      },
      {
        larkAppId: 'cli_active_trace',
        larkAppSecret: 'sec',
        name: 'ActiveTraceBot',
        cliId: 'codex',
        defaultOncall: {
          enabled: false,
          workingDir: '',
          since: 0,
          traceDir: existingTraceDir,
          traceScope: 'group_regex',
          traceGroupNameRegexEnabled: true,
          traceGroupNameRegex: '^oncall',
          traceIncludePrivate: false,
          traceRetentionDays: 7,
        },
      },
    ]);

    const savedRes = await enableBotMemory('cli_saved_policy', { includePrivate: false }, makeOpts());
    expect(savedRes.createdTrace).toBe(true);
    expect(savedRes.preservedTracePolicy).toBe(true);
    expect(savedRes.traceEnabled).toBe(true);
    const savedOncall = getBot('cli_saved_policy').config.defaultOncall!;
    expect(savedOncall.traceScope).toBe('group_regex');
    expect(savedOncall.traceGroupNameRegexEnabled).toBe(true);
    expect(savedOncall.traceGroupNameRegex).toBe('^incident|p0');
    expect(savedOncall.traceIncludePrivate).toBe(true);

    // When traceDir is configured (with retentionDays) but removed from disk, recreate it and keep all saved policy fields.
    const recreatedRes = await enableBotMemory('cli_missing_trace_dir', { includePrivate: false }, makeOpts());
    expect(recreatedRes.createdTrace).toBe(true);
    expect(recreatedRes.preservedTracePolicy).toBe(true);
    expect(recreatedRes.traceEnabled).toBe(true);
    expect(existsSync(missingTraceDir)).toBe(true);
    const recreatedOncall = getBot('cli_missing_trace_dir').config.defaultOncall!;
    expect(recreatedOncall.traceScope).toBe('group_regex');
    expect(recreatedOncall.traceGroupNameRegex).toBe('^sev1');
    expect(recreatedOncall.traceIncludePrivate).toBe(true);
    expect(recreatedOncall.traceRetentionDays).toBe(30);

    // Toggling traceIncludePrivate via settings preserves group_regex & regex pattern
    const toggled = await updateBotMemorySettings('cli_saved_policy', { traceIncludePrivate: false }, makeOpts());
    expect(toggled.traceIncludePrivate).toBe(false);
    expect(getBot('cli_saved_policy').config.defaultOncall?.traceScope).toBe('group_regex');
    expect(getBot('cli_saved_policy').config.defaultOncall?.traceGroupNameRegex).toBe('^incident|p0');

    const activeRes = await enableBotMemory('cli_active_trace', { includePrivate: true }, makeOpts());
    expect(activeRes.createdTrace).toBe(false);
    expect(activeRes.preservedTracePolicy).toBe(true);
    const activeOncall = getBot('cli_active_trace').config.defaultOncall!;
    expect(activeOncall.traceDir).toBe(existingTraceDir);
    expect(activeOncall.traceScope).toBe('group_regex');
    expect(activeOncall.traceGroupNameRegex).toBe('^oncall');
    expect(activeOncall.traceIncludePrivate).toBe(false);
    expect(activeOncall.traceRetentionDays).toBe(7);
  });

  it('degrades gracefully for non-feishu (lark) bots and rejects apiOnly bots', async () => {
    setupBots([
      { larkAppId: 'cli_lark', larkAppSecret: 'sec', brand: 'lark', name: 'LarkBot', cliId: 'codex' },
      { larkAppId: 'cli_api', larkAppSecret: 'sec', apiOnly: true, name: 'ApiBot', cliId: 'codex' },
    ]);

    const res = await enableBotMemory('cli_lark', { includePrivate: true }, makeOpts());
    expect(res.enabled).toBe(true);
    expect(res.traceSupported).toBe(false);
    expect(res.traceEnabled).toBe(false);
    expect(res.createdTrace).toBe(false);
    expect(getBot('cli_lark').config.defaultOncall?.traceDir).toBeUndefined();

    await expectMemoryError(
      updateBotMemorySettings('cli_lark', { traceIncludePrivate: true }, makeOpts()),
      400,
      'trace_not_supported',
    );
    await expectMemoryError(getBotMemoryOverview('cli_api', makeOpts()), 404, 'feature_unavailable');
  });

  it('increments default directory suffix on collision and avoids overlapping other bots', async () => {
    // Occupy slot 1 with non-empty disk directory, slot 2 reserved by another bot.
    const slot1Wiki = join(fakeHome, 'botmux-wiki-shared-name');
    mkdirSync(slot1Wiki, { recursive: true });
    writeFileSync(join(slot1Wiki, 'occupied.txt'), 'busy');

    const slot2Wiki = join(fakeHome, 'botmux-wiki-shared-name-2');
    const slot1Trace = join(fakeHome, 'botmux-trace-shared-name');

    setupBots([
      { larkAppId: APP_ID, larkAppSecret: 'sec', name: 'Shared Name', cliId: 'codex' },
      {
        larkAppId: 'cli_other',
        larkAppSecret: 'sec',
        name: 'Other',
        cliId: 'codex',
        compiledWiki: { root: slot2Wiki },
        defaultOncall: { enabled: false, workingDir: '', since: 0, traceDir: slot1Trace },
      },
    ]);

    const res = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(res.root).toContain('botmux-wiki-shared-name-3');
    expect(res.traceDir).toContain('botmux-trace-shared-name-2');

    // Also blocks explicitly configuring another bot's root via settings
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { compiledWiki: { root: slot2Wiki } }, makeOpts()),
      409,
      'wiki_dir_conflict',
    );
  });

  it('rejects sensitive, out-of-bounds, symlink, and .git roots, unreadable global config, and unanchored deny roots', async () => {
    const symlinkToSsh = join(sandbox, 'link-ssh');
    symlinkSync(join(fakeHome, '.ssh'), symlinkToSsh);
    setupBots([
      { larkAppId: APP_ID, larkAppSecret: 'sec', name: 'SecBot', cliId: 'codex' },
    ]);

    for (const badRoot of [
      '/',
      fakeHome,
      join(fakeHome, '.ssh'),
      join(fakeHome, '.botmux'),
      '~/.ssh',
      'relative/wiki',
      `${sandbox}/../escape`,
      join(sandbox, 'repo', '.git', 'wiki'),
      join(sandbox, 'repo', '.GIT', 'wiki'),
      join(sandbox, '.git'),
      symlinkToSsh,
    ]) {
      await expect(
        updateBotMemorySettings(APP_ID, { compiledWiki: { root: badRoot } }, makeOpts()),
        badRoot,
      ).rejects.toMatchObject({ status: 400 });
    }

    // Unreadable global config -> GET reports flag, enable returns 409 global_config_unreadable
    // Also verify already-enabled bot fails closed when config.json turns unreadable (cannot drop MCP deny roots).
    const preEnabled = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(preEnabled.enabled).toBe(true);
    writeFileSync(join(fakeHome, '.botmux', 'config.json'), '{corrupt');
    const overview = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(overview.globalConfigUnreadable).toBe(true);
    expect(overview.enabled).toBe(false);
    expect(overview.needsRepair).toBe(true);
    expect(overview.issueCode).toBe('global_config_unreadable');
    await expectMemoryError(enableBotMemory(APP_ID, {}, makeOpts()), 409, 'global_config_unreadable');
    await expectMemoryError(getBotMemoryPage(APP_ID, 'index.md', makeOpts()), 409, 'global_config_unreadable');
    rmSync(join(fakeHome, '.botmux', 'config.json'), { force: true });

    // Unanchored relative sandbox deny entry -> fail closed 409 deny_roots_unavailable
    setupBots([
      { larkAppId: 'cli_rel_deny', larkAppSecret: 'sec', cliId: 'codex', sandboxPaths: { deny: ['relative-secret'] } },
    ]);
    await expectMemoryError(enableBotMemory('cli_rel_deny', {}, makeOpts()), 409, 'deny_roots_unavailable');
  });

  it('supports page CRUD with NFC+hash mixed-language slugs, category move, etag 409, lint gate, protected files, and path traversal checks', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'CrudBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Pure ASCII vs mixed Chinese+ASCII vs NFC/NFD normalization
    expect(toMemorySlug('Working Style')).toBe('working-style');
    expect(toMemorySlug('café'.normalize('NFC'))).toBe(toMemorySlug('cafe\u0301'.normalize('NFD')));
    const slugA = toMemorySlug('API 设计');
    const slugB = toMemorySlug('API 规范');
    expect(slugA).toMatch(/^api-[0-9a-f]{8}$/);
    expect(slugB).toMatch(/^api-[0-9a-f]{8}$/);
    expect(slugA).not.toBe(slugB);

    const pageA = await saveBotMemoryPage(APP_ID, {
      title: 'API 设计',
      category: 'topic',
      body: '统一使用 REST JSON 风格。',
    }, makeOpts());
    const pageB = await saveBotMemoryPage(APP_ID, {
      title: 'API 规范',
      category: 'topic',
      body: '所有错误返回 ok=false 与 error 字段。',
    }, makeOpts());
    expect(pageA.path).not.toBe(pageB.path);
    expect(pageA.path).toBe(`topics/${slugA}.md`);
    expect(pageB.path).toBe(`topics/${slugB}.md`);
    expect(lintCompiledWiki(wikiRoot).ok).toBe(true);

    // Same title (NFD vs NFC) creates collision suffix -2
    const pageA2 = await saveBotMemoryPage(APP_ID, {
      title: 'café'.normalize('NFC'),
      body: 'first',
    }, makeOpts());
    const pageA2Dup = await saveBotMemoryPage(APP_ID, {
      title: 'cafe\u0301'.normalize('NFD'),
      body: 'second',
    }, makeOpts());
    expect(pageA2Dup.path).toBe(pageA2.path.replace(/\.md$/, '-2.md'));

    // Read & update with stale/missing etag -> 409 conflict
    const readA = await getBotMemoryPage(APP_ID, pageA.path, makeOpts());
    expect(readA.etag).toBe(sha256(readA.raw));
    await expectMemoryError(
      saveBotMemoryPage(APP_ID, { path: pageA.path, title: 'API 设计', body: 'updated' }, makeOpts()),
      409,
      'conflict',
    );
    await expectMemoryError(
      saveBotMemoryPage(APP_ID, { path: pageA.path, title: 'API 设计', body: 'updated', expectedEtag: '0'.repeat(64) }, makeOpts()),
      409,
      'conflict',
    );

    // Lint failure on PUT rolls back without touching existing page or index.md
    const rawBeforeLintFail = readFileSync(join(wikiRoot, pageA.path), 'utf8');
    const indexBeforeLintFail = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    await expectMemoryError(
      saveBotMemoryPage(APP_ID, {
        path: pageA.path,
        title: 'API 设计',
        body: '引用不存在链接 [broken](does-not-exist.md)',
        expectedEtag: readA.etag,
      }, makeOpts()),
      409,
      'lint_failed',
    );
    expect(readFileSync(join(wikiRoot, pageA.path), 'utf8')).toBe(rawBeforeLintFail);
    expect(readFileSync(join(wikiRoot, 'index.md'), 'utf8')).toBe(indexBeforeLintFail);

    // Valid update + category migration (topic -> preference), including unmatched backtick in title/summary
    const moved = await saveBotMemoryPage(APP_ID, {
      path: pageA.path,
      title: 'API 设计 [v2] `beta',
      summary: '摘要含 `code` 与 [方括号]',
      category: 'preference',
      body: '优先复用现有 [模型](https://example.com/docs?page=2) 契约。',
      expectedEtag: readA.etag,
    }, makeOpts());
    expect(moved.path).toMatch(/^preferences\//);
    expect(existsSync(join(wikiRoot, pageA.path))).toBe(false);
    expect(lintCompiledWiki(wikiRoot).ok).toBe(true);

    // Explicit empty path on PUT /page is rejected as invalid_path (not treated as create)
    await expectMemoryError(
      saveBotMemoryPage(APP_ID, { path: '', title: 'EmptyPath', body: 'x' }, makeOpts()),
      400,
      'invalid_path',
    );

    // Protected meta files (and case variants like inbox/readme.md or .GIT) cannot be edited or deleted
    for (const meta of ['index.md', 'SCHEMA.md', 'log.md', 'inbox/README.md']) {
      const detail = await getBotMemoryPage(APP_ID, meta, makeOpts());
      expect(detail.editable).toBe(false);
      expect(detail.deletable).toBe(false);
      await expectMemoryError(
        saveBotMemoryPage(APP_ID, { path: meta, title: 'x', body: 'y', expectedEtag: detail.etag }, makeOpts()),
        403,
        'page_not_editable',
      );
      await expectMemoryError(deleteBotMemoryPage(APP_ID, meta, undefined, makeOpts()), 403, 'protected_page');
    }
    await expect(deleteBotMemoryPage(APP_ID, 'inbox/readme.md', undefined, makeOpts())).rejects.toBeInstanceOf(BotMemoryError);
    expect(existsSync(join(wikiRoot, 'inbox', 'README.md'))).toBe(true);

    // Deleting a starter page with an active backlink fails closed (409 lint_failed) and restores the file
    await expectMemoryError(
      deleteBotMemoryPage(APP_ID, 'preferences/working-style.md', undefined, makeOpts()),
      409,
      'lint_failed',
    );
    expect(existsSync(join(wikiRoot, 'preferences', 'working-style.md'))).toBe(true);
    expect(lintCompiledWiki(wikiRoot).ok).toBe(true);

    // Path traversal, backslash, .git (including mixed case), symlink rejection
    const outsideFile = join(sandbox, 'outside.md');
    writeFileSync(outsideFile, '# secret');
    symlinkSync(outsideFile, join(wikiRoot, 'topics', 'escape.md'));
    for (const bad of ['../outside.md', 'topics/../../outside.md', '/etc/passwd.md', 'topics\\a.md', '.git/config.md', '.GIT/config.md', 'topics/a.txt', 'topics/escape.md']) {
      await expectMemoryError(getBotMemoryPage(APP_ID, bad, makeOpts()), 400, 'invalid_path');
    }
    unlinkSyncSafe(join(wikiRoot, 'topics', 'escape.md'));

    // Delete with wrong etag -> 409, right etag -> 200 and index.md stays valid
    await expectMemoryError(deleteBotMemoryPage(APP_ID, moved.path, 'f'.repeat(64), makeOpts()), 409, 'conflict');
    const del = await deleteBotMemoryPage(APP_ID, moved.path, moved.etag, makeOpts());
    expect(del).toEqual({ ok: true, deleted: moved.path });
    expect(lintCompiledWiki(wikiRoot).ok).toBe(true);
  });

  it('compiles inbox notes and own-bot traces, filters other-bot traces, preserves handwritten body, is idempotent, and rolls back on lint failure', async () => {
    const traceRoot = join(sandbox, 'shared-traces');
    mkdirSync(traceRoot, { recursive: true });
    setupBots([{
      larkAppId: APP_ID,
      larkAppSecret: 'sec',
      name: 'CompileBot',
      cliId: 'codex',
      defaultOncall: { enabled: false, workingDir: '', since: 0, traceDir: traceRoot, traceScope: 'all_chats' },
    }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Create handwritten page that matches inbox note title
    const handPage = await saveBotMemoryPage(APP_ID, {
      title: '发布检查清单',
      category: 'topic',
      body: 'USER_HANDWRITTEN_SENTINEL: 必须先跑 typecheck。',
    }, makeOpts());

    // Add inbox note targeting same title, including a valid relative link that must survive archiving
    const note = await addBotMemoryNote(APP_ID, {
      title: '发布检查清单',
      kind: 'topic',
      body: '上线前额外确认 audit:domains 通过，参考 [焦点](../topics/current-focus.md)。',
    }, makeOpts());
    expect(note.ok).toBe(true);
    expect(note.path).toMatch(/^inbox\/.+\.md$/);

    // Own-bot trace with summary.json
    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 's-own-1',
      larkAppId: APP_ID,
      sessionId: 'sess-own-1',
      chatId: 'oc_1111111111111111',
      chatName: '发布群',
      summary: { signal: '灰度回滚流程', finding: '优先切流再回退镜像。' },
    });
    // Own-bot trace without summary (uses events.jsonl)
    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 's-own-2',
      larkAppId: APP_ID,
      sessionId: 'sess-own-2',
      chatId: 'oc_2222222222222222',
      chatName: '架构评审群',
      events: [
        {
          type: 'turn',
          conversationDelta: {
            messages: [
              { role: 'user', text: '缓存过期时间设为多少？参考 [local](missing-cfg.md)' },
              { role: 'assistant', text: '建议设置为 300 秒并加随机抖动。' },
            ],
          },
        },
      ],
    });
    // Own-bot trace with no summary and no events -> tolerated silently
    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 's-empty',
      larkAppId: APP_ID,
      sessionId: 'sess-empty',
      chatId: 'oc_3333333333333333',
    });
    // Foreign-bot trace -> MUST be filtered out!
    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 's-foreign',
      larkAppId: 'cli_foreign_bot_999',
      sessionId: 'sess-foreign-1',
      chatId: 'oc_4444444444444444',
      summary: { signal: 'FOREIGN_SECRET_MARKER', finding: 'MUST_NOT_APPEAR_IN_WIKI' },
    });

    // Own-bot P2P trace when traceIncludePrivate is unset (undefined) -> MUST be skipped!
    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 's-own-p2p',
      larkAppId: APP_ID,
      sessionId: 'sess-own-p2p',
      chatId: 'oc_5555555555555555',
      chatType: 'p2p',
      summary: { signal: 'PRIVATE_P2P_MARKER', finding: 'MUST_NOT_COMPILE_P2P' },
    });
    // Own-bot protected session -> MUST be skipped!
    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 's-own-protected',
      larkAppId: APP_ID,
      sessionId: 'sess-own-protected',
      chatId: 'oc_6666666666666666',
      summary: { signal: 'PROTECTED_SESSION_MARKER', finding: 'MUST_NOT_COMPILE_PROTECTED' },
    });

    const compileOpts = makeOpts({
      analyzerFactory: createMockMemoryAnalyzer(),
      listSessions: () => [{
        sessionId: 'sess-own-protected',
        larkAppId: APP_ID,
        chatId: 'oc_6666666666666666',
        chatType: 'group',
        createdAt: '2026-12-19T10:00:00.000Z',
        closedAt: '2026-12-19T10:05:00.000Z',
        status: 'closed',
        protectedResults: true,
        cliId: 'codex',
        rootMessageId: 'om_root',
        scope: 'thread',
        workingDir: sandbox,
      }],
    });
    await updateBotMemorySettings(
      APP_ID,
      { autoCompile: { enabled: true, approvalMode: 'auto', scheduleMode: 'interval' } },
      compileOpts,
    );
    const compiled = await compileBotMemory(APP_ID, compileOpts);
    expect(compiled.ok).toBe(true);
    expect(compiled.changed).toBe(true);
    expect(compiled.processedInbox).toBe(1);
    expect(compiled.processedTraces).toBe(2);
    expect(compiled.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(lintCompiledWiki(wikiRoot).ok).toBe(true);

    // Handwritten body preserved and new bullet appended
    const updatedHand = readFileSync(join(wikiRoot, handPage.path), 'utf8');
    expect(updatedHand).toContain('USER_HANDWRITTEN_SENTINEL: 必须先跑 typecheck。');
    expect(updatedHand).toContain('### ');
    expect(updatedHand).toContain('上线前额外确认 audit:domains 通过，参考 [焦点](../topics/current-focus.md)。');

    // Inbox note archived with valid relative link rewritten for deeper directory
    expect(existsSync(join(wikiRoot, note.path))).toBe(false);
    const archivedFiles = readdirSync(join(wikiRoot, 'inbox', 'archive'));
    expect(archivedFiles).toHaveLength(1);
    expect(readFileSync(join(wikiRoot, 'inbox', 'archive', archivedFiles[0]!), 'utf8')).toContain(
      '[焦点](../../topics/current-focus.md)',
    );

    // Foreign trace completely excluded from entire wiki
    const allWikiText = readdirSync(join(wikiRoot, 'topics'))
      .map((f) => readFileSync(join(wikiRoot, 'topics', f), 'utf8'))
      .join('\n');
    expect(allWikiText).toContain('优先切流再回退镜像');
    expect(allWikiText).toContain('300 秒并加随机抖动');
    expect(allWikiText).not.toContain('FOREIGN_SECRET_MARKER');
    expect(allWikiText).not.toContain('MUST_NOT_APPEAR_IN_WIKI');
    expect(allWikiText).not.toContain('PRIVATE_P2P_MARKER');
    expect(allWikiText).not.toContain('PROTECTED_SESSION_MARKER');

    // State file mode is 0600
    const stateFiles = readdirSync(stateDir).filter((f) => f.startsWith('bot-memory-state-') && f.endsWith('.json'));
    expect(stateFiles).toHaveLength(1);
    expect(statSync(join(stateDir, stateFiles[0]!)).mode & 0o777).toBe(0o600);

    // Idempotent second compile
    const second = await compileBotMemory(APP_ID, compileOpts);
    expect(second.changed).toBe(false);
    expect(second.processedInbox).toBe(0);
    expect(second.processedTraces).toBe(0);
    expect(second.commitSha).toBeNull();

    // When listSessions throws, trace collection fails closed (0 pending traces)
    const failingOverview = await getBotMemoryOverview(APP_ID, makeOpts({
      listSessions: () => { throw new Error('session store unavailable'); },
    }));
    expect(failingOverview.stats.pendingTraceCount).toBe(0);

    // POST /notes rejects notes that introduce lint errors (broken link / secret) without leaving files behind
    const inboxCountBeforeReject = readdirSync(join(wikiRoot, 'inbox')).length;
    await expectMemoryError(
      addBotMemoryNote(APP_ID, { title: '发布检查清单', body: '断链 [bad](../topics/nonexistent-page.md)' }, compileOpts),
      409,
      'lint_failed',
    );
    await expectMemoryError(
      addBotMemoryNote(APP_ID, { title: 'Secret Note', body: 'token: sk-proj-1234567890abcdef123456' }, compileOpts),
      409,
      'lint_failed',
    );
    expect(readdirSync(join(wikiRoot, 'inbox')).length).toBe(inboxCountBeforeReject);

    // Lint failure rollback: externally placed same-day inbox note with broken relative link
    // (also verifies same-day same-title path reuse is not skipped by processedInbox)
    const badNoteRel = note.path;
    const badNoteAbs = join(wikiRoot, badNoteRel);
    const badNoteBeforeFail = [
      '---',
      'title: "发布检查清单"',
      'source: "external"',
      'entity: "note"',
      'kind: topic',
      'created: 2026-12-19',
      '---',
      '',
      '断链 [bad](../topics/nonexistent-page.md)',
      '',
    ].join('\n');
    writeFileSync(badNoteAbs, badNoteBeforeFail);
    const handBeforeFail = readFileSync(join(wikiRoot, handPage.path), 'utf8');
    const indexBeforeFail = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    const logBeforeFail = readFileSync(join(wikiRoot, 'log.md'), 'utf8');
    const archiveBeforeFail = readdirSync(join(wikiRoot, 'inbox', 'archive'));

    const lintErr = await expectMemoryError(compileBotMemory(APP_ID, compileOpts), 409, 'lint_failed');
    expect(Array.isArray(lintErr.extra?.errors)).toBe(true);
    expect((lintErr.extra?.errors as unknown[]).length).toBeGreaterThan(0);

    // Everything rolled back cleanly
    expect(existsSync(badNoteAbs)).toBe(true);
    expect(readFileSync(badNoteAbs, 'utf8')).toBe(badNoteBeforeFail);
    expect(readdirSync(join(wikiRoot, 'inbox', 'archive'))).toEqual(archiveBeforeFail);
    expect(readFileSync(join(wikiRoot, handPage.path), 'utf8')).toBe(handBeforeFail);
    expect(readFileSync(join(wikiRoot, 'index.md'), 'utf8')).toBe(indexBeforeFail);
    expect(readFileSync(join(wikiRoot, 'log.md'), 'utf8')).toBe(logBeforeFail);

    // ENOTDIR tolerance when traceDir becomes a regular file
    await deleteBotMemoryPage(APP_ID, badNoteRel, undefined, compileOpts);
    const fileAsTrace = join(sandbox, 'not-a-dir');
    writeFileSync(fileAsTrace, 'plain file');
    getBot(APP_ID).config.defaultOncall!.traceDir = fileAsTrace;
    const afterFileTrace = await compileBotMemory(APP_ID, compileOpts);
    expect(afterFileTrace.changed).toBe(false);
  });

  it('supports history, non-destructive rollback, disable without deleting files, settings validation, and scheduler', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'HistBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Block malicious git hook AND core.fsmonitor execution
    const hookMarker = join(sandbox, 'hook-ran');
    const hookPath = join(wikiRoot, '.git', 'hooks', 'pre-commit');
    mkdirSync(join(wikiRoot, '.git', 'hooks'), { recursive: true });
    writeFileSync(hookPath, `#!/bin/sh\necho "$TEST_GIT_SECRET" > "${hookMarker}"\nexit 1\n`, { mode: 0o755 });
    chmodSync(hookPath, 0o755);
    const fsmonMarker = join(sandbox, 'fsmon-ran');
    execFileSync('git', ['-C', wikiRoot, 'config', 'core.fsmonitor', `touch "${fsmonMarker}"`]);
    vi.stubEnv('TEST_GIT_SECRET', 'super-secret-value');

    const v1 = await saveBotMemoryPage(APP_ID, { title: 'Versioned Note', body: 'version-one' }, makeOpts());
    expect(existsSync(hookMarker)).toBe(false);
    expect(existsSync(fsmonMarker)).toBe(false);

    const histAfterV1 = await getBotMemoryHistory(APP_ID, makeOpts());
    const v1Sha = histAfterV1.commits[0]!.sha;

    await saveBotMemoryPage(APP_ID, {
      path: v1.path,
      title: 'Versioned Note',
      body: 'version-two',
      expectedEtag: v1.etag,
    }, makeOpts());
    const histAfterV2 = await getBotMemoryHistory(APP_ID, makeOpts());
    expect(histAfterV2.commits.length).toBeGreaterThan(histAfterV1.commits.length);
    const v2Sha = histAfterV2.commits[0]!.sha;

    // Invalid SHA rejected
    await expectMemoryError(rollbackBotMemory(APP_ID, { sha: '--help' }, makeOpts()), 400, 'invalid_sha');
    await expectMemoryError(rollbackBotMemory(APP_ID, { sha: 'deadbeef00' }, makeOpts()), 404, 'commit_not_found');

    // Rollback creates a new commit without destroying history
    const rolled = await rollbackBotMemory(APP_ID, { sha: v1Sha }, makeOpts());
    expect(rolled.restoredSha).toBe(v1Sha);
    expect(rolled.newCommitSha).not.toBe(v1Sha);
    expect(rolled.newCommitSha).not.toBe(v2Sha);
    expect((await getBotMemoryPage(APP_ID, v1.path, makeOpts())).body).toContain('version-one');
    const histAfterRollback = await getBotMemoryHistory(APP_ID, makeOpts());
    expect(histAfterRollback.commits.map((c) => c.sha)).toContain(v2Sha);
    expect(histAfterRollback.commits[0]!.sha).toBe(rolled.newCommitSha);

    // Default autoCompile is enabled: true, daily 22:00, manual approval, intervalMinutes: 60
    expect(enabled.autoCompile).toEqual({
      enabled: true,
      scheduleMode: 'daily',
      time: '22:00',
      timezone: defaultBotMemoryTimeZone(),
      intervalMinutes: 60,
      approvalMode: 'manual',
    });

    // Settings validation (15-1440)
    for (const badInterval of [0, 14, 1441, 15.5, -10]) {
      await expectMemoryError(
        updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, intervalMinutes: badInterval } }, makeOpts()),
        400,
        'invalid_interval',
      );
    }
    const updatedSettings = await updateBotMemorySettings(
      APP_ID,
      { autoCompile: { enabled: true, scheduleMode: 'interval', intervalMinutes: 30, approvalMode: 'auto' } },
      makeOpts(),
    );
    expect(updatedSettings.autoCompile).toEqual({
      enabled: true,
      scheduleMode: 'interval',
      time: '22:00',
      timezone: defaultBotMemoryTimeZone(),
      intervalMinutes: 30,
      approvalMode: 'auto',
    });

    // Lint endpoint updates lastLintStatus
    const lintRes = await lintBotMemory(APP_ID, makeOpts());
    expect(lintRes.passed).toBe(true);
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).stats.lastLintStatus).toBe('pass');

    // Scheduler compiles when due and pending notes exist, and skips before interval elapses
    let fakeNow = Date.parse('2026-12-19T12:00:00.000Z');
    await addBotMemoryNote(APP_ID, { title: 'Scheduled Topic', body: '自动整理测试内容。' }, makeOpts({ now: () => new Date(fakeNow) }));
    const scheduler = startBotMemoryScheduler({
      getAppId: () => APP_ID,
      getDataDir: () => dataDir,
      getHomeDir: () => fakeHome,
      stateDir,
      listSessions: () => [],
      analyzerFactory: createMockMemoryAnalyzer(),
      pollIntervalMs: 60_000,
      now: () => new Date(fakeNow),
    });
    try {
      await scheduler.tick();
      expect((await getBotMemoryOverview(APP_ID, makeOpts())).stats.inboxCount).toBe(0);

      // Add another note 5 minutes later (interval is 30 min -> must skip)
      fakeNow += 5 * 60_000;
      await addBotMemoryNote(APP_ID, { title: 'Scheduled Topic 2', body: '尚未到期。' }, makeOpts({ now: () => new Date(fakeNow) }));
      await scheduler.tick();
      expect((await getBotMemoryOverview(APP_ID, makeOpts())).stats.inboxCount).toBe(1);

      // Advance 26 more minutes (total 31 min -> triggers compile)
      fakeNow += 26 * 60_000;
      await scheduler.tick();
      expect((await getBotMemoryOverview(APP_ID, makeOpts())).stats.inboxCount).toBe(0);
    } finally {
      scheduler.stop();
    }

    // Rollback across a compile restores the inbox note AND clears its processedInbox entry so it is visible again
    const beforeNoteCompileHist = await getBotMemoryHistory(APP_ID, makeOpts());
    const preCompileSha = beforeNoteCompileHist.commits.find((c) => c.message.includes('note: Scheduled Topic 2'))?.sha;
    expect(preCompileSha).toBeTruthy();
    const rolledNote = await rollbackBotMemory(APP_ID, { sha: preCompileSha! }, makeOpts());
    expect(rolledNote.overview.stats.inboxCount).toBe(1);

    // Current guard & stale dead-PID lock recovery
    await expectMemoryError(
      getBotMemoryOverview(APP_ID, makeOpts({ current: () => false })),
      409,
      'configuration_changed',
    );
    const allocLockPath = join(stateDir, 'bot-memory-alloc.lock');
    writeFileSync(allocLockPath, '99999999');
    const past = new Date(Date.now() - 10_000);
    utimesSync(allocLockPath, past, past);
    const stillOk = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(stillOk.enabled).toBe(true);

    // Disable does not delete disk files
    const disabled = await disableBotMemory(APP_ID, makeOpts());
    expect(disabled.compiledWiki).toBeNull();
    expect(disabled.enabled).toBe(false);
    expect(disabled.autoCompile.enabled).toBe(false);
    expect(disabled.preservedPath).toBeTruthy();
    expect(existsSync(join(wikiRoot, v1.path))).toBe(true);
    expect(existsSync(join(wikiRoot, 'index.md'))).toBe(true);
  });

  it('fails closed on invalid prior traceScope instead of overwriting with all_chats, and keeps 8-hex hash within 32-char inbox slug', async () => {
    const longMixed = 'abcdefghijklmnopqrstuvwxyz-prefix-中文标题A';
    const longMixedB = 'abcdefghijklmnopqrstuvwxyz-prefix-中文标题B';
    const slugA = toMemorySlug(longMixed, 'note-', 32);
    const slugB = toMemorySlug(longMixedB, 'note-', 32);
    expect(slugA.length).toBeLessThanOrEqual(32);
    expect(slugB.length).toBeLessThanOrEqual(32);
    expect(slugA).not.toBe(slugB);

    setupBots([{
      larkAppId: 'cli_bad_scope',
      larkAppSecret: 'sec',
      name: 'BadScopeBot',
      cliId: 'codex',
      defaultOncall: {
        enabled: false,
        workingDir: '',
        since: 0,
        traceScope: 'not_a_real_scope',
      },
    }]);
    await expectMemoryError(enableBotMemory('cli_bad_scope', {}, makeOpts()), 409, 'invalid_trace_scope');
    expect(getBot('cli_bad_scope').config.compiledWiki).toBeUndefined();
  });

  // ---- R1 Review Regressions (P1-04, P1-05, P1-06, P1-09, P2-05, P2-09, P2-12) ----

  it('P1-04: distinguishes git_repo / no_git / git_error, fails & rolls back on git probe error, and cleans up failed new-wiki git init', async () => {
    setupBots([
      { larkAppId: APP_ID, larkAppSecret: 'sec', name: 'GitTriBot', cliId: 'codex' },
      { larkAppId: 'cli_git_init_fail', larkAppSecret: 'sec', name: 'GitInitFailBot', cliId: 'codex' },
    ]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Tri-state sanity: valid repo -> git_repo; dir without .git -> no_git
    expect(await inspectGitRepoState(wikiRoot, fakeHome)).toBe('git_repo');
    const noGitDir = join(sandbox, 'no-git-dir');
    mkdirSync(noGitDir, { recursive: true });
    expect(await inspectGitRepoState(noGitDir, fakeHome)).toBe('no_git');

    const note = await addBotMemoryNote(APP_ID, { title: '待整理便签', body: '用于测试 Git 探测失败回滚。' }, makeOpts());
    const noteAbs = join(wikiRoot, note.path);
    const indexBefore = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    const pageCountBefore = (await getBotMemoryOverview(APP_ID, makeOpts())).stats.pageCount;

    // Install a fake git binary where `rev-parse --show-toplevel` and `init` fail
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-fail');
    mkdirSync(fakeBin, { recursive: true });
    const fakeGit = join(fakeBin, 'git');
    writeFileSync(
      fakeGit,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "--show-toplevel" ] || [ "$arg" = "init" ]; then',
        '    echo "simulated git error" >&2',
        '    exit 128',
        '  fi',
        'done',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGit, 0o755);
    vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH ?? ''}`);

    expect(await inspectGitRepoState(wikiRoot, fakeHome)).toBe('git_error');

    // Write & compile MUST fail with 500 git_commit_failed and roll back completely (never silently degrade to no_git)
    await updateBotMemorySettings(
      APP_ID,
      { autoCompile: { enabled: true, approvalMode: 'auto' } },
      makeOpts(),
    );
    await expectMemoryError(
      saveBotMemoryPage(APP_ID, { title: '不应落盘的页', category: 'topic', body: '正文' }, makeOpts()),
      500,
      'git_commit_failed',
    );
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({ analyzerFactory: createMockMemoryAnalyzer() })),
      500,
      'git_commit_failed',
    );
    expect(existsSync(noteAbs)).toBe(true);
    expect(readFileSync(join(wikiRoot, 'index.md'), 'utf8')).toBe(indexBefore);
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).stats.pageCount).toBe(pageCountBefore);

    // History & rollback MUST fail with 409 git_unavailable on git_error
    await expectMemoryError(getBotMemoryHistory(APP_ID, makeOpts()), 409, 'git_unavailable');
    await expectMemoryError(rollbackBotMemory(APP_ID, { sha: 'deadbeef' }, makeOpts()), 409, 'git_unavailable');

    // New wiki creation where git init fails MUST fail with 500 git_commit_failed and clean up newly created dir
    const homeEntriesBefore = readdirSync(fakeHome).sort();
    await expectMemoryError(enableBotMemory('cli_git_init_fail', {}, makeOpts()), 500, 'git_commit_failed');
    expect(readdirSync(fakeHome).sort()).toEqual(homeEntriesBefore);
    expect(getBot('cli_git_init_fail').config.compiledWiki).toBeUndefined();
  });

  it('P1-05: rejects with 409 git_staged_conflict and preserves both user staged index A and working tree A+B', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'StagedGuardBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const page = await saveBotMemoryPage(APP_ID, {
      title: '暂存保护页',
      category: 'topic',
      body: '初始内容',
    }, makeOpts());
    const pageAbs = join(wikiRoot, page.path);
    const originalRaw = readFileSync(pageAbs, 'utf8');

    // User stages change A into Git index, then edits working tree further to A+B
    const stagedContentA = originalRaw.replace('初始内容', '用户已暂存内容 A');
    writeFileSync(pageAbs, stagedContentA);
    execFileSync('git', ['-C', wikiRoot, 'add', page.path]);

    const worktreeContentAB = originalRaw.replace('初始内容', '用户已暂存内容 A\n用户工作区新增 B');
    writeFileSync(pageAbs, worktreeContentAB);

    const currentDetail = await getBotMemoryPage(APP_ID, page.path, makeOpts());
    await expectMemoryError(
      saveBotMemoryPage(APP_ID, {
        path: page.path,
        title: page.title,
        category: 'topic',
        body: '覆盖尝试',
        expectedEtag: currentDetail.etag,
      }, makeOpts()),
      409,
      'git_staged_conflict',
    );

    // Working tree MUST remain A+B AND Git index MUST still contain exact A
    expect(readFileSync(pageAbs, 'utf8')).toBe(worktreeContentAB);
    const indexBlobAfter = execFileSync('git', ['-C', wikiRoot, 'show', `:${page.path}`], { encoding: 'utf8' });
    expect(indexBlobAfter).toBe(stagedContentA);
  });

  it('P1-06: rollback only touches managed memory paths, refuses dirty managed worktree with 409 rollback_dirty_worktree, and enforces lint', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'RollbackSafeBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Commit a personal non-managed file README.md into the repo
    const readmeAbs = join(wikiRoot, 'README.md');
    writeFileSync(readmeAbs, '# Personal README v1\n');
    execFileSync('git', ['-C', wikiRoot, 'add', 'README.md']);
    execFileSync('git', ['-C', wikiRoot, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'add personal readme']);

    const histV1 = await getBotMemoryHistory(APP_ID, makeOpts());
    const v1Sha = histV1.commits[0]!.sha;

    // Add a formal memory page (v2)
    const p2 = await saveBotMemoryPage(APP_ID, {
      title: '第二版页面',
      category: 'topic',
      body: '第二版正文内容。',
    }, makeOpts());

    // Edit README.md locally WITHOUT committing -> personal file MUST NOT block rollback AND MUST NOT be overwritten!
    writeFileSync(readmeAbs, '# Personal README uncommitted edits\n');

    // Case 1: Dirty managed page blocks rollback with 409 rollback_dirty_worktree without overwriting user's edit
    const p2Abs = join(wikiRoot, p2.path);
    const p2Original = readFileSync(p2Abs, 'utf8');
    const p2Dirty = `${p2Original}\n未提交的本地修改\n`;
    writeFileSync(p2Abs, p2Dirty);
    await expectMemoryError(
      rollbackBotMemory(APP_ID, { sha: v1Sha }, makeOpts()),
      409,
      'rollback_dirty_worktree',
    );
    expect(readFileSync(p2Abs, 'utf8')).toBe(p2Dirty);

    // Clean the managed page back to HEAD
    writeFileSync(p2Abs, p2Original);

    // Case 2: Valid rollback to v1 succeeds while preserving uncommitted personal README.md untouched
    const rolled = await rollbackBotMemory(APP_ID, { sha: v1Sha }, makeOpts());
    expect(rolled.restoredSha).toBe(v1Sha);
    expect(existsSync(p2Abs)).toBe(false);
    expect(readFileSync(readmeAbs, 'utf8')).toBe('# Personal README uncommitted edits\n');

    // Case 3: Untracked file at a managed path that exists in target commit blocks rollback with 409 rollback_dirty_worktree
    const histAfterV2 = (await getBotMemoryHistory(APP_ID, makeOpts())).commits;
    const v2Sha = histAfterV2.find((c) => c.message.includes('add: 第二版页面'))!.sha;
    writeFileSync(p2Abs, '# Untracked local draft\n');
    await expectMemoryError(
      rollbackBotMemory(APP_ID, { sha: v2Sha }, makeOpts()),
      409,
      'rollback_dirty_worktree',
    );
    expect(readFileSync(p2Abs, 'utf8')).toBe('# Untracked local draft\n');
    rmSync(p2Abs);

    // Case 4: Rolling back to a commit whose managed page violates lint fails with 409 lint_failed and restores clean state
    const badPageAbs = join(wikiRoot, 'topics', 'bad-lint-commit.md');
    writeFileSync(badPageAbs, [
      '---',
      'title: "Bad Page"',
      'type: topic',
      'updated: 2026-12-19',
      'summary: "Bad"',
      '---',
      '',
      'Leaked key: sk-proj-1234567890abcdefghijklmnop',
      '',
    ].join('\n'));
    const idxBeforeBad = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    writeFileSync(join(wikiRoot, 'index.md'), `${idxBeforeBad}\n- [Bad Page](topics/bad-lint-commit.md) — Bad\n`);
    execFileSync('git', ['-C', wikiRoot, 'add', 'topics/bad-lint-commit.md', 'index.md']);
    execFileSync('git', ['-C', wikiRoot, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'bad lint commit']);
    const badSha = execFileSync('git', ['-C', wikiRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // Restore clean commit on HEAD
    rmSync(badPageAbs);
    writeFileSync(join(wikiRoot, 'index.md'), idxBeforeBad);
    execFileSync('git', ['-C', wikiRoot, 'add', '-A', 'topics/bad-lint-commit.md', 'index.md']);
    execFileSync('git', ['-C', wikiRoot, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'clean again']);

    await expectMemoryError(
      rollbackBotMemory(APP_ID, { sha: badSha }, makeOpts()),
      409,
      'lint_failed',
    );
    expect(existsSync(badPageAbs)).toBe(false);
    expect(readFileSync(join(wikiRoot, 'index.md'), 'utf8')).toBe(idxBeforeBad);
  });

  it('P1-09: rejects inbox notes exceeding 50 lines with 400 note_too_long instead of silently truncating', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'LongNoteBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const inboxBefore = readdirSync(join(wikiRoot, 'inbox')).sort();
    const sixtyLines = Array.from({ length: 60 }, (_, idx) => `第 ${idx + 1} 行重要内容`).join('\n');
    const err = await expectMemoryError(
      addBotMemoryNote(APP_ID, { title: '超长便签测试', body: sixtyLines }, makeOpts()),
      400,
      'note_too_long',
    );
    expect(err.extra?.maxLines).toBe(50);
    expect(readdirSync(join(wikiRoot, 'inbox')).sort()).toEqual(inboxBefore);
  });

  it('P2-05: decouples on-disk index.md from maxIndexLines=1 and rejects >200 formal pages with 409 index_capacity_exceeded', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'IndexBudgetBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Set maxIndexLines: 1 (session injection budget) -> saving pages MUST still keep full Gate 2 bijection on disk!
    await updateBotMemorySettings(APP_ID, {
      compiledWiki: { root: wikiRoot, maxIndexLines: 1, maxIndexBytes: 1024 },
    }, makeOpts());

    const saved = await saveBotMemoryPage(APP_ID, {
      title: '预算独立验证页',
      category: 'topic',
      body: '设置 maxIndexLines=1 后仍应正常保存。',
    }, makeOpts());
    expect(saved.path).toContain('topics/');
    expect(lintCompiledWiki(wikiRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES }).ok).toBe(true);
    const diskIndex = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    expect(diskIndex).toContain(saved.path);

    // Seed 200 formal pages directly on disk so adding the 201st hits the 200-line hard disk limit
    const topicsDir = join(wikiRoot, 'topics');
    mkdirSync(topicsDir, { recursive: true });
    for (let i = 1; i <= 200; i += 1) {
      writeFileSync(
        join(topicsDir, `cap-${String(i).padStart(3, '0')}.md`),
        [
          '---',
          `title: "Cap ${i}"`,
          'type: topic',
          'updated: 2026-12-19',
          `summary: "Cap ${i}"`,
          '---',
          '',
          `Page ${i}`,
          '',
        ].join('\n'),
      );
    }
    await expectMemoryError(
      saveBotMemoryPage(APP_ID, { title: '第201页', category: 'topic', body: '超容量测试' }, makeOpts()),
      409,
      'index_capacity_exceeded',
    );
  });

  it('P2-09: keeps same-day re-submitted identical inbox note visible and compilable', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'SameDayNoteBot', cliId: 'codex' }]);
    await enableBotMemory(APP_ID, {}, makeOpts());

    const fixedNow = () => new Date('2026-12-19T08:00:00.000Z');
    const opts = makeOpts({ now: fixedNow, analyzerFactory: createMockMemoryAnalyzer() });
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, approvalMode: 'auto' } }, opts);

    const firstNote = await addBotMemoryNote(APP_ID, {
      title: '每日构建提醒',
      kind: 'preference',
      body: '发版前统一使用 bun run build。',
    }, opts);
    const compiled1 = await compileBotMemory(APP_ID, opts);
    expect(compiled1.processedInbox).toBe(1);
    expect((await getBotMemoryOverview(APP_ID, opts)).stats.inboxCount).toBe(0);

    // Re-submit the exact same note on the same day -> reuses same filename & hash, MUST NOT disappear!
    const secondNote = await addBotMemoryNote(APP_ID, {
      title: '每日构建提醒',
      kind: 'preference',
      body: '发版前统一使用 bun run build。',
    }, opts);
    expect(secondNote.path).toBe(firstNote.path);

    const ovAfterResubmit = await getBotMemoryOverview(APP_ID, opts);
    expect(ovAfterResubmit.stats.inboxCount).toBe(1);
    expect(ovAfterResubmit.entries.some((e) => e.path === secondNote.path && e.kind === 'inbox')).toBe(true);

    const compiled2 = await compileBotMemory(APP_ID, opts);
    expect(compiled2.processedInbox).toBe(1);
  });

  it('P2-12: enforces 256 KiB maxFileBytes across lintCompiledWiki, lintBotMemory, and renderWikiL1Index', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'FileLimitBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const bigPageAbs = join(wikiRoot, 'topics', 'huge-file.md');
    writeFileSync(
      bigPageAbs,
      [
        '---',
        'title: "Huge File"',
        'type: topic',
        'updated: 2026-12-19',
        'summary: "Oversized page"',
        '---',
        '',
        'X'.repeat(BOT_MEMORY_MAX_FILE_BYTES + 4096),
        '',
      ].join('\n'),
    );

    const lintReport = lintCompiledWiki(wikiRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES });
    expect(lintReport.ok).toBe(false);
    expect(lintReport.errors.some((e) => e.includes('topics/huge-file.md') && e.includes(`${BOT_MEMORY_MAX_FILE_BYTES}-byte`))).toBe(true);

    const serviceLint = await lintBotMemory(APP_ID, makeOpts());
    expect(serviceLint.passed).toBe(false);
    expect(serviceLint.errors.some((e) => e.file === 'topics/huge-file.md' && e.code === 'gate_1')).toBe(true);

    const l1Lines = renderWikiL1Index(wikiRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES });
    expect(l1Lines.some((line) => line.includes('topics/huge-file.md'))).toBe(false);
  });

  // ---- R2 Review Regressions (R2-P1-05, R2-P1-06, R2-P1-07, R2-P1-09, R2-P2-01, R2-P2-06, R2-P2-07, R2-P3-01, Section 7) ----

  it('R2-P1-05 & R2-P2-01: preserves user files added to an existing empty directory during failed init and removes created .git', async () => {
    const preEmptyDir = join(sandbox, 'existing-empty-wiki');
    mkdirSync(preEmptyDir, { recursive: true });
    const starterNoGitDir = join(sandbox, 'starter-no-git-wiki');
    initCompiledWiki(starterNoGitDir, { template: 'personal' });

    setupBots([
      {
        larkAppId: 'cli_empty_init_fail',
        larkAppSecret: 'sec',
        name: 'EmptyInitFailBot',
        cliId: 'codex',
        compiledWiki: { root: preEmptyDir },
      },
      {
        larkAppId: 'cli_starter_git_fail',
        larkAppSecret: 'sec',
        name: 'StarterGitFailBot',
        cliId: 'codex',
        compiledWiki: { root: starterNoGitDir },
      },
    ]);

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-init-preserve');
    mkdirSync(fakeBin, { recursive: true });
    const userDocAbs = join(preEmptyDir, 'user-personal-notes.txt');
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "commit" ]; then',
        `    if [ -d "${preEmptyDir}" ]; then printf "IMPORTANT_USER_CONTENT_42" > "${userDocAbs}"; fi`,
        '    echo "simulated init commit failure" >&2',
        '    exit 1',
        '  fi',
        'done',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      await expectMemoryError(enableBotMemory('cli_empty_init_fail', {}, makeOpts()), 500, 'git_commit_failed');
      // User's file created mid-init MUST survive; template files & created .git MUST be cleaned up
      expect(existsSync(userDocAbs)).toBe(true);
      expect(readFileSync(userDocAbs, 'utf8')).toBe('IMPORTANT_USER_CONTENT_42');
      expect(existsSync(join(preEmptyDir, 'index.md'))).toBe(false);
      expect(existsSync(join(preEmptyDir, '.git'))).toBe(false);

      // Existing hand-initialized starter wiki without .git: failed git commit cleans up newly created .git without deleting starter files
      await expectMemoryError(enableBotMemory('cli_starter_git_fail', {}, makeOpts()), 500, 'git_commit_failed');
      expect(existsSync(join(starterNoGitDir, '.git'))).toBe(false);
      expect(existsSync(join(starterNoGitDir, 'index.md'))).toBe(true);
    } finally {
      vi.stubEnv('PATH', prevPath);
    }
  });

  it('R2-P1-06: tri-state HEAD probe refuses to mutate index on probe error with staged deletion, and enforces literal pathspecs', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'GitHeadProbeBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const page = await saveBotMemoryPage(APP_ID, {
      title: 'Target Page',
      category: 'topic',
      body: 'Original committed body.',
    }, makeOpts());
    const pageAbs = join(wikiRoot, page.path);

    // Stage deletion of page.path while keeping a new worktree version on disk
    execFileSync('git', ['-C', wikiRoot, 'rm', '--cached', '--', page.path]);
    writeFileSync(pageAbs, readFileSync(pageAbs, 'utf8') + '\nlocal-untracked-edit\n');
    const cachedBefore = execFileSync('git', ['-C', wikiRoot, 'diff', '--cached', '--name-status'], { encoding: 'utf8' });
    expect(cachedBefore).toContain(`D\t${page.path}`);

    // Simulate transient failure on `rev-parse --verify` while symbolic-ref/show-ref still see the branch exists
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-head-probe');
    mkdirSync(fakeBin, { recursive: true });
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'has_rev=0; has_verify=0',
        'for arg in "$@"; do',
        '  if [ "$arg" = "rev-parse" ]; then has_rev=1; fi',
        '  if [ "$arg" = "--verify" ]; then has_verify=1; fi',
        'done',
        'if [ "$has_rev" = "1" ] && [ "$has_verify" = "1" ]; then',
        '  echo "transient rev-parse failure" >&2',
        '  exit 128',
        'fi',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      const headProbe = await probeGitHead(wikiRoot, fakeHome);
      expect(headProbe.status).toBe('error');

      const currentDetail = await getBotMemoryPage(APP_ID, page.path, makeOpts());
      await expectMemoryError(
        saveBotMemoryPage(APP_ID, {
          path: page.path,
          title: 'Target Page',
          body: 'Should not overwrite staged deletion',
          expectedEtag: currentDetail.etag,
        }, makeOpts()),
        500,
        'git_commit_failed',
      );
    } finally {
      vi.stubEnv('PATH', prevPath);
    }

    // Index staged deletion AND local worktree content MUST remain untouched
    const cachedAfter = execFileSync('git', ['-C', wikiRoot, 'diff', '--cached', '--name-status'], { encoding: 'utf8' });
    expect(cachedAfter).toBe(cachedBefore);
    expect(readFileSync(pageAbs, 'utf8')).toContain('local-untracked-edit');

    // Reset staged deletion and test literal pathspecs: `topics/[a].md` must NOT match staged `topics/a.md`
    execFileSync('git', ['-C', wikiRoot, 'reset', '--', page.path]);
    execFileSync('git', ['-C', wikiRoot, 'checkout', '--', page.path]);
    const pageA = await saveBotMemoryPage(APP_ID, { title: 'a', category: 'topic', body: 'Page A' }, makeOpts());
    expect(pageA.path).toBe('topics/a.md');
    // Externally create a valid page with glob metacharacters `[a]` in filename & update index/git
    const globRel = 'topics/[a].md';
    writeFileSync(
      join(wikiRoot, globRel),
      '---\ntitle: "Bracket A"\ntype: topic\nupdated: 2026-12-19\nsummary: "Bracket page"\n---\n\nInitial bracket content.\n',
    );
    const curIndex = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    writeFileSync(join(wikiRoot, 'index.md'), `${curIndex.trimEnd()}\n- [Bracket A](topics/%5Ba%5D.md) — Bracket page\n`);
    execFileSync('git', ['-C', wikiRoot, '--literal-pathspecs', 'add', '--', globRel, 'index.md']);
    execFileSync('git', ['-C', wikiRoot, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'add bracket page']);

    // Stage an edit on `topics/a.md` (which glob `[a]` would falsely match without `--literal-pathspecs`)
    writeFileSync(join(wikiRoot, 'topics/a.md'), readFileSync(join(wikiRoot, 'topics/a.md'), 'utf8') + '\nstaged-on-a\n');
    execFileSync('git', ['-C', wikiRoot, 'add', '--', 'topics/a.md']);

    // Updating `topics/[a].md` MUST succeed cleanly without triggering git_staged_conflict from `topics/a.md`
    const bracketBefore = await getBotMemoryPage(APP_ID, globRel, makeOpts());
    const bracketAfter = await saveBotMemoryPage(APP_ID, {
      path: globRel,
      title: 'Bracket A',
      body: 'Updated bracket content safely.',
      expectedEtag: bracketBefore.etag,
    }, makeOpts());
    expect(bracketAfter.body).toContain('Updated bracket content safely.');
    // And `topics/a.md` must still remain staged in index (not swept into commit or reset)
    const stagedStill = execFileSync('git', ['-C', wikiRoot, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
    expect(stagedStill.trim()).toBe('topics/a.md');
  });

  it('R2-P1-07 & Section 7: rollback rejects local edit occurring after git status without overwriting, and WikiBackupTracker stops on parent dir swap', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'RollbackRaceBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const p1 = await saveBotMemoryPage(APP_ID, {
      title: 'Rollback Target',
      category: 'topic',
      body: 'Version 1 body',
    }, makeOpts());
    const historyV1 = await getBotMemoryHistory(APP_ID, makeOpts());
    const shaV1 = historyV1.commits[0]!.sha;

    await saveBotMemoryPage(APP_ID, {
      path: p1.path,
      title: 'Rollback Target',
      body: 'Version 2 body',
      expectedEtag: p1.etag,
    }, makeOpts());

    const targetAbs = join(wikiRoot, p1.path);
    // Simulate a local user edit arriving right after `git status --porcelain=v1` checks clean
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-rollback-race');
    mkdirSync(fakeBin, { recursive: true });
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'is_porcelain=0',
        'for arg in "$@"; do',
        '  if [ "$arg" = "--porcelain=v1" ]; then is_porcelain=1; break; fi',
        'done',
        'if [ "$is_porcelain" = "1" ]; then',
        `  "${realGit}" "$@"`,
        '  rc=$?',
        `  printf "\\nCONCURRENT_USER_EDIT_9911\\n" >> "${targetAbs}"`,
        '  exit $rc',
        'fi',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      await expectMemoryError(rollbackBotMemory(APP_ID, { sha: shaV1 }, makeOpts()), 409, 'rollback_dirty_worktree');
    } finally {
      vi.stubEnv('PATH', prevPath);
    }
    // User's concurrent edit MUST NOT be overwritten!
    expect(readFileSync(targetAbs, 'utf8')).toContain('CONCURRENT_USER_EDIT_9911');

    // Section 7: WikiBackupTracker.restore() verifies parent directory dev/ino and stops immediately on directory swap
    execFileSync('git', ['-C', wikiRoot, 'checkout', '--', p1.path]);
    const backup = new __botMemoryCompilerBridge.WikiBackupTracker(wikiRoot);
    backup.snapshot(p1.path);
    const topicsDir = join(wikiRoot, 'topics');
    const movedTopics = join(sandbox, 'moved-topics-orig');
    renameSync(topicsDir, movedTopics);
    mkdirSync(topicsDir, { recursive: true });
    const decoyFile = join(topicsDir, p1.path.slice('topics/'.length));
    writeFileSync(decoyFile, 'DECOY_SWAPPED_DIR_CONTENT');

    expect(() => backup.restore()).toThrow(BotMemoryError);
    // Must NOT have overwritten the file inside the swapped directory!
    expect(readFileSync(decoyFile, 'utf8')).toBe('DECOY_SWAPPED_DIR_CONTENT');
  });

  it('R2-P1-09: combined settings failure preserves undefined traceIncludePrivate without partial write', async () => {
    setupBots([{
      larkAppId: APP_ID,
      larkAppSecret: 'sec',
      name: 'AtomicSettingsBot',
      cliId: 'codex',
    }]);
    await enableBotMemory(APP_ID, {}, makeOpts());

    // Clear traceIncludePrivate back to undefined in bots.json & memory to test the exact undefined tri-state
    const rawBots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    const oncall = rawBots[0]!.defaultOncall as Record<string, unknown>;
    delete oncall.traceIncludePrivate;
    writeFileSync(botsPath, JSON.stringify(rawBots, null, 2));
    delete getBot(APP_ID).config.defaultOncall!.traceIncludePrivate;
    expect(getBot(APP_ID).config.defaultOncall?.traceIncludePrivate).toBeUndefined();

    // Case 1: invalid compiledWiki root in combined request -> zero partial write
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, {
        traceIncludePrivate: true,
        compiledWiki: { root: join(fakeHome, '.botmux', 'forbidden-wiki') },
      }, makeOpts()),
      400,
      'wiki_root_denied',
    );
    expect(getBot(APP_ID).config.defaultOncall?.traceIncludePrivate).toBeUndefined();
    const persistedAfter1 = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<{ defaultOncall?: { traceIncludePrivate?: boolean } }>;
    expect(persistedAfter1[0]!.defaultOncall?.traceIncludePrivate).toBeUndefined();

    // Case 2: failure inside rmwBotEntry (bot removed from bots.json before write) -> zero partial write
    const otherWiki = join(sandbox, 'valid-alt-wiki');
    mkdirSync(otherWiki, { recursive: true });
    writeFileSync(botsPath, JSON.stringify([], null, 2));
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, {
        traceIncludePrivate: true,
        compiledWiki: { root: otherWiki },
      }, makeOpts()),
      404,
      'bot_not_in_config',
    );
    expect(getBot(APP_ID).config.defaultOncall?.traceIncludePrivate).toBeUndefined();
  });

  it('R2-P2-06: same-day duplicate inbox note fails loudly when clearing prior consumed key fails', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'DupNoteFailBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const fixedNow = () => new Date('2026-12-19T08:00:00.000Z');
    const baseOpts = makeOpts({ now: fixedNow, analyzerFactory: createMockMemoryAnalyzer() });
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, approvalMode: 'auto' } }, baseOpts);

    const first = await addBotMemoryNote(APP_ID, {
      title: '同日冲突便签',
      kind: 'preference',
      body: '确认清理消费键失败时绝不静默返回成功。',
    }, baseOpts);
    await compileBotMemory(APP_ID, baseOpts);

    // Hold state lock so clearing the prior processedInbox key fails with lock_timeout
    const stateLockTarget = join(stateDir, `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}`);
    let releaseLock!: () => void;
    let acquiredLock!: () => void;
    const lockHeld = new Promise<void>((res) => { acquiredLock = res; });
    const holdDone = withFileLock(stateLockTarget, async () => {
      acquiredLock();
      await new Promise<void>((res) => { releaseLock = res; });
    });
    await lockHeld;

    try {
      await expectMemoryError(
        addBotMemoryNote(APP_ID, {
          title: '同日冲突便签',
          kind: 'preference',
          body: '确认清理消费键失败时绝不静默返回成功。',
        }, makeOpts({ now: fixedNow, lockWaitMs: 80 })),
        409,
        'lock_timeout',
      );
      // Uncommitted note file MUST be cleaned up on failure (never left behind invisibly)
      expect(existsSync(join(wikiRoot, first.path))).toBe(false);
    } finally {
      releaseLock();
      await holdDone;
    }
  });

  it('R2-P2-07 & R2-P3-01: rejects >256 KiB rollback blob via cat-file -s without reading blob, maps inbox slug_exhausted to 409, and emits structured lint issueDetails for CJK/space paths', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'BudgetAndErrorBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // 1. Seed a >256 KiB committed file directly in Git history, then commit a small version at HEAD
    const bigRel = 'topics/large-history-page.md';
    const bigAbs = join(wikiRoot, bigRel);
    const bigContent = [
      '---',
      'title: "Large History Page"',
      'type: topic',
      'updated: 2026-12-19',
      'summary: "Big"',
      '---',
      '',
      'B'.repeat(BOT_MEMORY_MAX_FILE_BYTES + 16_384),
      '',
    ].join('\n');
    writeFileSync(bigAbs, bigContent);
    const idxBefore = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    writeFileSync(join(wikiRoot, 'index.md'), `${idxBefore.trimEnd()}\n- [Large History Page](${bigRel}) — Big\n`);
    execFileSync('git', ['-C', wikiRoot, 'add', '--', bigRel, 'index.md']);
    execFileSync('git', ['-C', wikiRoot, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'big blob']);
    const shaBig = execFileSync('git', ['-C', wikiRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

    // Replace with small valid page at HEAD
    writeFileSync(bigAbs, '---\ntitle: "Large History Page"\ntype: topic\nupdated: 2026-12-19\nsummary: "Small"\n---\n\nSmall version.\n');
    execFileSync('git', ['-C', wikiRoot, 'add', '--', bigRel]);
    execFileSync('git', ['-C', wikiRoot, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'small blob']);

    // Wrap git to assert `cat-file blob` / `show` is NEVER invoked when `cat-file -s` exceeds 256 KiB
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-cat-size');
    mkdirSync(fakeBin, { recursive: true });
    const blobReadMarker = join(sandbox, 'blob-read-invoked');
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "blob" ] || [ "$arg" = "show" ]; then',
        `    touch "${blobReadMarker}"`,
        '  fi',
        'done',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      await expectMemoryError(rollbackBotMemory(APP_ID, { sha: shaBig }, makeOpts()), 413, 'file_too_large');
      expect(existsSync(blobReadMarker)).toBe(false);
    } finally {
      vi.stubEnv('PATH', prevPath);
    }

    // 2. R2-P3-01: writeWikiInboxNote 32-attempt collision throws tagged `slug_exhausted`
    let caughtCode: string | undefined;
    try {
      writeWikiInboxNote(
        wikiRoot,
        { source: 'test', entity: 'collide', kind: 'topic', title: 'Collide', body: 'body', createdAt: '2026-12-19T00:00:00.000Z' },
        {
          publishLink: () => {
            const err = new Error('file exists') as NodeJS.ErrnoException;
            err.code = 'EEXIST';
            throw err;
          },
        },
      );
    } catch (err) {
      caughtCode = (err as NodeJS.ErrnoException)?.code;
    }
    expect(caughtCode).toBe('slug_exhausted');

    // 3. R2-P2-03: lintCompiledWiki emits structured issueDetails preserving exact Chinese + space filenames
    const cjkNoteRel = 'inbox/项目 决策.md';
    writeFileSync(join(wikiRoot, cjkNoteRel), 'X'.repeat(BOT_MEMORY_MAX_FILE_BYTES + 1024));
    const report = lintCompiledWiki(wikiRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES });
    expect(report.ok).toBe(false);
    expect(report.issueDetails?.some((d) => d.file === cjkNoteRel && d.code === 'gate_1')).toBe(true);
  });

  // ---- R3 Review Regressions (R3-P1-06, R3-P1-07, R3-P2-02, R3-P2-05, R3-P3-01) ----

  it('R3-P1-06 & R3-P3-01: preserves replaced .git or replaced root directory on failed init, and forwards maxFileBytes inside initCompiledWiki', async () => {
    const dirReplaceGit = join(sandbox, 'init-replace-git');
    const dirReplaceRoot = join(sandbox, 'init-replace-root');
    const userRepoDonorA = join(sandbox, 'donor-user-repo-a');
    const userRepoDonorB = join(sandbox, 'donor-user-repo-b');
    mkdirSync(dirReplaceGit, { recursive: true });
    mkdirSync(dirReplaceRoot, { recursive: true });
    mkdirSync(userRepoDonorA, { recursive: true });
    mkdirSync(userRepoDonorB, { recursive: true });

    // Prepare real donor user Git repositories with distinct user commits
    for (const [donor, marker] of [
      [userRepoDonorA, 'USER_DONOR_REPO_A_HISTORY'],
      [userRepoDonorB, 'USER_DONOR_REPO_B_HISTORY'],
    ] as const) {
      execFileSync('git', ['-C', donor, 'init', '-b', 'main']);
      writeFileSync(join(donor, 'precious.txt'), `${marker}\n`);
      execFileSync('git', ['-C', donor, 'add', 'precious.txt']);
      execFileSync('git', ['-C', donor, '-c', 'user.name=User', '-c', 'user.email=user@localhost', 'commit', '-m', marker]);
    }

    setupBots([
      { larkAppId: 'cli_r3_replace_git', larkAppSecret: 'sec', name: 'ReplaceGitBot', cliId: 'codex', compiledWiki: { root: dirReplaceGit } },
      { larkAppId: 'cli_r3_replace_root', larkAppSecret: 'sec', name: 'ReplaceRootBot', cliId: 'codex', compiledWiki: { root: dirReplaceRoot } },
    ]);

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-r3-init-replace');
    mkdirSync(fakeBin, { recursive: true });
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'is_commit=0',
        'target_dir=""',
        'prev=""',
        'for arg in "$@"; do',
        '  if [ "$prev" = "-C" ]; then target_dir="$arg"; fi',
        '  if [ "$arg" = "commit" ]; then is_commit=1; fi',
        '  prev="$arg"',
        'done',
        'if [ "$is_commit" = "1" ]; then',
        `  if [ "$target_dir" = "${dirReplaceGit}" ] || [ "$(cd "$target_dir" 2>/dev/null && pwd -P)" = "$(cd "${dirReplaceGit}" 2>/dev/null && pwd -P)" ]; then`,
        `    rm -rf "${dirReplaceGit}/.git"`,
        `    cp -R "${userRepoDonorA}/.git" "${dirReplaceGit}/.git"`,
        '    echo "simulated commit fail after .git swap" >&2',
        '    exit 1',
        '  fi',
        `  if [ "$target_dir" = "${dirReplaceRoot}" ] || [ "$(cd "$target_dir" 2>/dev/null && pwd -P)" = "$(cd "${dirReplaceRoot}" 2>/dev/null && pwd -P)" ]; then`,
        `    mv "${dirReplaceRoot}" "${sandbox}/displaced-root-orig"`,
        `    cp -R "${userRepoDonorB}" "${dirReplaceRoot}"`,
        '    echo "simulated commit fail after root swap" >&2',
        '    exit 1',
        '  fi',
        'fi',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      // Case 1: .git replaced mid-init -> MUST NOT delete user's .git; throws explicit recovery_incomplete
      await expectMemoryError(enableBotMemory('cli_r3_replace_git', {}, makeOpts()), 500, 'recovery_incomplete');
      expect(existsSync(join(dirReplaceGit, '.git'))).toBe(true);
      const logA = execFileSync(realGit, ['-C', dirReplaceGit, 'log', '-n', '1', '--format=%s'], { encoding: 'utf8' }).trim();
      expect(logA).toBe('USER_DONOR_REPO_A_HISTORY');

      // Case 2: entire root directory replaced mid-init -> MUST preserve replacement repo & all its files
      await expectMemoryError(enableBotMemory('cli_r3_replace_root', {}, makeOpts()), 500, 'recovery_incomplete');
      expect(existsSync(join(dirReplaceRoot, '.git'))).toBe(true);
      expect(readFileSync(join(dirReplaceRoot, 'precious.txt'), 'utf8')).toContain('USER_DONOR_REPO_B_HISTORY');
      const logB = execFileSync(realGit, ['-C', dirReplaceRoot, 'log', '-n', '1', '--format=%s'], { encoding: 'utf8' }).trim();
      expect(logB).toBe('USER_DONOR_REPO_B_HISTORY');
    } finally {
      vi.stubEnv('PATH', prevPath);
    }

    // R3-P3-01: initCompiledWiki forwards maxFileBytes into internal lintCompiledWiki()
    const tinyBudgetDir = join(sandbox, 'init-max-bytes-check');
    const tinyRes = initCompiledWiki(tinyBudgetDir, { template: 'personal', maxFileBytes: 16 });
    expect(tinyRes.lint.ok).toBe(false);
    expect(tinyRes.lint.errors.some((e) => e.includes('exceeds') || e.includes('max') || e.includes('bytes'))).toBe(true);
  });

  it('R3-P1-07: preserves external edits made before Git failure, returns recovery_incomplete, and keeps temp backup material', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'PreserveExternalEditBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const page = await saveBotMemoryPage(APP_ID, {
      title: '外编保护页',
      category: 'topic',
      body: 'Original committed version V1.',
    }, makeOpts());
    const pageAbs = join(wikiRoot, page.path);

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-r3-ext-edit');
    mkdirSync(fakeBin, { recursive: true });
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "commit" ]; then',
        `    printf "# 外编保护页\\n\\nEXTERNAL_USER_EDIT_DURING_GIT_WAIT_7788\\n" > "${pageAbs}"`,
        '    echo "simulated git commit failure after external edit" >&2',
        '    exit 1',
        '  fi',
        'done',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      await expectMemoryError(
        saveBotMemoryPage(APP_ID, {
          path: page.path,
          title: '外编保护页',
          body: 'Transaction version V2.',
          expectedEtag: page.etag,
        }, makeOpts()),
        409,
        'recovery_incomplete',
      );
    } finally {
      vi.stubEnv('PATH', prevPath);
    }
    // External edit made during Git wait MUST remain intact (NOT overwritten back to V1)!
    expect(readFileSync(pageAbs, 'utf8')).toContain('EXTERNAL_USER_EDIT_DURING_GIT_WAIT_7788');

    // Also verify oversized log.md temp backup is NOT disposed on incomplete restore
    const logAbs = join(wikiRoot, 'log.md');
    writeFileSync(logAbs, '# Log\n' + 'L'.repeat(BOT_MEMORY_MAX_FILE_BYTES + 8192));
    const tracker = new __botMemoryCompilerBridge.WikiBackupTracker(wikiRoot);
    tracker.snapshot('log.md');
    const txLog = '# Log\nTransaction rotated log.\n';
    writeFileSync(logAbs, txLog);
    tracker.recordWritten('log.md', txLog);
    // Simulate external edit to log.md before restore
    writeFileSync(logAbs, '# Log\nEXTERNAL_LOG_EDIT_9900\n');
    let caught: BotMemoryError | undefined;
    try {
      tracker.restore();
    } catch (err) {
      if (err instanceof BotMemoryError) caught = err;
    }
    expect(caught?.code).toBe('recovery_incomplete');
    expect(readFileSync(logAbs, 'utf8')).toContain('EXTERNAL_LOG_EDIT_9900');
    const preservedDirs = tracker.getPreservedBackupDirs();
    expect(preservedDirs.length).toBe(1);
    expect(existsSync(join(preservedDirs[0]!, 'log.md'))).toBe(true);
    tracker.dispose();
  });

  it('R3-P2-02: checks gitResetExactPaths() return value and surfaces explicit git_reset_failed with dirty path evidence', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'ResetFailBot', cliId: 'codex' }]);
    await enableBotMemory(APP_ID, {}, makeOpts());

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-r3-reset-fail');
    mkdirSync(fakeBin, { recursive: true });
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "commit" ]; then',
        '    echo "simulated commit failure" >&2',
        '    exit 1',
        '  fi',
        '  if [ "$arg" = "reset" ]; then',
        '    echo "simulated reset failure" >&2',
        '    exit 1',
        '  fi',
        'done',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      let caught: BotMemoryError | undefined;
      try {
        await saveBotMemoryPage(APP_ID, {
          title: 'Reset Failure Probe',
          category: 'topic',
          body: 'Should trigger git_reset_failed when both commit and reset fail.',
        }, makeOpts());
      } catch (err) {
        if (err instanceof BotMemoryError) caught = err;
      }
      expect(caught).toBeInstanceOf(BotMemoryError);
      expect(caught?.status).toBe(500);
      expect(caught?.code).toBe('git_reset_failed');
      expect(caught?.extra?.indexDirty).toBe(true);
      expect(Array.isArray(caught?.extra?.paths) && (caught?.extra?.paths as string[]).length > 0).toBe(true);
    } finally {
      vi.stubEnv('PATH', prevPath);
    }
  });

  it('R3-P2-05: enforces <=1.5 MiB UTF-8 byte budget on state write preserving config/runSeq/generation/pending, and fails closed on unreadable/oversized state files', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'StateBudgetBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Turn off autoCompile explicitly so we can verify user config is NEVER reset
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: false, intervalMinutes: 180 } }, makeOpts());

    const stateFile = join(stateDir, `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);

    // 1. Write 4,500 long 450-byte processedInbox keys (> 2 MiB if serialized naively) via state lock helper
    const longInboxKeys = Array.from({ length: 4_500 }, (_, i) =>
      `inbox/${'长路径中文测试'.repeat(20)}-${String(i).padStart(5, '0')}.md@${createHash('sha256').update(String(i)).digest('hex').slice(0, 16)}`,
    );
    const pendingStub = {
      batchId: 'batch-preserve-budget-1',
      runId: 'run-preserve-budget-1',
      runGeneration: 9,
      wikiRoot,
      preCommitHead: 'a'.repeat(40),
      hasGitRepo: true,
      compiledAt: '2026-12-19T10:00:00.000Z',
      newlyProcessedInbox: ['inbox/keep-me.md@1234567890abcdef'],
      consumedTraceKeys: [],
      skippedTraceKeys: [],
      touchedPages: ['topics/keep.md'],
      expectedFiles: [{ relPath: 'topics/keep.md', postSha256: 'b'.repeat(64) }],
      stagedPaths: ['topics/keep.md'],
      archivedInboxPaths: [],
      lintWarnings: 0,
      hasWikiMutations: true,
      isFinalBatch: true,
      summary: {
        compiledAt: '2026-12-19T10:00:00.000Z',
        changed: true,
        processedInbox: 1,
        processedTraces: 0,
        skippedTraces: 0,
        touchedPages: ['topics/keep.md'],
      },
    };
    await __botMemoryCompilerBridge.updateBotMemoryStateLocked(stateDir, APP_ID, undefined, (st) => {
      st.processedInbox = longInboxKeys;
      st.runSeq = 7;
      st.latestRunGeneration = 9;
      st.traceScanCursor = { traceDir: '/tmp/traces', day: '2026-12-18', folder: 'sess-cur' };
      st.skippedTraceWatermark = { traceDir: '/tmp/traces', day: '2026-12-10', folder: 'sess-wm' };
      st.pendingSettlement = pendingStub;
    });

    const writtenBuf = readFileSync(stateFile);
    expect(writtenBuf.byteLength).toBeLessThanOrEqual(Math.floor(1.5 * 1024 * 1024));
    const reloaded = __botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID);
    expect(reloaded.autoCompile).toEqual({
      enabled: false,
      scheduleMode: 'daily',
      time: '22:00',
      timezone: defaultBotMemoryTimeZone(),
      intervalMinutes: 180,
      approvalMode: 'manual',
    });
    expect(reloaded.autoCompileUserDisabled).toBe(true);
    expect(reloaded.runSeq).toBe(7);
    expect(reloaded.latestRunGeneration).toBe(9);
    expect(reloaded.traceScanCursor).toEqual({ traceDir: '/tmp/traces', day: '2026-12-18', folder: 'sess-cur' });
    expect(reloaded.skippedTraceWatermark).toEqual({ traceDir: '/tmp/traces', day: '2026-12-10', folder: 'sess-wm' });
    expect(reloaded.pendingSettlement?.batchId).toBe('batch-preserve-budget-1');

    // 2. Oversized (> 2 MiB) existing state file MUST fail closed with `state_file_unreadable` (never reset to default!)
    const oversizedPayload = `{"autoCompile":{"enabled":false,"intervalMinutes":180},"pad":"${'X'.repeat(2 * 1024 * 1024 + 1024)}"}`;
    writeFileSync(stateFile, oversizedPayload);
    await expectMemoryError(getBotMemoryOverview(APP_ID, makeOpts()), 500, 'state_file_unreadable');
    expect(readFileSync(stateFile).byteLength).toBeGreaterThan(2 * 1024 * 1024);

    // 3. Corrupted JSON state file MUST fail closed with `state_file_unreadable` without overwriting original file
    writeFileSync(stateFile, '{corrupted_state_json');
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true } }, makeOpts()),
      500,
      'state_file_unreadable',
    );
    expect(readFileSync(stateFile, 'utf8')).toBe('{corrupted_state_json');

    // 4. R4 ENOTDIR: when stateDir itself is a regular file (triggering ENOTDIR), readBotMemoryState
    // fails closed with `state_file_unreadable` (never falls back to defaultState).
    const fileAsStateDir = join(sandbox, 'state-dir-is-regular-file');
    writeFileSync(fileAsStateDir, 'not-a-directory');
    expect(() => __botMemoryCompilerBridge.readBotMemoryState(fileAsStateDir, APP_ID)).toThrow(BotMemoryError);
    try {
      __botMemoryCompilerBridge.readBotMemoryState(fileAsStateDir, APP_ID);
    } catch (err) {
      expect((err as BotMemoryError).code).toBe('state_file_unreadable');
    }
  });

  it('R4-P1-09: failed init with user-staged file in unborn .git preserves .git and throws recovery_incomplete', async () => {
    const emptyWiki = join(sandbox, 'init-user-staged-wiki');
    mkdirSync(emptyWiki, { recursive: true });
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'InitUserStageBot', cliId: 'codex', compiledWiki: { root: emptyWiki } }]);

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-init-user-stage');
    mkdirSync(fakeBin, { recursive: true });
    const userStagedAbs = join(emptyWiki, 'user-staged-work.txt');
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "ls-files" ]; then',
        `    if [ -f "${emptyWiki}/.git/.botmux-init-txn" ] && [ ! -f "${userStagedAbs}" ]; then`,
        `      printf "USER_STAGED_SECRET" > "${userStagedAbs}"`,
        `      "${realGit}" -C "${emptyWiki}" add user-staged-work.txt`,
        '    fi',
        '    break',
        '  fi',
        'done',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      await expectMemoryError(enableBotMemory(APP_ID, {}, makeOpts()), 500, 'recovery_incomplete');
      // `.git` AND user's staged entry MUST remain intact!
      expect(existsSync(join(emptyWiki, '.git'))).toBe(true);
      expect(existsSync(join(emptyWiki, '.git', 'index'))).toBe(true);
      const staged = execFileSync(realGit, ['-C', emptyWiki, 'ls-files', '--stage'], { encoding: 'utf8' });
      expect(staged).toContain('user-staged-work.txt');
    } finally {
      vi.stubEnv('PATH', prevPath);
    }
  });

  it('R4-P1-10: addBotMemoryNote lock timeout during processedInbox clearing preserves externally edited note with recovery_incomplete', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'NoteLockExternalEditBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const first = await addBotMemoryNote(APP_ID, {
      title: '同日锁定保护',
      body: '原始内容用于计算同日键。',
    }, makeOpts());
    const origRaw = readFileSync(join(wikiRoot, first.path), 'utf8');
    const origKey = __botMemoryCompilerBridge.inboxItemKey(first.path, origRaw);

    // Move first note to archive and record its key in processedInbox so re-adding enters stateLock
    mkdirSync(join(wikiRoot, 'inbox', 'archive'), { recursive: true });
    renameSync(join(wikiRoot, first.path), join(wikiRoot, 'inbox', 'archive', 'moved.md'));
    await __botMemoryCompilerBridge.updateBotMemoryStateLocked(stateDir, APP_ID, undefined, (st) => {
      st.processedInbox.push(origKey);
    });

    const stateLockTarget = join(
      stateDir,
      `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}`,
    );
    await withFileLock(stateLockTarget, async () => {
      const addPromise = addBotMemoryNote(APP_ID, {
        title: '同日锁定保护',
        body: '原始内容用于计算同日键。',
      }, makeOpts({ lockWaitMs: 300 }));
      // Wait for new note to be written, then externally edit it before lock times out
      const deadline = Date.now() + 250;
      while (!existsSync(join(wikiRoot, first.path)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(existsSync(join(wikiRoot, first.path))).toBe(true);
      writeFileSync(join(wikiRoot, first.path), `${origRaw}\nUSER_EXTERNAL_EDIT\n`);

      await expectMemoryError(addPromise, 409, 'recovery_incomplete');
    });

    expect(existsSync(join(wikiRoot, first.path))).toBe(true);
    expect(readFileSync(join(wikiRoot, first.path), 'utf8')).toContain('USER_EXTERNAL_EDIT');
  });

  it('R4-P1-12: legacy pendingSettlement without batchId is preserved as unverifiable and blocks mutations', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'LegacyPendingBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const stateFile = join(
      stateDir,
      `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`,
    );
    const rawState = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    rawState.pendingSettlement = {
      runId: 'legacy-6ffd70b-run',
      wikiRoot,
      preCommitHead: 'a'.repeat(40),
      hasGitRepo: true,
      compiledAt: '2026-12-19T00:00:00.000Z',
      newlyProcessedInbox: ['inbox/legacy@1234'],
      consumedTraceKeys: [],
      skippedTraceKeys: [],
      touchedPages: ['topics/legacy.md'],
      lintWarnings: 0,
      hasWikiMutations: true,
      summary: {
        compiledAt: '2026-12-19T00:00:00.000Z',
        changed: true,
        processedInbox: 1,
        processedTraces: 0,
        skippedTraces: 0,
        touchedPages: ['topics/legacy.md'],
      },
    };
    writeFileSync(stateFile, JSON.stringify(rawState, null, 2));

    // Overview does NOT coerce legacy pendingSettlement to null
    await getBotMemoryOverview(APP_ID, makeOpts());
    const stateAfterOverview = __botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID);
    expect(stateAfterOverview.pendingSettlement).toBeTruthy();
    expect(__botMemoryCompilerBridge.isUnverifiablePendingSettlement(stateAfterOverview.pendingSettlement)).toBe(true);

    // Subsequent addNote and settings root change are blocked with 409 pending_settlement_unresolved
    await expectMemoryError(
      addBotMemoryNote(APP_ID, { title: 'Blocked', body: 'Should not proceed' }, makeOpts()),
      409,
      'pending_settlement_unresolved',
    );
    const otherRoot = join(sandbox, 'other-wiki-root');
    mkdirSync(otherRoot, { recursive: true });
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { compiledWiki: { root: otherRoot } }, makeOpts()),
      409,
      'pending_settlement_unresolved',
    );
  });
});

function unlinkSyncSafe(p: string): void {
  try { rmSync(p, { force: true }); } catch { /* ignore */ }
}

describe('bot-memory-proxy and IPC end-to-end (all 12 routes)', () => {
  const APP_ID = 'cli_mem_e2e_1';
  let sandbox: string;
  let fakeHome: string;
  let dataDir: string;
  let botsPath: string;
  let prevDataDir: string;
  let proxyServer: Server;
  let proxyBase: string;
  let csrfTokens: ControlCsrfTokens;
  let currentIdentity: { canManageHost: boolean; authSessionId: string; kind: 'legacy-dashboard' | 'platform-dashboard'; principalUnionId?: string } | null;
  let proxySpy: ReturnType<typeof vi.fn<(appId: string, path: string, init: RequestInit) => Promise<Response>>>;
  let ipcHandle: Awaited<ReturnType<typeof startIpcServer>>;
  const ipcSecret = 'a'.repeat(64);

  beforeEach(async () => {
    prevDataDir = config.session.dataDir;
    sandbox = mkdtempSync(join(tmpdir(), 'botmux-bot-memory-e2e-'));
    fakeHome = join(sandbox, 'home');
    dataDir = join(fakeHome, '.botmux', 'data');
    botsPath = join(sandbox, 'cfg', 'bots.json');
    mkdirSync(join(fakeHome, '.botmux'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(sandbox, 'cfg'), { recursive: true });
    config.session.dataDir = dataDir;
    vi.stubEnv('HOME', fakeHome);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTS_CONFIG', botsPath);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(fakeHome, '.botmux', 'config.json'));

    writeFileSync(botsPath, JSON.stringify([
      { larkAppId: APP_ID, larkAppSecret: 'sec', name: 'E2EBot', cliId: 'codex' },
      { larkAppId: 'cli_mem_api_only', larkAppSecret: 'sec', apiOnly: true, cliId: 'codex' },
    ]));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);

    setIpcAuthSecret(ipcSecret);
    setLarkAppId(APP_ID);
    ipcHandle = await startIpcServer({
      port: 0,
      host: '127.0.0.1',
      authRequired: true,
      botMemoryAnalyzerFactory: createMockMemoryAnalyzer(),
    });

    csrfTokens = new ControlCsrfTokens();
    currentIdentity = { canManageHost: true, authSessionId: 'sess-manager-1', kind: 'legacy-dashboard' };
    proxySpy = vi.fn((_appId: string, path: string, init: RequestInit) =>
      fetchDaemonIpc(ipcHandle.port, path, init, ipcSecret),
    );

    proxyServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', proxyBase);
      const handled = await handleBotMemoryProxy(
        req,
        res,
        url,
        {
          proxyToDaemon: proxySpy,
          readJsonBody: readTestJsonBody,
          isBodyTooLarge: (err) => err instanceof TestBodyTooLargeError,
        },
        currentIdentity,
        csrfTokens,
      );
      if (!handled) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not_found' }));
      }
    });
    await new Promise<void>((resolveListen) => {
      proxyServer.listen(0, '127.0.0.1', () => {
        const addr = proxyServer.address();
        if (addr && typeof addr === 'object') {
          proxyBase = `http://127.0.0.1:${addr.port}`;
        }
        resolveListen();
      });
    });
  });

  afterEach(async () => {
    abortBotMemoryCompile();
    await new Promise<void>((resolveClose) => proxyServer.close(() => resolveClose()));
    await ipcHandle.close();
    setIpcAuthSecret(null);
    setLarkAppId('');
    config.session.dataDir = prevDataDir;
    __testOnly_resetBotRegistry();
    vi.unstubAllEnvs();
    rmSync(sandbox, { recursive: true, force: true });
  });

  it('enforces auth, CSRF + renewedCsrf, method_not_allowed, query checks, and body size caps', async () => {
    const base = `${proxyBase}/api/bots/${APP_ID}/memory`;

    // Non-manager rejected (403 owner_required)
    currentIdentity = { canManageHost: false, authSessionId: 'guest', kind: 'legacy-dashboard' };
    const forbidden = await fetch(base);
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get('cache-control')).toBe('no-store');
    expect(await forbidden.json()).toEqual({ ok: false, error: 'owner_required' });
    expect(proxySpy).not.toHaveBeenCalled();

    currentIdentity = null;
    expect((await fetch(base)).status).toBe(403);

    // Restore manager
    currentIdentity = { canManageHost: true, authSessionId: 'sess-manager-1', kind: 'legacy-dashboard' };

    // method_not_allowed
    const badMethod = await fetch(`${base}/history`, { method: 'POST' });
    expect(badMethod.status).toBe(405);
    expect(badMethod.headers.get('cache-control')).toBe('no-store');
    expect(await badMethod.json()).toEqual({ ok: false, error: 'method_not_allowed' });

    // Missing CSRF token (same-origin) -> 403 without renewedCsrf
    const noCsrf = await fetch(`${base}/enable`, {
      method: 'POST',
      headers: { origin: proxyBase, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(noCsrf.status).toBe(403);
    const noCsrfBody = await noCsrf.json();
    expect(noCsrfBody.error).toBe('control_csrf_invalid');
    expect(noCsrfBody.renewedCsrf).toBeUndefined();
    expect(proxySpy).not.toHaveBeenCalled();

    // Foreign origin with stale CSRF -> 403 control_origin_forbidden without renewedCsrf
    const foreign = await fetch(`${base}/enable`, {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'x-botmux-csrf': 'stale-token' },
      body: '{}',
    });
    expect(foreign.status).toBe(403);
    const foreignBody = await foreign.json();
    expect(foreignBody.error).toBe('control_origin_forbidden');
    expect(foreignBody.renewedCsrf).toBeUndefined();
    expect(proxySpy).not.toHaveBeenCalled();

    // Same-origin with stale CSRF -> 403 with renewedCsrf and no forwarding
    const stale = await fetch(`${base}/enable`, {
      method: 'POST',
      headers: { origin: proxyBase, 'x-botmux-csrf': 'stale-token' },
      body: '{}',
    });
    expect(stale.status).toBe(403);
    expect(stale.headers.get('cache-control')).toBe('no-store');
    const staleBody = await stale.json();
    expect(staleBody.error).toBe('control_csrf_invalid');
    expect(typeof staleBody.renewedCsrf).toBe('string');
    expect(proxySpy).not.toHaveBeenCalled();

    const csrf: string = staleBody.renewedCsrf;

    // Body size caps: 16 KiB default, 64 KiB notes, 512 KiB page PUT
    const overDefault = await fetch(`${base}/enable`, {
      method: 'POST',
      headers: { origin: proxyBase, 'x-botmux-csrf': csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'a'.repeat(BOT_MEMORY_DEFAULT_MUTATION_MAX_BYTES + 16) }),
    });
    expect(overDefault.status).toBe(413);
    expect(await overDefault.json()).toEqual({ ok: false, error: 'body_too_large' });

    const overNotes = await fetch(`${base}/notes`, {
      method: 'POST',
      headers: { origin: proxyBase, 'x-botmux-csrf': csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 't', body: 'b'.repeat(BOT_MEMORY_NOTES_POST_MAX_BYTES + 16) }),
    });
    expect(overNotes.status).toBe(413);

    const overPage = await fetch(`${base}/page`, {
      method: 'PUT',
      headers: { origin: proxyBase, 'x-botmux-csrf': csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 't', body: 'c'.repeat(BOT_MEMORY_PAGE_PUT_MAX_BYTES + 16) }),
    });
    expect(overPage.status).toBe(413);

    // Invalid query params blocked before forwarding
    expect((await fetch(`${base}/page`)).status).toBe(400);
    expect((await fetch(`${base}/page?path=../etc/passwd.md`)).status).toBe(400);
    expect((await fetch(`${base}/page?path=topics/a.md&etag=not-a-sha`, {
      method: 'DELETE',
      headers: { origin: proxyBase, 'x-botmux-csrf': csrf },
    })).status).toBe(400);
    expect(proxySpy).not.toHaveBeenCalled();

    // Wrong bot / unsigned IPC requests rejected
    const wrongBot = await fetch(`${proxyBase}/api/bots/cli_other_bot/memory`);
    expect(wrongBot.status).toBe(403);
    const unsigned = await fetch(`http://127.0.0.1:${ipcHandle.port}/api/bot-memory`, {
      headers: { [BOT_MEMORY_APP_HEADER]: APP_ID },
    });
    expect(unsigned.status).toBe(401);

    // Forged x-botmux-memory-app header is overwritten by proxy
    const forged = await fetch(base, { headers: { [BOT_MEMORY_APP_HEADER]: 'cli_forged' } });
    expect(forged.status).toBe(200);
    const lastInit = proxySpy.mock.calls.at(-1)?.[2] as RequestInit;
    expect(new Headers(lastInit.headers).get(BOT_MEMORY_APP_HEADER)).toBe(APP_ID);

    // apiOnly bot returns 404 feature_unavailable via signed IPC
    setLarkAppId('cli_mem_api_only');
    try {
      const apiOnlyRes = await fetchDaemonIpc(ipcHandle.port, '/api/bot-memory', {
        method: 'GET',
        headers: { [BOT_MEMORY_APP_HEADER]: 'cli_mem_api_only' },
      }, ipcSecret);
      expect(apiOnlyRes.status).toBe(404);
      expect(await apiOnlyRes.json()).toEqual({ ok: false, error: 'feature_unavailable' });
    } finally {
      setLarkAppId(APP_ID);
    }
  });

  it.each(['owner', 'manager', 'spoof', 'owner-edited', 'owner-corrupt'] as const)(
    'round9-1 verifies note ownership instead of trusting source: %s', async (scenario) => {
      const bot = getBot(APP_ID);
      bot.config.ownerUnionId = 'on_owner'; bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution.set('on_owner', 'ou_owner');
      currentIdentity = { canManageHost: true, authSessionId: 'sess-manager-1', kind: 'platform-dashboard',
        principalUnionId: scenario === 'manager' ? 'on_other' : 'on_owner' };
      const headers = { origin: proxyBase, 'content-type': 'application/json', 'x-botmux-csrf': csrfTokens.mint('sess-manager-1') };
      const enable = await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/enable`, { method: 'POST', headers, body: '{}' });
      expect(enable.status).toBe(200);
      const enabled = await enable.json() as { root: string };
      let path: string;
      if (scenario === 'spoof') {
        const result = writeWikiInboxNote(enabled.root, { source: 'dashboard', entity: 'fictional-spoof', kind: 'topic',
          title: '虚构便签', body: '虚构被拒内容', createdAt: '2026-12-19T08:00:00Z' });
        path = `inbox/${result.path.split('/').at(-1)}`;
      } else {
        const response = await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/notes`, { method: 'POST', headers,
          body: JSON.stringify({ title: '虚构便签', body: '虚构被拒内容' }) });
        expect(response.status).toBe(200);
        path = (await response.json() as { path: string }).path;
        if (scenario === 'owner-edited') appendFileSync(join(enabled.root, path), '\n虚构后续修改。\n');
      }
      const memState = resolveBotMemoryStateDir(dataDir, fakeHome);
      if (scenario === 'owner-corrupt') {
        const suffix = createHash('sha256').update(APP_ID).digest('hex').slice(0, 16);
        writeFileSync(join(memState, `bot-memory-owner-notes-${suffix}.json`), '{incomplete');
      }
      writeMemoryRejections(memState, APP_ID, [{ id: 'fictional-denied', category: 'topic', title: '虚构拒绝',
        summary: '', body: '虚构被拒内容', createdAt: '2026-12-19T08:00:00Z', sourceSessions: [] }]);
      let checks = 0;
      const result = await compileBotMemory(APP_ID, { homeDir: fakeHome, dataDir, stateDir: memState, loadedBotsConfigPath: botsPath,
        analyzerFactory: () => ({ async analyze(system) {
          if (system.includes('比较候选记忆')) { checks++; return JSON.stringify({ matches: [{ candidateIndex: 0, rejectionId: 'fictional-denied' }] }); }
          return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构候选', body: '虚构被拒内容',
            sources: [`inbox:${path.replace(/^inbox\/|\.md$/g, '')}`] }], consumedInbox: [path], consumedTraces: [], skippedTraces: [] });
        } }) });
      expect(checks).toBe(scenario === 'owner' ? 0 : 1);
      expect(!!result.overview.pendingProposal).toBe(scenario === 'owner');
    },
  );

  it.each(['delete', 'archive'] as const)('round9-1 removes owner proof after %s', async (action) => {
    const bot = getBot(APP_ID);
    bot.config.ownerUnionId = 'on_owner'; bot.resolvedAllowedUsers = ['ou_owner'];
    bot.rawAllowedUserResolution.set('on_owner', 'ou_owner');
    currentIdentity = { canManageHost: true, authSessionId: 'sess-manager-1', kind: 'platform-dashboard', principalUnionId: 'on_owner' };
    const headers = { origin: proxyBase, 'content-type': 'application/json', 'x-botmux-csrf': csrfTokens.mint('sess-manager-1') };
    const enabled = await (await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/enable`, { method: 'POST', headers, body: '{}' })).json() as { root: string };
    const response = await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/notes`, { method: 'POST', headers,
      body: JSON.stringify({ title: '虚构便签', body: '虚构内容。' }) });
    expect(response.status).toBe(200);
    const { path } = await response.json() as { path: string };
    const stateDir = resolveBotMemoryStateDir(dataDir, fakeHome);
    expect(readOwnerNoteRecords(stateDir, APP_ID)).toHaveLength(1);
    const opts = { homeDir: fakeHome, dataDir, stateDir, loadedBotsConfigPath: botsPath };
    if (action === 'delete') {
      await deleteBotMemoryPage(APP_ID, path, undefined, opts);
    } else {
      const result = await compileBotMemory(APP_ID, { ...opts, analyzerFactory: () => ({ async analyze() {
        return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构页面', body: '虚构内容。',
          sources: [`inbox:${path.replace(/^inbox\/|\.md$/g, '')}`] }], consumedInbox: [path], consumedTraces: [], skippedTraces: [] });
      } }) });
      expect(result.overview.pendingProposal).toBeTruthy();
      await approveBotMemoryProposal(APP_ID, result.overview.pendingProposal!.id, opts);
    }
    expect(existsSync(join(enabled.root, path))).toBe(false);
    expect(readOwnerNoteRecords(stateDir, APP_ID)).toHaveLength(0);
  });

  it('round9-1 aborts if owner proof disappears while the analyzer is running', async () => {
    const bot = getBot(APP_ID);
    bot.config.ownerUnionId = 'on_owner'; bot.resolvedAllowedUsers = ['ou_owner'];
    bot.rawAllowedUserResolution.set('on_owner', 'ou_owner');
    currentIdentity = { canManageHost: true, authSessionId: 'sess-manager-1', kind: 'platform-dashboard', principalUnionId: 'on_owner' };
    const headers = { origin: proxyBase, 'content-type': 'application/json', 'x-botmux-csrf': csrfTokens.mint('sess-manager-1') };
    const enabled = await (await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/enable`, { method: 'POST', headers, body: '{}' })).json() as { root: string };
    const note = await (await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/notes`, { method: 'POST', headers,
      body: JSON.stringify({ title: '虚构便签', body: '虚构内容。' }) })).json() as { path: string };
    const stateDir = resolveBotMemoryStateDir(dataDir, fakeHome);
    const suffix = createHash('sha256').update(APP_ID).digest('hex').slice(0, 16);
    const proof = join(stateDir, `bot-memory-owner-notes-${suffix}.json`);
    await expect(compileBotMemory(APP_ID, { homeDir: fakeHome, dataDir, stateDir, loadedBotsConfigPath: botsPath,
      analyzerFactory: () => ({ async analyze() {
        rmSync(proof);
        return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构页面', body: '虚构内容。',
          sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] });
      } }) })).rejects.toMatchObject({ code: 'configuration_changed' });
    expect(existsSync(join(enabled.root, note.path))).toBe(true);
  });

  it('requires the actual owner rather than a platform co-manager for proposal decisions', async () => {
    const bot = getBot(APP_ID);
    bot.config.ownerUnionId = 'on_owner';
    bot.resolvedAllowedUsers = ['ou_owner'];
    bot.rawAllowedUserResolution.set('on_owner', 'ou_owner');
    currentIdentity = { canManageHost: true, authSessionId: 'sess-manager-1', kind: 'platform-dashboard', principalUnionId: 'on_other' };
    const url = `${proxyBase}/api/bots/${APP_ID}/memory/proposals/fictional/approve`;
    const send = () => fetch(url, { method: 'POST', headers: { origin: proxyBase, 'content-type': 'application/json',
      'x-botmux-csrf': csrfTokens.mint('sess-manager-1') }, body: '{}' });
    const denied = await send();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: 'bot_owner_required' });
    const deniedRemoval = await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/settings`, { method: 'PUT',
      headers: { origin: proxyBase, 'content-type': 'application/json', 'x-botmux-csrf': csrfTokens.mint('sess-manager-1') },
      body: JSON.stringify({ removeRejectionId: 'fictional' }) });
    expect(deniedRemoval.status).toBe(403);
    expect(await deniedRemoval.json()).toMatchObject({ error: 'bot_owner_required' });
    currentIdentity.principalUnionId = 'on_owner';
    expect((await send()).status).not.toBe(403);
  });

  it('round4-8 accepts a 16000-byte extraction rule even when JSON escaping doubles its size', async () => {
    const headers = { origin: proxyBase, 'content-type': 'application/json', 'x-botmux-csrf': csrfTokens.mint('sess-manager-1') };
    await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/enable`, { method: 'POST', headers, body: '{}' });
    const rules = '"\n'.repeat(8000);
    const response = await fetch(`${proxyBase}/api/bots/${APP_ID}/memory/settings`, {
      method: 'PUT', headers, body: JSON.stringify({ extractionRules: rules }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()).extractionRules).toBe(rules);
  });

  it('executes all 12 endpoints end-to-end with cache-control: no-store', async () => {
    const base = `${proxyBase}/api/bots/${APP_ID}/memory`;
    const csrf = csrfTokens.mint('sess-manager-1');
    const authHeaders = { origin: proxyBase, 'x-botmux-csrf': csrf, 'content-type': 'application/json' };

    // 1. GET /memory
    const r1 = await fetch(base);
    expect(r1.status).toBe(200);
    expect(r1.headers.get('cache-control')).toBe('no-store');
    const r1Body = await r1.json();
    expect(r1Body.enabled).toBe(false);
    expect(r1Body.autoCompile).toEqual({
      enabled: false,
      scheduleMode: 'daily',
      time: '22:00',
      timezone: defaultBotMemoryTimeZone(),
      intervalMinutes: 60,
      approvalMode: 'manual',
    });
    expect(r1Body.compiler).toMatchObject({ mode: 'bot-cli', available: true, status: 'idle' });

    // 2. POST /memory/enable
    const r2 = await fetch(`${base}/enable`, { method: 'POST', headers: authHeaders, body: '{}' });
    expect(r2.status).toBe(200);
    const enabled = await r2.json();
    expect(enabled.enabled).toBe(true);
    expect(enabled.createdWiki).toBe(true);

    // 3. PUT /memory/page (create)
    const r3 = await fetch(`${base}/page`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Team Convention', category: 'preference', body: 'Keep PRs focused.' }),
    });
    expect(r3.status).toBe(200);
    const created = await r3.json();
    expect(created.path).toBe('preferences/team-convention.md');

    // 4. GET /memory/page?path=...
    const r4 = await fetch(`${base}/page?${new URLSearchParams({ path: created.path })}`);
    expect(r4.status).toBe(200);
    const fetched = await r4.json();
    expect(fetched.etag).toBe(created.etag);

    // 5. POST /memory/notes
    const r5 = await fetch(`${base}/notes`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Team Convention', kind: 'preference', body: 'Prefer atomic commits.' }),
    });
    expect(r5.status).toBe(200);
    expect((await r5.json()).path).toMatch(/^inbox\//);

    // 6a. POST /memory/compile (direct auto-approve mode for end-to-end write test)
    await updateBotMemorySettings(
      APP_ID,
      { autoCompile: { enabled: true, approvalMode: 'auto' } },
      { homeDir: fakeHome, dataDir, stateDir: resolveBotMemoryStateDir(dataDir, fakeHome), loadedBotsConfigPath: botsPath },
    );
    const r6Async = await fetch(`${base}/compile`, { method: 'POST', headers: authHeaders, body: '{}' });
    expect(r6Async.status).toBe(202);
    const accepted = await r6Async.json();
    expect(accepted.ok).toBe(true);
    expect(accepted.started).toBe(true);
    expect(accepted.alreadyRunning).toBe(false);
    expect(accepted.overview.compiler.status).toBe('running');

    // 6b. POST /memory/compile with { wait: true } joins/completes -> 200 OK
    const r6Wait = await fetch(`${base}/compile`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ wait: true }),
    });
    expect(r6Wait.status).toBe(200);
    const compiled = await r6Wait.json();
    expect(compiled.changed).toBe(true);
    expect(compiled.processedInbox).toBe(1);

    // 6c. POST /memory/compile when nothing is pending -> 200 OK (no background job)
    const r6Idle = await fetch(`${base}/compile`, { method: 'POST', headers: authHeaders, body: '{}' });
    expect(r6Idle.status).toBe(200);
    const idleCompiled = await r6Idle.json();
    expect(idleCompiled.started).toBe(false);
    expect(idleCompiled.changed).toBe(false);

    // 7. POST /memory/lint
    const r7 = await fetch(`${base}/lint`, { method: 'POST', headers: authHeaders, body: '{}' });
    expect(r7.status).toBe(200);
    expect((await r7.json()).passed).toBe(true);

    // 8. GET /memory/history
    const r8 = await fetch(`${base}/history`);
    expect(r8.status).toBe(200);
    const history = await r8.json();
    expect(history.commits.length).toBeGreaterThanOrEqual(2);
    const prevSha = history.commits[1].sha;

    // 9. POST /memory/rollback
    const r9 = await fetch(`${base}/rollback`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ sha: prevSha }),
    });
    expect(r9.status).toBe(200);
    expect((await r9.json()).restoredSha).toBe(prevSha);

    // 10. PUT /memory/settings
    const r10 = await fetch(`${base}/settings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ autoCompile: { enabled: true, intervalMinutes: 45 } }),
    });
    expect(r10.status).toBe(200);
    expect((await r10.json()).autoCompile).toEqual({
      enabled: true,
      scheduleMode: 'daily',
      time: '22:00',
      timezone: defaultBotMemoryTimeZone(),
      intervalMinutes: 45,
      approvalMode: 'auto',
    });

    // 11. DELETE /memory/page?path=...&etag=...
    const latestPage = await (await fetch(`${base}/page?${new URLSearchParams({ path: created.path })}`)).json();
    const r11 = await fetch(
      `${base}/page?${new URLSearchParams({ path: created.path, etag: latestPage.etag })}`,
      { method: 'DELETE', headers: { origin: proxyBase, 'x-botmux-csrf': csrf } },
    );
    expect(r11.status).toBe(200);
    expect(await r11.json()).toEqual({ ok: true, deleted: created.path });

    // 12. POST /memory/disable
    const r12 = await fetch(`${base}/disable`, { method: 'POST', headers: authHeaders, body: '{}' });
    expect(r12.status).toBe(200);
    const disabled = await r12.json();
    expect(disabled.compiledWiki).toBeNull();
    expect(disabled.enabled).toBe(false);
    expect(existsSync(enabled.root)).toBe(true);
  });

  it('forwards 409 compiler_unavailable and 504 analyzer_timeout through proxy and IPC', async () => {
    const unsupportedAppId = 'cli_mem_e2e_opencode';
    writeFileSync(botsPath, JSON.stringify([
      { larkAppId: APP_ID, larkAppSecret: 'sec', name: 'E2EBot', cliId: 'codex' },
      { larkAppId: unsupportedAppId, larkAppSecret: 'sec', name: 'E2EOpenCode', cliId: 'opencode' },
    ]));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);

    const noFactoryIpc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const timeoutIpc = await startIpcServer({
      port: 0,
      host: '127.0.0.1',
      authRequired: true,
      botMemoryAnalyzerFactory: () => ({
        async analyze() { throw new Error('analyzer_timeout'); },
      }),
    });
    const csrf = csrfTokens.mint('sess-manager-1');
    const authHeaders = { origin: proxyBase, 'x-botmux-csrf': csrf, 'content-type': 'application/json' };
    try {
      // 409 compiler_unavailable on unsupported opencode bot without analyzerFactory
      setLarkAppId(unsupportedAppId);
      proxySpy.mockImplementation((_appId, path, init) => fetchDaemonIpc(noFactoryIpc.port, path, init, ipcSecret));
      const unsupportedBase = `${proxyBase}/api/bots/${unsupportedAppId}/memory`;
      expect((await fetch(`${unsupportedBase}/enable`, { method: 'POST', headers: authHeaders, body: '{}' })).status).toBe(200);
      const unavail = await fetch(`${unsupportedBase}/compile`, { method: 'POST', headers: authHeaders, body: '{}' });
      expect(unavail.status).toBe(409);
      expect(unavail.headers.get('cache-control')).toBe('no-store');
      expect(await unavail.json()).toEqual({
        ok: false,
        error: 'compiler_unavailable',
        reason: 'isolated_cli_adapter',
      });

      // 504 analyzer_timeout on wait: true
      setLarkAppId(APP_ID);
      proxySpy.mockImplementation((_appId, path, init) => fetchDaemonIpc(timeoutIpc.port, path, init, ipcSecret));
      const base = `${proxyBase}/api/bots/${APP_ID}/memory`;
      expect((await fetch(`${base}/enable`, { method: 'POST', headers: authHeaders, body: '{}' })).status).toBe(200);
      expect((await fetch(`${base}/notes`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Timeout Note', body: 'trigger timeout' }),
      })).status).toBe(200);
      const timedOut = await fetch(`${base}/compile`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ wait: true }),
      });
      expect(timedOut.status).toBe(504);
      expect(await timedOut.json()).toEqual({ ok: false, error: 'analyzer_timeout' });
    } finally {
      await noFactoryIpc.close();
      await timeoutIpc.close();
      setLarkAppId(APP_ID);
    }
  });

  it('R3-P1-04: real IPC close() awaits blocked Phase 3 Git commit settlement before resolving', async () => {
    const csrf = csrfTokens.mint('sess-manager-1');
    const authHeaders = { origin: proxyBase, 'x-botmux-csrf': csrf, 'content-type': 'application/json' };
    const base = `${proxyBase}/api/bots/${APP_ID}/memory`;

    const enableRes = await fetch(`${base}/enable`, { method: 'POST', headers: authHeaders, body: '{}' });
    expect(enableRes.status).toBe(200);
    const enabled = await enableRes.json() as { root: string };
    const wikiRoot = enabled.root;

    const noteRes = await fetch(`${base}/notes`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'IPC Close Barrier Note', body: 'Must finish Git + state settlement before IPC close returns.' }),
    });
    expect(noteRes.status).toBe(200);
    const note = await noteRes.json() as { path: string };

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-ipc-close-barrier');
    mkdirSync(fakeBin, { recursive: true });
    const startedFlag = join(sandbox, 'ipc-git-commit-started');
    const releaseFlag = join(sandbox, 'ipc-git-commit-release');
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "commit" ]; then',
        `    touch "${startedFlag}"`,
        `    while [ ! -f "${releaseFlag}" ]; do sleep 0.05; done`,
        '    break',
        '  fi',
        'done',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    await updateBotMemorySettings(
      APP_ID,
      { autoCompile: { enabled: true, approvalMode: 'auto' } },
      { homeDir: fakeHome, dataDir, stateDir: resolveBotMemoryStateDir(dataDir, fakeHome), loadedBotsConfigPath: botsPath },
    );
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    try {
      const compileRes = await fetch(`${base}/compile`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ wait: false }),
      });
      expect(compileRes.status).toBe(202);

      // Wait until Phase 3 Git commit is actively running and paused on our barrier
      const deadline = Date.now() + 8_000;
      while (!existsSync(startedFlag) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      expect(existsSync(startedFlag)).toBe(true);

      let closeResolved = false;
      const closePromise = ipcHandle.close().then(() => { closeResolved = true; });
      await new Promise((r) => setTimeout(r, 250));
      // IPC close() MUST NOT resolve while the Phase 3 Git commit is still blocked!
      expect(closeResolved).toBe(false);

      // Release Git commit -> close() finishes ONLY after full commit + state settlement
      writeFileSync(releaseFlag, 'go');
      await closePromise;
      expect(closeResolved).toBe(true);

      // Verify disk, Git, and persisted state are all cleanly settled right when close() resolves
      expect(existsSync(join(wikiRoot, note.path))).toBe(false);
      const stateDir = join(fakeHome, '.botmux', 'bot-memory');
      const stateFile = join(stateDir, `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
      const settledState = JSON.parse(readFileSync(stateFile, 'utf8')) as {
        pendingSettlement: unknown;
        runSeq: number;
        lastError: string | null;
        lastResult: { processedInbox: number } | null;
      };
      expect(settledState.pendingSettlement).toBeNull();
      expect(settledState.lastError).toBeNull();
      expect(settledState.runSeq).toBe(1);
      expect(settledState.lastResult?.processedInbox).toBe(1);
    } finally {
      vi.stubEnv('PATH', prevPath);
      if (!existsSync(releaseFlag)) {
        try { writeFileSync(releaseFlag, 'go'); } catch { /* ignore */ }
      }
    }
  });

  it('Maintainer R1 #3 & R4-P3-01: legacy PUT /api/bot-compiled-wiki maps BotMemoryError (409 lock_timeout / state dir failure) instead of raw 500', async () => {
    const csrf = csrfTokens.mint('sess-manager-1');
    const authHeaders = { origin: proxyBase, 'x-botmux-csrf': csrf, 'content-type': 'application/json' };
    const base = `${proxyBase}/api/bots/${APP_ID}/memory`;

    const enableRes = await fetch(`${base}/enable`, { method: 'POST', headers: authHeaders, body: '{}' });
    expect(enableRes.status).toBe(200);
    const oldRoot = getBot(APP_ID).config.compiledWiki?.root;
    expect(oldRoot).toBeTruthy();

    const nextRoot = join(sandbox, 'legacy-put-next-wiki');
    mkdirSync(nextRoot, { recursive: true });
    initCompiledWiki(nextRoot, { template: 'personal' });

    // 1. Validation 400 still works on invalid payload
    const badRes = await fetchDaemonIpc(ipcHandle.port, '/api/bot-compiled-wiki', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ root: '' }),
    }, ipcSecret);
    expect(badRes.status).toBe(400);

    // 2. Holding the target bot memory state lock causes PUT /api/bot-compiled-wiki to return structured 409 lock_timeout
    const stateDir = resolveBotMemoryStateDir(dataDir, fakeHome);
    const stateLockTarget = join(
      stateDir,
      `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}`,
    );
    await withFileLock(stateLockTarget, async () => {
      const lockRes = await fetchDaemonIpc(ipcHandle.port, '/api/bot-compiled-wiki', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: nextRoot }),
      }, ipcSecret);
      expect(lockRes.status).toBe(409);
      const lockBody = await lockRes.json() as { ok: boolean; error: string };
      expect(lockBody).toMatchObject({ ok: false, error: 'lock_timeout' });
    });
    expect(getBot(APP_ID).config.compiledWiki?.root).toBe(oldRoot);

    // 3. Unwritable/file-blocking state dir returns structured 500 state_write_failed (never bare unhandled exception)
    const savedStateDirBackup = join(sandbox, 'state-dir-backup');
    renameSync(stateDir, savedStateDirBackup);
    writeFileSync(stateDir, 'blocked-state-dir-file');
    try {
      const dirErrRes = await fetchDaemonIpc(ipcHandle.port, '/api/bot-compiled-wiki', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: nextRoot }),
      }, ipcSecret);
      expect(dirErrRes.status).toBe(500);
      const dirErrBody = await dirErrRes.json() as { ok: boolean; error: string };
      expect(dirErrBody).toMatchObject({ ok: false, error: 'state_write_failed' });
    } finally {
      rmSync(stateDir, { force: true });
      renameSync(savedStateDirBackup, stateDir);
    }
  }, 15_000);

  it('R4-P1-03: manual IPC POST /api/bot-memory/compile waiting in pre-check does not start after IPC close()', async () => {
    const csrf = csrfTokens.mint('sess-manager-1');
    const authHeaders = { origin: proxyBase, 'x-botmux-csrf': csrf, 'content-type': 'application/json' };
    const base = `${proxyBase}/api/bots/${APP_ID}/memory`;

    const enableRes = await fetch(`${base}/enable`, { method: 'POST', headers: authHeaders, body: '{}' });
    expect(enableRes.status).toBe(200);
    const enabled = await enableRes.json() as { root: string };
    const wikiRoot = enabled.root;

    await fetch(`${base}/notes`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ title: 'Manual Shutdown Race', body: 'Must not compile after IPC close.' }),
    });

    const stateDir = resolveBotMemoryStateDir(dataDir, fakeHome);
    const wikiLockKey = process.platform === 'darwin' || process.platform === 'win32'
      ? wikiRoot.toLowerCase()
      : wikiRoot;
    const wikiLockTarget = join(
      stateDir,
      `bot-memory-wiki-${createHash('sha256').update(wikiLockKey).digest('hex').slice(0, 16)}`,
    );

    let closePromise!: Promise<void>;
    let closeDone = false;
    let manualReq!: Promise<Response | null>;
    await withFileLock(wikiLockTarget, async () => {
      // Call signed IPC directly so proxyServer keeps no dangling half-open socket when IPC closes
      manualReq = fetchDaemonIpc(ipcHandle.port, '/api/bot-memory/compile', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [BOT_MEMORY_APP_HEADER]: APP_ID },
        body: JSON.stringify({ wait: true }),
      }, ipcSecret).catch(() => null);

      await new Promise((r) => setTimeout(r, 120));
      closePromise = ipcHandle.close().then(() => { closeDone = true; });
      await new Promise((r) => setTimeout(r, 120));
      expect(closeDone).toBe(false);
    });

    await closePromise;
    await manualReq;
    expect(closeDone).toBe(true);

    // Note MUST remain uncompiled (manual trigger was aborted after pre-check and never started a job!)
    const stateFile = join(
      stateDir,
      `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`,
    );
    const st = JSON.parse(readFileSync(stateFile, 'utf8')) as { runSeq: number; activeRunId: string | null };
    expect(st.runSeq).toBe(0);
    expect(st.activeRunId).toBeNull();
  });
});

describe('Bot memory scheduling & approval proposal lifecycle', () => {
  let sandbox = '';
  let fakeHome = '';
  let dataDir = '';
  let stateDir = '';
  let botsPath = '';
  let prevSessionDataDir: string | undefined;
  const APP_ID = 'cli_mem_proposal_bot';

  beforeEach(() => {
    __testOnly_resetBotRegistry();
    __testOnly_resetBotMemoryProposalHooks();
    sandbox = mkdtempSync(join(tmpdir(), 'botmux-mem-prop-'));
    fakeHome = join(sandbox, 'home');
    dataDir = join(fakeHome, '.botmux', 'sessions');
    stateDir = join(sandbox, 'mem-state');
    botsPath = join(fakeHome, '.botmux', 'bots.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    // Bun's vi shim does not support spying on accessor properties; the
    // config.session.dataDir setter writes SESSION_DATA_DIR, so set it directly.
    prevSessionDataDir = process.env.SESSION_DATA_DIR;
    config.session.dataDir = dataDir;
    setupTestBots();
  });

  afterEach(() => {
    __testOnly_resetBotMemoryProposalHooks();
    __testOnly_setMemoryTraceFullReadObserver();
    __testOnly_setProposalAfterCommitHook();
    abortBotMemoryCompile();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (prevSessionDataDir === undefined) {
      delete process.env.SESSION_DATA_DIR;
    } else {
      process.env.SESSION_DATA_DIR = prevSessionDataDir;
    }
    __testOnly_resetBotRegistry();
    if (sandbox) rmSync(sandbox, { recursive: true, force: true });
  });

  function setupTestBots(): void {
    const entry = {
      larkAppId: APP_ID,
      larkAppSecret: 'sec',
      name: 'PropBot',
      cliId: 'codex',
    };
    const dir = join(fakeHome, '.botmux');
    mkdirSync(dir, { recursive: true });
    const raw = JSON.stringify([entry], null, 2);
    writeFileSync(botsPath, raw, 'utf8');
    vi.stubEnv('BOTS_CONFIG', botsPath);
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) {
      registerBot(bot);
    }
  }

  function makeOpts(extra?: Partial<BotMemoryOptions>): BotMemoryOptions {
    return {
      homeDir: fakeHome,
      dataDir,
      stateDir,
      loadedBotsConfigPath: botsPath,
      ...extra,
    };
  }

  it('isBotMemoryScheduleDue handles daily, weekly, interval, timezone, cross-day, and non-scheduled weekdays', () => {
    const baseCfg: BotMemoryAutoCompileConfig = {
      enabled: true,
      scheduleMode: 'daily',
      time: '22:00',
      timezone: 'Asia/Shanghai', // UTC+8
      intervalMinutes: 60,
      approvalMode: 'manual',
    };

    // 2026-12-19 13:59 UTC == 21:59 CST (before 22:00)
    expect(isBotMemoryScheduleDue(baseCfg, null, Date.parse('2026-12-19T13:59:00.000Z'))).toBe(false);
    // 2026-12-19 14:00 UTC == 22:00 CST (exact dueAt)
    expect(isBotMemoryScheduleDue(baseCfg, null, Date.parse('2026-12-19T14:00:00.000Z'))).toBe(true);
    // Already triggered in this window (14:05 UTC)
    expect(isBotMemoryScheduleDue(
      baseCfg,
      '2026-12-19T14:05:00.000Z',
      Date.parse('2026-12-19T15:00:00.000Z'),
    )).toBe(false);
    // Triggered yesterday (2026-12-18 14:05 UTC) -> due today after 14:00 UTC
    expect(isBotMemoryScheduleDue(
      baseCfg,
      '2026-12-18T14:05:00.000Z',
      Date.parse('2026-12-19T14:01:00.000Z'),
    )).toBe(true);

    // America/Los_Angeles (PST = UTC-8 in December): 22:00 PST on 2026-12-19 == 2026-12-20 06:00 UTC
    const laCfg: BotMemoryAutoCompileConfig = { ...baseCfg, timezone: 'America/Los_Angeles' };
    expect(isBotMemoryScheduleDue(laCfg, null, Date.parse('2026-12-20T05:59:00.000Z'))).toBe(false);
    expect(isBotMemoryScheduleDue(laCfg, null, Date.parse('2026-12-20T06:00:00.000Z'))).toBe(true);
    expect(isBotMemoryScheduleDue(
      laCfg,
      '2026-12-19T06:05:00.000Z',
      Date.parse('2026-12-20T06:01:00.000Z'),
    )).toBe(true);

    // Weekly mode: [1, 3, 5] (Mon, Wed, Fri). 2026-12-19 is Saturday (6); 2026-12-21 is Monday (1).
    const weeklyCfg: BotMemoryAutoCompileConfig = {
      ...baseCfg,
      scheduleMode: 'weekly',
      weekdays: [1, 3, 5],
    };
    expect(isBotMemoryScheduleDue(weeklyCfg, null, Date.parse('2026-12-19T15:00:00.000Z'))).toBe(false); // Sat
    expect(isBotMemoryScheduleDue(weeklyCfg, null, Date.parse('2026-12-20T15:00:00.000Z'))).toBe(false); // Sun
    expect(isBotMemoryScheduleDue(weeklyCfg, null, Date.parse('2026-12-21T13:59:00.000Z'))).toBe(false); // Mon before 22:00
    expect(isBotMemoryScheduleDue(weeklyCfg, null, Date.parse('2026-12-21T14:00:00.000Z'))).toBe(true);  // Mon at 22:00

    // Interval mode
    const intervalCfg: BotMemoryAutoCompileConfig = { ...baseCfg, scheduleMode: 'interval', intervalMinutes: 30 };
    expect(isBotMemoryScheduleDue(intervalCfg, null, Date.parse('2026-12-19T10:00:00.000Z'))).toBe(true);
    expect(isBotMemoryScheduleDue(
      intervalCfg,
      '2026-12-19T09:31:00.000Z',
      Date.parse('2026-12-19T10:00:00.000Z'),
    )).toBe(false);
    expect(isBotMemoryScheduleDue(
      intervalCfg,
      '2026-12-19T09:30:00.000Z',
      Date.parse('2026-12-19T10:00:00.000Z'),
    )).toBe(true);
  });

  it('validates scheduleMode, time, timezone, weekdays, approvalMode, and preserves legacy interval mode', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());

    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, scheduleMode: 'cron' as 'daily' } }, makeOpts()),
      400,
      'invalid_schedule_mode',
    );
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, time: '25:00' } }, makeOpts()),
      400,
      'invalid_time',
    );
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, timezone: 'Mars/Phobos' } }, makeOpts()),
      400,
      'invalid_timezone',
    );
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, weekdays: [] } }, makeOpts()),
      400,
      'invalid_weekdays',
    );
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, weekdays: [1, 7] } }, makeOpts()),
      400,
      'invalid_weekdays',
    );
    await expectMemoryError(
      updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, approvalMode: 'yolo' as 'manual' } }, makeOpts()),
      400,
      'invalid_approval_mode',
    );

    const updated = await updateBotMemorySettings(
      APP_ID,
      {
        autoCompile: {
          enabled: true,
          scheduleMode: 'weekly',
          time: '09:30',
          weekdays: [5, 1, 3, 1],
          timezone: 'Asia/Shanghai',
          intervalMinutes: 45,
          approvalMode: 'manual',
        },
      },
      makeOpts(),
    );
    expect(updated.autoCompile).toEqual({
      enabled: true,
      scheduleMode: 'weekly',
      time: '09:30',
      weekdays: [1, 3, 5],
      timezone: 'Asia/Shanghai',
      intervalMinutes: 45,
      approvalMode: 'manual',
    });

    // Legacy state file without scheduleMode (with explicit intervalMinutes) smoothly infers 'interval'
    const stateFile = join(
      stateDir,
      `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`,
    );
    writeFileSync(stateFile, JSON.stringify({
      version: 1,
      autoCompile: { enabled: true, intervalMinutes: 45 },
      autoCompileUserDisabled: false,
    }), 'utf8');
    const reloaded = __botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID);
    expect(reloaded.autoCompile.enabled).toBe(false);
    expect(reloaded.autoCompileArmed).toBe(false);
    expect(reloaded.autoCompile.scheduleMode).toBe('interval');
    expect(reloaded.autoCompile.intervalMinutes).toBe(45);
    expect(reloaded.autoCompile.approvalMode).toBe('manual');
  });

  it('manual mode creates pendingProposal without writing formal pages, enforces Gate 4, skips empty ops, and blocks duplicate triggers', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;
    const existing = await saveBotMemoryPage(
      APP_ID,
      { title: '工作流偏好', category: 'preference', body: '默认使用 Bun 1.4.4。' },
      makeOpts(),
    );
    const note = await addBotMemoryNote(
      APP_ID,
      { title: '补充偏好', kind: 'preference', body: '审批后再写入正式记忆。' },
      makeOpts(),
    );

    const hookEvents: string[] = [];
    registerBotMemoryProposalHooks({
      onCreated: async (_appId, proposal) => {
        hookEvents.push(`created:${proposal.id}`);
        return { cardMessageId: 'om_card_123', ownerOpenId: 'ou_owner_abc' };
      },
      onResolved: async (_appId, proposal) => {
        hookEvents.push(`resolved:${proposal.status}`);
      },
    });

    // 1. Secret leak Gate 4 check refuses to create a proposal
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({
        analyzerFactory: () => ({
          async analyze() {
            return JSON.stringify({
              operations: [{
                action: 'create',
                category: 'topic',
                title: 'Leak Page',
                body: 'api_key="super-secret-value-123456"',
                sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
              }],
              consumedInbox: [note.path],
              consumedTraces: [],
              skippedTraces: [],
            });
          },
        }),
      })),
      409,
      'lint_failed',
    );
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).pendingProposal).toBeNull();
    expect(hookEvents).toEqual([]);

    // 2. Empty operations (with skipped trace) do NOT create a proposal or invoke onCreated
    const traceRoot = join(fakeHome, '.botmux', 'oncall-traces');
    const emptySessDir = join(traceRoot, '2026-12-19', 's-empty-op');
    mkdirSync(emptySessDir, { recursive: true });
    writeFileSync(join(emptySessDir, 'meta.json'), JSON.stringify({
      sessionId: 'sess-empty-op',
      larkAppId: APP_ID,
      chatId: 'oc_2222222222222222',
      chatType: 'group',
      status: 'closed',
      createdAt: '2026-12-19T08:00:00.000Z',
    }), 'utf8');
    writeFileSync(join(emptySessDir, 'summary.json'), JSON.stringify({
      sessionId: 'sess-empty-op',
      larkAppId: APP_ID,
      chatId: 'oc_2222222222222222',
      signal: 'TRIVIAL_CHAT',
      finding: '无需写入长期记忆。',
    }), 'utf8');
    writeFileSync(join(emptySessDir, 'events.jsonl'), `${JSON.stringify({
      type: 'turn', turnId: 'fictional-turn', at: '2026-12-19T08:01:00.000Z',
      conversationDelta: { messages: [{ role: 'user', text: '你好', turnIndex: 0 }] },
    })}\n`, 'utf8');
    const botsWithTrace = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    botsWithTrace[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(botsWithTrace, null, 2), 'utf8');
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);

    const emptyRes = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [],
            consumedInbox: [],
            consumedTraces: [],
            skippedTraces: ['sess-empty-op'],
          });
        },
      }),
    }));
    expect(emptyRes.changed).toBe(false);
    expect(emptyRes.overview.pendingProposal).toBeNull();
    expect(hookEvents).toEqual([]);

    // 3. Valid manual-mode compile produces pendingProposal without modifying wiki or inbox
    let analyzerCalls = 0;
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze() {
        analyzerCalls += 1;
        return JSON.stringify({
          operations: [
            {
              action: 'update',
              targetPath: existing.path,
              title: '工作流偏好',
              summary: '补充审批流程要求',
              body: '默认使用 Bun 1.4.4。\n\n审批后再写入正式记忆。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            },
            {
              action: 'create',
              category: 'decision',
              title: '采用提案审批流',
              summary: '所有自动整理先生成提案',
              body: '默认 approvalMode 为 manual。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            },
          ],
          consumedInbox: [note.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    const compiled = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory }));
    expect(compiled.changed).toBe(false);
    expect(compiled.overview.pendingProposal).not.toBeNull();
    const proposal = compiled.overview.pendingProposal!;
    expect(proposal.status).toBe('pending');
    expect(proposal.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(proposal.cardMessageId).toBe('om_card_123');
    expect(proposal.ownerOpenId).toBe('ou_owner_abc');
    expect(proposal.changes).toHaveLength(2);
    expect(proposal.changes[0]).toMatchObject({
      action: 'update',
      path: existing.path,
      beforeEtag: existing.etag,
    });
    expect(proposal.changes[0]!.diffPreview).toContain('+审批后再写入正式记忆。');
    expect(proposal.changes[0]!.addedLines).toBeGreaterThanOrEqual(1);
    expect(proposal.changes[1]).toMatchObject({
      action: 'create',
      beforeEtag: null,
      beforeBody: '',
    });
    expect(hookEvents).toEqual([`created:${proposal.id}`]);

    // Formal page and inbox remain untouched
    expect((await getBotMemoryPage(APP_ID, existing.path, makeOpts())).body.trim()).toBe('默认使用 Bun 1.4.4。');
    expect(existsSync(join(wikiRoot, note.path))).toBe(true);
    expect(existsSync(join(wikiRoot, proposal.changes[1]!.path))).toBe(false);

    // 4. Duplicate manual trigger is blocked with 409 proposal_pending
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({ analyzerFactory })),
      409,
      'proposal_pending',
    );
    // Scheduler also skips silently while proposal is pending
    const scheduler = startBotMemoryScheduler({
      getAppId: () => APP_ID,
      getDataDir: () => dataDir,
      getHomeDir: () => fakeHome,
      stateDir,
      analyzerFactory,
      pollIntervalMs: 60_000,
    });
    await scheduler.tick();
    await scheduler.stop();
    expect(analyzerCalls).toBe(1);

    // 5. Wrong cardNonce / cardMessageId rejected without altering proposal
    await expectMemoryError(
      approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ cardNonce: 'deadbeef' })),
      403,
      'invalid_card_nonce',
    );
    await expectMemoryError(
      approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ cardMessageId: 'om_wrong' })),
      403,
      'invalid_card_message',
    );
    expect(getBotMemoryProposal(APP_ID, proposal.id, makeOpts())?.status).toBe('pending');

    // 6. Approve applies changes, archives inbox, commits Git, clears pendingProposal, fires onResolved
    const approved = await approveBotMemoryProposal(
      APP_ID,
      proposal.id,
      makeOpts({ resolvedBy: 'lark:ou_owner_abc', cardNonce: proposal.nonce, cardMessageId: 'om_card_123' }),
    );
    expect(approved.ok).toBe(true);
    expect(approved.proposal.status).toBe('applied');
    expect(approved.proposal.resolvedBy).toBe('lark:ou_owner_abc');
    expect(approved.proposal.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(approved.overview.pendingProposal).toBeNull();
    expect(existsSync(join(wikiRoot, note.path))).toBe(false);
    expect((await getBotMemoryPage(APP_ID, existing.path, makeOpts())).body).toContain('审批后再写入正式记忆。');
    expect((await getBotMemoryPage(APP_ID, proposal.changes[1]!.path, makeOpts())).body).toContain('approvalMode');
    expect(hookEvents).toEqual([`created:${proposal.id}`, 'resolved:applied']);

    // Re-approving returns 409 proposal_not_pending
    await expectMemoryError(
      approveBotMemoryProposal(APP_ID, proposal.id, makeOpts()),
      409,
      'proposal_not_pending',
    );
  });

  it('approve detects manual edit conflicts and wiki root switch conflicts without overwriting user content', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const page = await saveBotMemoryPage(
      APP_ID,
      { title: '架构决策', category: 'decision', body: '初始正文。' },
      makeOpts(),
    );
    const note = await addBotMemoryNote(APP_ID, { title: '更新决策', body: '拟新增内容。' }, makeOpts());

    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'update',
              targetPath: page.path,
              title: '架构决策',
              summary: '拟更新摘要',
              body: '初始正文。\n\n拟新增内容。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            }],
            consumedInbox: [note.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal = compiled.overview.pendingProposal!;

    // User manually edits page before approval
    await saveBotMemoryPage(
      APP_ID,
      { path: page.path, title: '架构决策', body: '人工最新修改。', expectedEtag: page.etag },
      makeOpts(),
    );

    await expectMemoryError(
      approveBotMemoryProposal(APP_ID, proposal.id, makeOpts()),
      409,
      'proposal_conflict',
    );
    const stored = getBotMemoryProposal(APP_ID, proposal.id, makeOpts());
    expect(stored?.status).toBe('conflict');
    expect(stored?.conflictPaths).toEqual([page.path]);
    expect((await getBotMemoryPage(APP_ID, page.path, makeOpts())).body.trim()).toBe('人工最新修改。');
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).pendingProposal).toBeNull();

    // Now test wiki root switch conflict
    const note2 = await addBotMemoryNote(APP_ID, { title: '切换测试', body: '准备切换根目录。' }, makeOpts());
    const compiled2 = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'create',
              category: 'topic',
              title: 'Root Switch Topic',
              body: '内容。',
              sources: [`inbox:${note2.path.replace(/^inbox\/|\.md$/g, '')}`],
            }],
            consumedInbox: [note2.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal2 = compiled2.overview.pendingProposal!;
    const newRoot = join(sandbox, 'new-wiki-root');
    mkdirSync(newRoot, { recursive: true });
    initCompiledWiki(newRoot, { template: 'personal' });
    await updateBotMemorySettings(APP_ID, { compiledWiki: { root: newRoot } }, makeOpts());

    await expectMemoryError(
      approveBotMemoryProposal(APP_ID, proposal2.id, makeOpts()),
      409,
      'proposal_conflict',
    );
    expect(getBotMemoryProposal(APP_ID, proposal2.id, makeOpts())?.status).toBe('conflict');
  });

  it('reject leaves formal pages and inbox intact and skips rejected trace keys to prevent re-proposing', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;
    const note = await addBotMemoryNote(APP_ID, { title: '暂不写入', body: '保持在 inbox 中。' }, makeOpts());
    const traceRoot = join(fakeHome, '.botmux', 'oncall-traces');
    const sessDir = join(traceRoot, '2026-12-19', 's-reject-1');
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(join(sessDir, 'meta.json'), JSON.stringify({
      sessionId: 'sess-reject-1',
      larkAppId: APP_ID,
      chatId: 'oc_1111111111111111',
      chatType: 'group',
      status: 'open',
      turnCount: 2,
      createdAt: '2026-12-19T08:00:00.000Z',
    }), 'utf8');
    writeFileSync(join(sessDir, 'summary.json'), JSON.stringify({
      sessionId: 'sess-reject-1',
      larkAppId: APP_ID,
      chatId: 'oc_1111111111111111',
      signal: 'REJECT_TEST_SIGNAL',
      finding: '被拒绝后不应立即重提。',
    }), 'utf8');
    writeFileSync(join(sessDir, 'events.jsonl'), `${JSON.stringify({
      type: 'turn', turnId: 'fictional-turn', at: '2026-12-19T08:01:00.000Z',
      conversationDelta: { messages: [{ role: 'user', text: '测试拒绝跳过 trace', turnIndex: 0 }] },
    })}\n`, 'utf8');

    // Enable trace dir via bots.json
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots, null, 2), 'utf8');
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) {
      registerBot(bot);
    }

    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'create',
              category: 'topic',
              title: '待拒绝提案',
              body: '这条不应该写入。',
              sources: [
                `inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`,
                'trace:sess-reject-1',
              ],
            }],
            consumedInbox: [note.path],
            consumedTraces: ['sess-reject-1'],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal = compiled.overview.pendingProposal!;
    expect(proposal.processedTraceKeys).toEqual(['sess-reject-1@t2']);

    // Attach card ref and verify get/reject nonce guard
    setBotMemoryProposalCardRef(APP_ID, proposal.id, { cardMessageId: 'om_rej_card', ownerOpenId: 'ou_1' }, makeOpts());
    await expectMemoryError(
      rejectBotMemoryProposal(APP_ID, proposal.id, makeOpts({ cardNonce: 'wrong' })),
      403,
      'invalid_card_nonce',
    );

    const rejected = await rejectBotMemoryProposal(
      APP_ID,
      proposal.id,
      makeOpts({ resolvedBy: 'dashboard', cardNonce: proposal.nonce, cardMessageId: 'om_rej_card' }),
    );
    expect(rejected.proposal.status).toBe('rejected');
    expect(rejected.overview.pendingProposal).toBeNull();
    // Inbox intact, formal page not created
    expect(existsSync(join(wikiRoot, note.path))).toBe(true);
    expect(existsSync(join(wikiRoot, proposal.changes[0]!.path))).toBe(false);
    // Trace key recorded in skippedTraces so it won't re-trigger immediately
    const stateAfter = __botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID);
    expect(stateAfter.skippedTraces).toContain('sess-reject-1@t2');
    expect(rejected.overview.stats.pendingTraceCount).toBe(0);
  });

  it.each(['new turn', 'close session', 'new turn while pending', 'close session while pending'] as const)(
    'does not re-extract rejected conversation after %s',
    async (scenario) => {
      await enableBotMemory(APP_ID, {}, makeOpts());
      const sessionId = 'fictional-memory-session';
      const sessDir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', 'fictional-session');
      mkdirSync(sessDir, { recursive: true });
      const meta = {
        sessionId,
        larkAppId: APP_ID,
        chatId: 'oc_fictional',
        chatType: 'group',
        status: 'open',
        turnCount: 1,
        createdAt: '2026-12-19T08:00:00.000Z',
      };
      const turn = (turnId: string, at: string, text: string) => JSON.stringify({
        type: 'turn', turnId, at, senderOpenId: 'ou_fictional_owner',
        conversationDelta: { messages: [{ role: 'user', text }] },
      });
      const oldText = '虚构旧对话：采用琥珀方案';
      const newText = '虚构新对话：检查蓝色方案';
      writeFileSync(join(sessDir, 'meta.json'), JSON.stringify(meta));
      writeFileSync(join(sessDir, 'events.jsonl'), `${turn('turn-1', '2026-12-19T08:01:00.000Z', oldText)}\n`);
      const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
      bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
      writeFileSync(botsPath, JSON.stringify(bots));
      __testOnly_resetBotRegistry();
      for (const bot of loadBotConfigs()) registerBot(bot);

      const inputs: string[] = [];
      const analyzerFactory: BotMemoryAnalyzerFactory = () => ({
        async analyze(_system, input) {
          inputs.push(input);
          return JSON.stringify({
            operations: [{ action: 'create', category: 'topic', title: '虚构记忆', body: '采用琥珀方案。', sources: [`trace:${sessionId}`] }],
            consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [],
          });
        },
      });
      const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
      const first = await compileBotMemory(APP_ID, opts);
      expect(first.overview.pendingProposal).not.toBeNull();
      expect(inputs[0]).toContain(oldText);
      if (!scenario.endsWith('while pending')) {
        await rejectBotMemoryProposal(APP_ID, first.overview.pendingProposal!.id, opts);
        expect((await getBotMemoryOverview(APP_ID, opts)).stats.pendingTraceCount).toBe(0);
      }

      if (scenario.startsWith('new turn')) {
        meta.turnCount = 2;
        writeFileSync(join(sessDir, 'events.jsonl'), [
          turn('turn-1', '2026-12-19T08:01:00.000Z', oldText),
          turn('turn-2', '2026-12-19T08:02:00.000Z', newText),
          '',
        ].join('\n'));
      } else {
        meta.status = 'closed';
      }
      writeFileSync(join(sessDir, 'meta.json'), JSON.stringify(meta));
      if (scenario.endsWith('while pending')) {
        await rejectBotMemoryProposal(APP_ID, first.overview.pendingProposal!.id, opts);
      }
      await compileBotMemory(APP_ID, opts);

      if (scenario.startsWith('close session')) {
        expect(inputs).toHaveLength(1);
      } else {
        expect(inputs).toHaveLength(2);
        expect(inputs[1]).toContain(newText);
        // Old text may be supplied only as explicitly marked, non-extractable context.
        const payload = JSON.parse(/<untrusted_materials>\n([\s\S]*?)\n<\/untrusted_materials>/.exec(inputs[1]!)![1]!);
        expect(payload.pendingTraces[0].content.background).toBeDefined();
      }
    },
  );

  it.each([
    { name: 'normal', turns: 3, counts: [1], retained: false, metaCount: 3, expectedFirst: 2 },
    { name: 'over 200', turns: 205, counts: [203], retained: false, metaCount: 205, expectedFirst: 204 },
    { name: 'multiple legacy keys', turns: 4, counts: [1, 3, 2], retained: false, metaCount: 4, expectedFirst: 4 },
    { name: 'retention boundary', turns: 3, counts: [1], retained: true, metaCount: 3, expectedFirst: 4 },
    { name: 'mismatched count', turns: 3, counts: [1], retained: false, metaCount: 7, expectedFirst: 4 },
  ])('migrates legacy trace once: $name', async ({ turns, counts, retained, metaCount, expectedFirst }) => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'migration-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    const meta: Record<string, unknown> = { sessionId, larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group',
      status: 'open', turnCount: metaCount, retentionBoundary: retained, createdAt: '2026-12-19T00:00:00.000Z' };
    const turn = (i: number) => JSON.stringify({ type: 'turn', turnId: `fictional-${i}`,
      at: new Date(Date.parse('2026-12-19T01:00:00.000Z') + i * 1000).toISOString(),
      conversationDelta: { fromOffset: i - 1, throughOffset: i, messages: [{ role: 'user', text: `fictional-message-${i}`, turnIndex: i }] } });
    const events = Array.from({ length: turns }, (_, i) => turn(i + 1));
    const flush = () => { writeFileSync(join(dir, 'events.jsonl'), events.join('\n') + '\n'); writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta)); };
    flush();
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    await __botMemoryCompilerBridge.updateBotMemoryStateLocked(stateDir, APP_ID, undefined, (state) => {
      state.skippedTraces.push(...counts.map((count) => `${sessionId}@t${count}`));
    });
    const inputs: string[] = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(_system, input) {
      inputs.push(input);
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构升级提案', body: '虚构内容', sources: [`trace:${sessionId}`] }],
        consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    const warnings = vi.spyOn(logger, 'warn');
    const first = await compileBotMemory(APP_ID, opts);
    if (retained || metaCount !== turns) {
      const text = warnings.mock.calls.flat().map(String).join('\n');
      expect(text).toContain(`session=${sessionId}`);
      expect(text).toContain(`skippedTurns=${turns}`);
      expect(text).toContain(retained ? 'retention_boundary' : 'turn_count_mismatch');
      expect(text).not.toContain('fictional-message-');
    }
    const stored = readMemoryProgress(stateDir, APP_ID).sessions[sessionId];
    expect(stored).toBeDefined();
    if (expectedFirst > turns) {
      expect(inputs).toHaveLength(0);
      events.push(turn(turns + 1));
      meta.turnCount = metaCount + 1;
      flush();
      await compileBotMemory(APP_ID, opts);
    } else {
      expect(first.overview.pendingProposal).not.toBeNull();
    }
    const payload = JSON.parse(/<untrusted_materials>\n([\s\S]*?)\n<\/untrusted_materials>/.exec(inputs[0]!)![1]!) as { pendingTraces: Array<{ content: { added: Array<{ text: string }> } }> };
    const added = payload.pendingTraces[0]!.content.added.map(item => item.text);
    expect(added).toContain(`fictional-message-${expectedFirst}`);
    if (expectedFirst > 1) expect(added).not.toContain(`fictional-message-${expectedFirst - 1}`);
  });

  it('aborts if the resolved owner changes while dialogue is analyzed', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'owner-change-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: '2026-12-19T08:01:00.000Z',
      senderOpenId: 'ou_fictional_owner', conversationDelta: { messages: [{ role: 'user', text: '虚构的主人发言', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.allowedUsers = ['ou_fictional_owner'];
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(_system, input) {
      expect(input).toContain('"speaker":"主人","text":"虚构的主人发言"');
      getBot(APP_ID).resolvedAllowedUsers = [];
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构主人', body: '虚构内容', sources: [`trace:${sessionId}`] }],
        consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    await expectMemoryError(compileBotMemory(APP_ID, opts), 409, 'configuration_changed');
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]).toBeUndefined();
  });

  it('continues oversized dialogue across automatic skipped batches', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, approvalMode: 'auto', scheduleMode: 'interval' } }, makeOpts());
    const sessionId = 'auto-chunk-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 2, createdAt: '2026-12-19T08:00:00.000Z' }));
    const turn = (i: number, text: string) => JSON.stringify({ type: 'turn', turnId: `fictional-${i}`, senderOpenId: 'ou_fictional_owner', at: `2026-12-19T08:0${i}:00.000Z`,
      conversationDelta: { fromOffset: i - 1, throughOffset: i, messages: [{ role: 'user', text, turnIndex: i }] } });
    writeFileSync(join(dir, 'events.jsonl'), [turn(1, 'AUTO-FIRST-' + 'a'.repeat(7000)), turn(2, 'AUTO-SECOND-' + 'b'.repeat(7000)), ''].join('\n'));
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.ownerOpenId = 'ou_fictional_owner';
    bots[0]!.allowedUsers = ['ou_fictional_owner'];
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const inputs: string[] = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(_system, input) {
      inputs.push(input);
      return JSON.stringify({ operations: [], consumedInbox: [], consumedTraces: [], skippedTraces: [sessionId] });
    } });
    await compileBotMemory(APP_ID, makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') }));
    expect(inputs).toHaveLength(2);
    expect(inputs[0]).toContain('AUTO-FIRST-');
    expect(inputs[0]).not.toContain('AUTO-SECOND-');
    expect(inputs[1]).toContain('AUTO-SECOND-');
  });

  it('retains later whole turns when an oversized batch is rejected', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'chunk-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 2, createdAt: '2026-12-19T08:00:00.000Z' }));
    const turn = (i: number, text: string) => JSON.stringify({ type: 'turn', turnId: `fictional-${i}`, senderOpenId: 'ou_fictional_owner', at: `2026-12-19T08:0${i}:00.000Z`,
      conversationDelta: { fromOffset: i - 1, throughOffset: i, messages: [{ role: 'user', text, turnIndex: i }] } });
    writeFileSync(join(dir, 'events.jsonl'), [turn(1, 'FIRST-' + 'a'.repeat(7000)), turn(2, 'SECOND-' + 'b'.repeat(7000)), ''].join('\n'));
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.ownerOpenId = 'ou_fictional_owner';
    bots[0]!.allowedUsers = ['ou_fictional_owner'];
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const inputs: string[] = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(_system, input) {
      inputs.push(input);
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: `虚构分批 ${inputs.length}`, body: '虚构内容', sources: [`trace:${sessionId}`] }],
        consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    const first = await compileBotMemory(APP_ID, opts);
    expect(inputs[0]).toContain('FIRST-');
    expect(inputs[0]).not.toContain('SECOND-');
    await rejectBotMemoryProposal(APP_ID, first.overview.pendingProposal!.id, opts);
    await compileBotMemory(APP_ID, opts);
    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain('SECOND-');
  });

  it('freezes an empty legacy trace boundary so a later first event is processed', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'empty-migration-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    const meta = { sessionId, larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group',
      status: 'open', turnCount: 0, retentionBoundary: true, createdAt: '2026-12-19T08:00:00.000Z' };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    await __botMemoryCompilerBridge.updateBotMemoryStateLocked(stateDir, APP_ID, undefined, (state) => {
      state.skippedTraces.push(`${sessionId}@t1`);
    });
    let now = '2026-12-19T10:00:00.000Z';
    const inputs: string[] = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(_system, input) {
      inputs.push(input);
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构新记录', body: '虚构内容', sources: [`trace:${sessionId}`] }],
        consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date(now) });
    await compileBotMemory(APP_ID, opts);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]?.cursor).toEqual({ at: now });
    now = '2026-12-19T10:01:00.000Z';
    meta.turnCount = 1;
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: now,
      conversationDelta: { messages: [{ role: 'user', text: '新出现的第一轮', turnIndex: 0 }] } }) + '\n');
    await compileBotMemory(APP_ID, opts);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('新出现的第一轮');
  });

  it('settles unmentioned sessions as skipped with the rest of a rejected batch', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const root = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19');
    for (const sid of ['fictional-X', 'fictional-Y']) {
      const dir = join(root, sid);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId: sid, larkAppId: APP_ID, chatId: 'oc_fictional',
        chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
      writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: '2026-12-19T08:01:00.000Z',
        conversationDelta: { status: 'ok', messages: [{ role: 'user', text: `虚构内容-${sid}`, turnIndex: 0 }] } }) + '\n');
    }
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() {
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构结果', body: '虚构内容', sources: ['trace:fictional-Y'] }],
        consumedInbox: [], consumedTraces: ['fictional-Y'], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    const result = await compileBotMemory(APP_ID, opts);
    expect(result.overview.pendingProposal?.skippedTraceSessionIds).toContain('fictional-X');
    await rejectBotMemoryProposal(APP_ID, result.overview.pendingProposal!.id, opts);
    expect((await getBotMemoryOverview(APP_ID, opts)).stats.pendingTraceCount).toBe(0);
    const progress = readMemoryProgress(stateDir, APP_ID);
    expect(progress.sessions['fictional-X']).toBeDefined();
    expect(progress.sessions['fictional-Y']).toBeDefined();
  });

  it.skipIf(process.env.BOT_MEMORY_SCAN_BENCH !== '1')('measures completed-session dashboard scans using fictional files', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const root = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const sessions: Record<string, { cursor: { at: string; endOffset: number; recordHash: string } }> = {};
    const at = '2026-12-19T08:01:00.000Z';
    const prefixLine = JSON.stringify({ type: 'fictional_event', padding: 'x'.repeat(900) }) + '\n';
    const smallPrefix = prefixLine.repeat(32);
    const create = (sessionId: string, big: boolean) => {
      const dir = join(root, sessionId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
        chatType: 'group', status: 'closed', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
      const line = JSON.stringify({ type: 'turn', turnId: 'fictional', at, conversationDelta: { status: 'ok',
        messages: [{ role: 'user', text: 'fictional', turnIndex: 0 }] } });
      const path = join(dir, 'events.jsonl');
      const fd = openSync(path, 'w');
      try {
        const block = Buffer.from(smallPrefix);
        const blocks = big ? Math.ceil(100 * 1024 * 1024 / block.length) : 1;
        for (let i = 0; i < blocks; i += 1) writeSync(fd, block);
        writeSync(fd, line + '\n');
      } finally { closeSync(fd); }
      sessions[sessionId] = { cursor: { at, endOffset: statSync(path).size, recordHash: sha256(line) } };
    };
    for (let i = 0; i < 1000; i += 1) create(`fictional-${String(i).padStart(4, '0')}`, false);
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions });
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00.000Z') });
    await getBotMemoryOverview(APP_ID, opts);
    let fullReads = 0;
    __testOnly_setMemoryTraceFullReadObserver(() => { fullReads += 1; });
    let start = performance.now();
    const second = await getBotMemoryOverview(APP_ID, opts);
    const thousandMs = performance.now() - start;
    expect(second.stats.pendingTraceCount).toBe(0);
    expect(fullReads).toBe(0);
    create('fictional-large', true);
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions });
    start = performance.now();
    const withLarge = await getBotMemoryOverview(APP_ID, opts);
    const largeAndThousandMs = performance.now() - start;
    expect(withLarge.stats.pendingTraceCount).toBe(0);
    expect(fullReads).toBe(0);
    for (let i = 0; i < 1000; i += 1) rmSync(join(root, `fictional-${String(i).padStart(4, '0')}`), { recursive: true });
    const largeSession = sessions['fictional-large']!;
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions: { 'fictional-large': largeSession } });
    start = performance.now();
    const largeOnly = await getBotMemoryOverview(APP_ID, opts);
    const largeOnlyMs = performance.now() - start;
    expect(largeOnly.stats.pendingTraceCount).toBe(0);
    expect(fullReads).toBe(0);
    const result = JSON.stringify({ fictionalSessions: 1000, perSmallFileBytes: Buffer.byteLength(smallPrefix),
      secondDashboardScanMs: thousandMs, largeFileBytes: largeSession.cursor.endOffset,
      scanWithLargeAnd1000Ms: largeAndThousandMs, singleLargeDashboardScanMs: largeOnlyMs, fullEventReads: fullReads,
      processMaxRssKiB: process.resourceUsage().maxRSS, platform: process.platform }, null, 2);
    if (process.env.BOT_MEMORY_SCAN_REPORT) writeFileSync(process.env.BOT_MEMORY_SCAN_REPORT, result + '\n');
  }, 90_000);

  it('advances sanitized-empty dialogue without sending its background to the analyzer', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'sanitized-empty-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 2, createdAt: '2026-12-19T08:00:00.000Z' }));
    const event = (turnId: string, text: string) => JSON.stringify({ type: 'turn', turnId,
      at: `2026-12-19T08:0${turnId === 'old' ? 1 : 2}:00.000Z`,
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text, turnIndex: 0 }] } }) + '\n';
    const old = event('old', '虚构背景');
    writeFileSync(join(dir, 'events.jsonl'), old + event('new', '\u0001'));
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions: { [sessionId]: { cursor: parseMemoryTraceTurns(old).turns[0]!.cursor } } });
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const analyze = vi.fn(async () => { throw new Error('must not invoke analyzer'); });
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00.000Z'), analyzerFactory: () => ({ analyze }) });
    await compileBotMemory(APP_ID, opts);
    expect(analyze).not.toHaveBeenCalled();
    expect((await getBotMemoryOverview(APP_ID, opts)).stats.pendingTraceCount).toBe(0);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]!.cursor)
      .toEqual(parseMemoryTraceTurns(old + event('new', '\u0001')).turns[1]!.cursor);
  });

  it('does not advance dialogue progress after analyzer failure', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', 'failure-fictional');
    mkdirSync(dir, { recursive: true });
    const sessionId = 'failure-fictional';
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1',
      at: '2026-12-19T08:01:00.000Z', conversationDelta: { messages: [{ role: 'user', text: '失败后仍需提取', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const now = () => new Date('2026-12-19T10:00:00.000Z');
    await expect(compileBotMemory(APP_ID, makeOpts({ now, analyzerFactory: () => ({ analyze: async () => { throw new Error('fictional failure'); } }) }))).rejects.toBeDefined();
    const inputs: string[] = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(_system, input) {
      inputs.push(input);
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构失败恢复', body: '虚构内容', sources: [`trace:${sessionId}`] }],
        consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } });
    const retried = await compileBotMemory(APP_ID, makeOpts({ now, analyzerFactory }));
    expect(retried.overview.pendingProposal).not.toBeNull();
    expect(inputs[0]).toContain('失败后仍需提取');
  });

  it('leaves dialogue progress unchanged when a proposal conflicts', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'conflict-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: '2026-12-19T08:01:00.000Z',
      conversationDelta: { messages: [{ role: 'user', text: '冲突后仍需处理', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const inputs: string[] = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(_system, input) {
      inputs.push(input);
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构冲突', body: '虚构内容', sources: [`trace:${sessionId}`] }],
        consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    const first = await compileBotMemory(APP_ID, opts);
    const proposal = first.overview.pendingProposal!;
    const target = join(enabled.root!, proposal.changes[0]!.path);
    writeFileSync(target, 'fictional external edit');
    await expectMemoryError(approveBotMemoryProposal(APP_ID, proposal.id, opts), 409, 'proposal_conflict');
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]).toBeUndefined();
    rmSync(target);
    const retried = await compileBotMemory(APP_ID, opts);
    expect(retried.overview.pendingProposal).not.toBeNull();
    expect(inputs[1]).toContain('冲突后仍需处理');
  });

  it('does not advance progress when the final legacy state write fails', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, approvalMode: 'auto', scheduleMode: 'interval' } }, makeOpts());
    const sessionId = 'state-failure-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: '2026-12-19T08:01:00.000Z',
      conversationDelta: { messages: [{ role: 'user', text: '状态保存失败后仍需处理', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00.000Z'), analyzerFactory: () => ({ async analyze() {
      __testOnly_setBotMemoryStateWriter(() => { throw new Error('fictional state failure'); });
      return JSON.stringify({ operations: [], consumedInbox: [], consumedTraces: [], skippedTraces: [sessionId] });
    } }) });
    try { await expect(compileBotMemory(APP_ID, opts)).rejects.toBeDefined(); }
    finally { __testOnly_setBotMemoryStateWriter(); }
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]).toBeUndefined();
    expect((await getBotMemoryOverview(APP_ID, opts)).stats.pendingTraceCount).toBe(1);
  });

  it('replays rolled-back written dialogue without re-extracting a later rejected turn', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const baseSha = execFileSync('git', ['-C', enabled.root!, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', 'rollback-fictional');
    mkdirSync(dir, { recursive: true });
    const meta = { sessionId: 'rollback-fictional', larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group',
      status: 'open', turnCount: 2, createdAt: '2026-12-19T08:00:00.000Z' };
    const turn = (i: number, text: string) => JSON.stringify({
      type: 'turn', turnId: `fictional-${i}`, at: `2026-12-19T08:0${i}:00.000Z`, senderOpenId: 'ou_fictional',
      conversationDelta: { fromOffset: i - 1, throughOffset: i, messages: [{ role: 'user', text, turnIndex: i }] },
    });
    const events = [turn(1, '先前写入甲'), turn(2, '先前写入乙')];
    writeFileSync(join(dir, 'events.jsonl'), events.join('\n') + '\n');
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const inputs: string[] = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        inputs.push(input);
        return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: `虚构回滚 ${inputs.length}`,
          body: '虚构的内容。', sources: ['trace:rollback-fictional'] }],
        consumedInbox: [], consumedTraces: ['rollback-fictional'], skippedTraces: [] });
      },
    });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    const first = await compileBotMemory(APP_ID, opts);
    await approveBotMemoryProposal(APP_ID, first.overview.pendingProposal!.id, opts);
    events.push(turn(3, '后来忽略丙'));
    meta.turnCount = 3;
    writeFileSync(join(dir, 'events.jsonl'), events.join('\n') + '\n');
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    const second = await compileBotMemory(APP_ID, opts);
    await rejectBotMemoryProposal(APP_ID, second.overview.pendingProposal!.id, opts);
    await rollbackBotMemory(APP_ID, { sha: baseSha }, opts);
    await compileBotMemory(APP_ID, opts);
    expect(inputs).toHaveLength(3);
    expect(inputs[2]).toContain('先前写入甲');
    expect(inputs[2]).toContain('先前写入乙');
    expect(inputs[2]).not.toContain('后来忽略丙');
  });

  it('round9-4 migrates mixed legacy outcomes and only replays written turns after rollback', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const baseSha = execFileSync('git', ['-C', enabled.root!, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await saveBotMemoryPage(APP_ID, { title: '虚构临时页面', category: 'topic', body: '虚构正文。' }, makeOpts());
    const sessionId = 'legacy-mixed-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'active', turnCount: 2, createdAt: '2026-12-19T08:00:00Z' }));
    const events = ['虚构曾写入', '虚构曾忽略'].map((text, i) => JSON.stringify({ type: 'turn', turnId: `t${i + 1}`,
      at: `2026-12-19T08:0${i + 1}:00Z`, conversationDelta: { status: 'ok', fromOffset: i, throughOffset: i + 1,
        messages: [{ role: 'user', text, turnIndex: i }] } }));
    writeFileSync(join(dir, 'events.jsonl'), events.join('\n') + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    await __botMemoryCompilerBridge.updateBotMemoryStateLocked(stateDir, APP_ID, undefined, (state) => {
      state.processedTraces = [`${sessionId}@t1`]; state.skippedTraces = [`${sessionId}@t2`];
    });
    let prompt = '';
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze(_system, input) {
      prompt = input; return JSON.stringify({ operations: [], consumedInbox: [], consumedTraces: [], skippedTraces: [sessionId] });
    } }) });
    await getBotMemoryOverview(APP_ID, opts, true);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]!.history?.map(item => item.kind)).toEqual(['written', 'ignored']);
    await rollbackBotMemory(APP_ID, { sha: baseSha }, opts);
    await compileBotMemory(APP_ID, opts);
    expect(prompt).toContain('虚构曾写入');
    expect(prompt).not.toContain('虚构曾忽略');
  });

  it('round7 rollback replays written ranges and preserves alternating ignored ranges', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const baseSha = execFileSync('git', ['-C', enabled.root!, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const sessionId = 'rollback-round7-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId); mkdirSync(dir, { recursive: true });
    const meta = { sessionId, larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group', status: 'active',
      turnCount: 0, createdAt: '2026-12-19T08:00:00Z' };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta)); writeFileSync(join(dir, 'events.jsonl'), '');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const inputs: string[] = [];
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze(_system, input) {
      inputs.push(input);
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: `虚构回滚${inputs.length}`,
        body: `虚构正文${inputs.length}`, sources: [`trace:${sessionId}`] }],
      consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } }) });
    const kinds = ['write', 'write', 'skip', 'skip', 'write', 'skip'];
    for (const [index, kind] of kinds.entries()) {
      const i = index + 1;
      appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: `turn-${i}`,
        at: `2026-12-19T08:0${i}:00Z`, conversationDelta: { status: 'ok', fromOffset: index, throughOffset: i,
          messages: [{ role: 'user', text: `虚构独立内容${i}`, turnIndex: i }] } }) + '\n');
      meta.turnCount = i; writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
      const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
      if (kind === 'write') await approveBotMemoryProposal(APP_ID, proposal.id, opts);
      else await rejectBotMemoryProposal(APP_ID, proposal.id, opts);
    }
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]!.history).toHaveLength(4);
    await rollbackBotMemory(APP_ID, { sha: baseSha }, opts);
    await compileBotMemory(APP_ID, opts);
    const replay = inputs.at(-1)!;
    for (const i of [1, 2, 5]) expect(replay).toContain(`虚构独立内容${i}`);
    for (const i of [3, 4, 6]) expect(replay).not.toContain(`虚构独立内容${i}`);
  });

  it('round7 prunes genuinely expired progress and extracts only post-retention dialogue after resume', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'expired-round7-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    const oldLine = JSON.stringify({ type: 'turn', turnId: 'old', at: '2026-12-19T08:00:00Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构已忽略旧内容', turnIndex: 0 }] } });
    const old = parseMemoryTraceTurns(oldLine + '\n').turns[0]!.cursor;
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions: { [sessionId]: { cursor: old,
      history: [{ from: null, to: old, kind: 'ignored' }] } } });
    const meta = { sessionId, larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group', status: 'closed',
      expired: true, retentionBoundary: true, turnCount: 0, createdAt: '2026-12-19T08:00:00Z' };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z') });
    await getBotMemoryOverview(APP_ID, opts);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]).toBeUndefined();
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ...meta, expired: undefined, status: 'active', turnCount: 1 }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'new', at: '2026-12-19T09:00:00Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构恢复后新内容', turnIndex: 0 }] } }) + '\n');
    let input = '';
    await compileBotMemory(APP_ID, { ...opts, analyzerFactory: () => ({ async analyze(_system, prompt) {
      input = prompt;
      return JSON.stringify({ operations: [], consumedInbox: [], consumedTraces: [], skippedTraces: [sessionId] });
    } }) });
    expect(input).toContain('虚构恢复后新内容');
    expect(input).not.toContain('虚构已忽略旧内容');
  });

  it.each(['events-retained', 'duplicate-session'] as const)('round7 retains progress when expired trace is ambiguous: %s', async (scenario) => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'ambiguous-round7-fictional';
    const root = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19');
    const dir = join(root, 'expired'); mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ type: 'turn', turnId: 'old', at: '2026-12-19T08:00:00Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构已忽略', turnIndex: 0 }] } }) + '\n';
    const cursor = parseMemoryTraceTurns(line).turns[0]!.cursor;
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions: { [sessionId]: { cursor,
      history: [{ from: null, to: cursor, kind: 'ignored' }] } } });
    const meta = { sessionId, larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group', status: 'closed',
      expired: true, retentionBoundary: true, turnCount: 0, createdAt: '2026-12-19T08:00:00Z' };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    if (scenario === 'events-retained') writeFileSync(join(dir, 'events.jsonl'), line);
    else {
      const duplicate = join(root, 'other'); mkdirSync(duplicate, { recursive: true });
      writeFileSync(join(duplicate, 'meta.json'), JSON.stringify({ ...meta, expired: undefined, status: 'active', turnCount: 1 }));
      writeFileSync(join(duplicate, 'events.jsonl'), line);
    }
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    await getBotMemoryOverview(APP_ID, makeOpts({ now: () => new Date('2026-12-19T10:00:00Z') }));
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]?.cursor).toEqual(cursor);
  });

  it('round7 checks later expired entries even when earlier entries cannot be safely pruned', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const root = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19');
    const line = JSON.stringify({ type: 'turn', turnId: 'old', at: '2026-12-19T08:00:00Z' }) + '\n';
    const cursor = parseMemoryTraceTurns(line).turns[0]!.cursor;
    const sessions: Record<string, { cursor: typeof cursor }> = {};
    for (let i = 0; i < 36; i++) {
      const sessionId = `expired-fairness-fictional-${String(i).padStart(2, '0')}`;
      const dir = join(root, sessionId); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
        chatType: 'group', status: 'closed', expired: true, retentionBoundary: true, turnCount: 0,
        createdAt: '2026-12-19T08:00:00Z' }));
      if (i < 35) writeFileSync(join(dir, 'events.jsonl'), line);
      sessions[sessionId] = { cursor };
    }
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions });
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z') });
    for (let i = 0; i < 3; i++) await getBotMemoryOverview(APP_ID, opts);
    const remaining = readMemoryProgress(stateDir, APP_ID).sessions;
    expect(remaining['expired-fairness-fictional-35']).toBeUndefined();
    expect(Object.keys(remaining)).toHaveLength(35);
  });

  it('round7 keeps expired progress while another trace directory has unreadable metadata', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'uncertain-round7-fictional';
    const root = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19');
    const dir = join(root, 'expired'); const unknown = join(root, 'unknown');
    mkdirSync(dir, { recursive: true }); mkdirSync(unknown, { recursive: true });
    const cursor = parseMemoryTraceTurns(JSON.stringify({ type: 'turn', turnId: 'old', at: '2026-12-19T08:00:00Z' }) + '\n').turns[0]!.cursor;
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions: { [sessionId]: { cursor } } });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'closed', expired: true, retentionBoundary: true, turnCount: 0,
      createdAt: '2026-12-19T08:00:00Z' }));
    writeFileSync(join(unknown, 'meta.json'), '{invalid');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z') });
    await getBotMemoryOverview(APP_ID, opts);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]?.cursor).toEqual(cursor);
    writeFileSync(join(unknown, 'meta.json'), JSON.stringify({ sessionId: 'other-fictional', larkAppId: APP_ID,
      chatType: 'group', status: 'active', turnCount: 0, createdAt: '2026-12-19T08:00:00Z' }));
    await getBotMemoryOverview(APP_ID, opts);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]).toBeUndefined();
  });

  it('round7 keeps progress if an expired trace resumes while cleanup waits for its writer lock', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'race-round7-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId); mkdirSync(dir, { recursive: true });
    const cursor = parseMemoryTraceTurns(JSON.stringify({ type: 'turn', turnId: 'old', at: '2026-12-19T08:00:00Z' }) + '\n').turns[0]!.cursor;
    writeMemoryProgress(stateDir, APP_ID, { version: 1, sessions: { [sessionId]: { cursor,
      history: [{ from: null, to: cursor, kind: 'ignored' }] } } });
    const meta = { sessionId, larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group', status: 'closed',
      expired: true, retentionBoundary: true, turnCount: 0, createdAt: '2026-12-19T08:00:00Z' };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    let release!: () => void; let locked!: () => void;
    const acquired = new Promise<void>(resolve => { locked = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const holder = withOncallTraceLocks([resolveOncallTraceLockTarget(APP_ID, sessionId, dataDir)], async () => {
      locked(); await gate;
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ ...meta, expired: undefined, status: 'active', turnCount: 1 }));
    });
    await acquired;
    const overview = getBotMemoryOverview(APP_ID, makeOpts({ now: () => new Date('2026-12-19T10:00:00Z') }));
    await new Promise(resolve => setTimeout(resolve, 100));
    release(); await holder; await overview;
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]?.cursor).toEqual(cursor);
  });

  it('round4-3 retains progress when rollback keeps a page citing the session with a turn suffix', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'retained-fictional-t5';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'one', at: '2026-12-19T08:01:00Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构保留内容', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze() {
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: 'Retained Fictional',
        body: '虚构内容。', sources: [`trace:${sessionId}`] }], consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    await approveBotMemoryProposal(APP_ID, proposal.id, opts);
    const before = readMemoryProgress(stateDir, APP_ID).sessions[sessionId]!.cursor;
    const retainedSha = execFileSync('git', ['-C', enabled.root!, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    await saveBotMemoryPage(APP_ID, { title: 'Unrelated Fictional', category: 'topic', body: '虚构无关内容。' }, opts);
    await rollbackBotMemory(APP_ID, { sha: retainedSha }, opts);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]!.cursor).toEqual(before);
    expect((await getBotMemoryOverview(APP_ID, opts)).stats.pendingTraceCount).toBe(0);
  });

  it('round4-4 preserves never choices if memory is disabled before submission', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional disabled', body: '虚构便签。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({ operations: [
      { action: 'create', category: 'topic', title: 'Fictional Never Disabled', body: '虚构拒绝。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] },
    ], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    await disableBotMemory(APP_ID, opts);
    await expect(approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['never'] })).rejects.toMatchObject({ code: 'proposal_conflict' });
    expect(readMemoryRejections(stateDir, APP_ID)).toMatchObject([{ title: 'Fictional Never Disabled' }]);
  });

  it.each(['resume', 'mismatch'] as const)('round4-6 handles saved choices after interruption: %s', async (scenario) => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, scheduleMode: 'interval', intervalMinutes: 30 } }, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional interrupted', body: '虚构便签。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({ operations: [
      { action: 'create', category: 'topic', title: 'Fictional Saved Choice', body: '虚构写入。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] },
    ], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    const file = join(stateDir, `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    const store = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(store.pending, { submittedChoices: ['write'], submittedAt: '2026-12-19T10:00:00Z', submittedBy: 'dashboard', rejectionsRecorded: true });
    writeFileSync(file, JSON.stringify(store));
    if (scenario === 'mismatch') {
      await expect(approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['skip'] }))
        .rejects.toMatchObject({ code: 'proposal_choices_conflict' });
      return;
    }
    const scheduler = startBotMemoryScheduler({ getAppId: () => APP_ID, getDataDir: () => dataDir, getHomeDir: () => fakeHome,
      stateDir, analyzerFactory: opts.analyzerFactory });
    try { await scheduler.tick(); } finally { await scheduler.stop(); }
    expect(getBotMemoryProposal(APP_ID, proposal.id, opts)?.status).toBe('applied');
  });

  it('round4-7 accepts a processed inbox note when the model omits all trace ids', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'note-trace-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'one', at: '2026-12-19T08:01:00Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构对话', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional inbox only', body: '虚构便签。' }, makeOpts());
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze() { return JSON.stringify({
      operations: [{ action: 'create', category: 'topic', title: 'Fictional note', body: '虚构内容。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    expect(proposal.skippedTraceSessionIds).toContain(sessionId);
  });

  it('adversarial P-3A: rejecting an inbox-only proposal suppresses next-window re-proposals until the note is edited', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;
    let fakeNow = Date.parse('2026-12-19T10:00:00.000Z');
    const nowFn = () => new Date(fakeNow);
    await updateBotMemorySettings(
      APP_ID,
      { autoCompile: { enabled: true, scheduleMode: 'interval', intervalMinutes: 30, approvalMode: 'manual' } },
      makeOpts({ now: nowFn }),
    );
    const note = await addBotMemoryNote(APP_ID, { title: '拒绝后不重提', body: '原始内容。' }, makeOpts({ now: nowFn }));

    let analyzerCalls = 0;
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze() {
        analyzerCalls += 1;
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: 'Rejected Inbox Topic',
            body: '来自 inbox 的提案。',
            sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
          }],
          consumedInbox: [note.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    const scheduler = startBotMemoryScheduler({
      getAppId: () => APP_ID,
      getDataDir: () => dataDir,
      getHomeDir: () => fakeHome,
      stateDir,
      analyzerFactory,
      now: nowFn,
      pollIntervalMs: 60_000,
    });
    try {
      await scheduler.tick();
      expect(analyzerCalls).toBe(1);
      const p1 = (await getBotMemoryOverview(APP_ID, makeOpts({ now: nowFn }))).pendingProposal!;
      expect(p1.processedInboxKeys).toHaveLength(1);

      const rejected = await rejectBotMemoryProposal(APP_ID, p1.id, makeOpts({ now: nowFn, resolvedBy: 'dashboard' }));
      expect(rejected.overview.stats.inboxCount).toBe(0);
      expect(existsSync(join(wikiRoot, note.path))).toBe(true);

      // Advance past the next interval window: MUST NOT re-propose the unchanged note.
      fakeNow += 60 * 60_000;
      await scheduler.tick();
      expect(analyzerCalls).toBe(1);
      expect((await getBotMemoryOverview(APP_ID, makeOpts({ now: nowFn }))).pendingProposal).toBeNull();

      // Editing the inbox note changes its content-hash key -> re-enters pending and triggers again.
      const noteAbs = join(wikiRoot, note.path);
      writeFileSync(noteAbs, readFileSync(noteAbs, 'utf8') + '\n用户补充的新内容。\n', 'utf8');
      expect((await getBotMemoryOverview(APP_ID, makeOpts({ now: nowFn }))).stats.inboxCount).toBe(1);
      fakeNow += 60 * 60_000;
      await scheduler.tick();
      expect(analyzerCalls).toBe(2);
      expect((await getBotMemoryOverview(APP_ID, makeOpts({ now: nowFn }))).pendingProposal?.status).toBe('pending');
    } finally {
      await scheduler.stop();
    }
  });

  it('adversarial P-1D: concurrent approve and reject on a disabled bot never emit a bogus conflict callback', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '并发禁用冲突', body: '测试禁用态竞态。' }, makeOpts());
    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'create',
              category: 'topic',
              title: 'Disabled Race Topic',
              body: '正文。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            }],
            consumedInbox: [note.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal = compiled.overview.pendingProposal!;
    await disableBotMemory(APP_ID, makeOpts());

    const resolvedStatuses: string[] = [];
    registerBotMemoryProposalHooks({
      onResolved: async (_appId, prop) => {
        resolvedStatuses.push(prop.status);
      },
    });

    const [rejectRes, approveRes] = await Promise.allSettled([
      rejectBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'dashboard' })),
      approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'lark:ou_owner' })),
    ]);

    const finalProp = getBotMemoryProposal(APP_ID, proposal.id, makeOpts());
    expect(finalProp).not.toBeNull();
    // Exactly ONE status transition event matching disk truth (never ["rejected", "conflict"]).
    expect(resolvedStatuses).toEqual([finalProp!.status]);
    if (finalProp!.status === 'rejected') {
      expect(rejectRes.status).toBe('fulfilled');
      expect(approveRes.status).toBe('rejected');
      expect((approveRes as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: 'proposal_not_pending',
      });
    } else {
      expect(finalProp!.status).toBe('conflict');
      expect(approveRes.status).toBe('rejected');
      expect(rejectRes.status).toBe('rejected');
    }
  });

  it('adversarial P-1D enabled: reject serializes with approve before disk, store, ledger, and card settlement', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;
    const note = await addBotMemoryNote(APP_ID, { title: '启用态并发审批', body: '只允许一个终态生效。' }, makeOpts());
    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'create',
              category: 'decision',
              title: 'Enabled Approval Race',
              body: '磁盘与审批终态必须一致。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            }],
            consumedInbox: [note.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal = compiled.overview.pendingProposal!;
    const resolvedStatuses: string[] = [];
    registerBotMemoryProposalHooks({
      onResolved: async (_appId, prop) => {
        resolvedStatuses.push(prop.status);
      },
    });

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-enabled-approval-race');
    mkdirSync(fakeBin, { recursive: true });
    const startedFlag = join(sandbox, 'enabled-approve-commit-started');
    const releaseFlag = join(sandbox, 'enabled-approve-commit-release');
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(fakeGitScript, [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  if [ "$arg" = "commit" ]; then',
      `    touch "${startedFlag}"`,
      `    while [ ! -f "${releaseFlag}" ]; do sleep 0.02; done`,
      '    break',
      '  fi',
      'done',
      `exec "${realGit}" "$@"`,
      '',
    ].join('\n'));
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    let approvePromise!: Promise<unknown>;
    let rejectPromise!: Promise<unknown>;
    try {
      approvePromise = approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'lark:ou_owner' }));
      const deadline = Date.now() + 8_000;
      while (!existsSync(startedFlag) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(existsSync(startedFlag)).toBe(true);

      rejectPromise = rejectBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'dashboard' }));
      const bothSettled = Promise.allSettled([approvePromise, rejectPromise]);
      // In the unfixed interleaving reject only needs the state lock, so this barrier
      // proves its CAS has run while approve is still blocked inside the Git commit.
      await __botMemoryCompilerBridge.updateBotMemoryStateLocked(stateDir, APP_ID, 1_000, () => undefined);
      writeFileSync(releaseFlag, 'go');
      const [approveResult, rejectResult] = await bothSettled;

      expect(approveResult.status).toBe('fulfilled');
      expect(rejectResult.status).toBe('rejected');
      expect((rejectResult as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        code: 'proposal_not_pending',
      });
      expect(getBotMemoryProposal(APP_ID, proposal.id, makeOpts())?.status).toBe('applied');
      expect(resolvedStatuses).toEqual(['applied']);
      expect(existsSync(join(wikiRoot, proposal.changes[0]!.path))).toBe(true);
      expect(existsSync(join(wikiRoot, note.path))).toBe(false);
      expect(readdirSync(join(wikiRoot, 'inbox', 'archive')).some((name) => name.endsWith('.md'))).toBe(true);
      expect(execFileSync(realGit, ['-C', wikiRoot, 'log', '--format=%s'], { encoding: 'utf8' }))
        .toContain(`memory proposal ${proposal.id}`);

      const state = __botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID);
      const inboxKey = proposal.processedInboxKeys![0]!;
      expect(state.processedInbox).toContain(inboxKey);
      expect(state.skippedInbox).not.toContain(inboxKey);
    } finally {
      if (!existsSync(releaseFlag)) writeFileSync(releaseFlag, 'go');
      vi.stubEnv('PATH', prevPath);
      await Promise.allSettled([approvePromise, rejectPromise].filter(Boolean));
    }
  });

  it('adversarial P-1E: approving skips archiving an inbox note edited while the proposal was pending', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;
    const note = await addBotMemoryNote(APP_ID, { title: '待编辑便签', body: '初版内容。' }, makeOpts());
    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'create',
              category: 'topic',
              title: 'Edited Inbox Guard',
              body: '基于初版提炼。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            }],
            consumedInbox: [note.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal = compiled.overview.pendingProposal!;

    // User appends new content to the inbox note BEFORE approving the proposal.
    const noteAbs = join(wikiRoot, note.path);
    writeFileSync(noteAbs, readFileSync(noteAbs, 'utf8') + '\n审批前人工新增的重要内容。\n', 'utf8');

    const approved = await approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'dashboard' }));
    expect(approved.proposal.status).toBe('applied');
    // Formal page was created, AND the edited inbox note stays on disk untouched for the next compile.
    expect(existsSync(join(wikiRoot, proposal.changes[0]!.path))).toBe(true);
    expect(existsSync(noteAbs)).toBe(true);
    expect(readFileSync(noteAbs, 'utf8')).toContain('审批前人工新增的重要内容。');
    expect(approved.overview.stats.inboxCount).toBe(1);
  });

  it('adversarial P-2F: corrupted proposal store surfaces issueCode proposal_store_corrupted in overview', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const proposalFile = join(
      stateDir,
      `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`,
    );
    writeFileSync(proposalFile, '{not-valid-json', 'utf8');

    const ov = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(ov.pendingProposal).toBeNull();
    expect(ov.issueCode).toBe('proposal_store_corrupted');
  });

  it('allows disabling automatic compilation while preserving a corrupted proposal store', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const proposalFile = join(stateDir, `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    const corrupted = '{not-valid-json';
    writeFileSync(proposalFile, corrupted, 'utf8');
    const before = readMemoryProgress(stateDir, APP_ID);
    const settings = await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: false } }, makeOpts());
    expect(settings.autoCompile.enabled).toBe(false);
    await expect(compileBotMemory(APP_ID, makeOpts({ analyzerFactory: () => ({ analyze: async () => '{}' }) })))
      .rejects.toMatchObject({ code: 'state_file_unreadable' });
    expect(readFileSync(proposalFile, 'utf8')).toBe(corrupted);
    expect(readMemoryProgress(stateDir, APP_ID)).toEqual(before);
    // State updates also remain usable and do not finalize progress when the
    // proposal store cannot be read.
    await __botMemoryCompilerBridge.updateBotMemoryStateLocked(stateDir, APP_ID, undefined, (state) => {
      state.runSeq += 1;
    });
    expect(readFileSync(proposalFile, 'utf8')).toBe(corrupted);
    expect(readMemoryProgress(stateDir, APP_ID)).toEqual(before);
  });

  it('allows settings with a corrupted proposal store and an unfinished committed settlement', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional recovery', body: '虚构内容。' }, makeOpts());
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() { return JSON.stringify({
      operations: [{ action: 'create', category: 'topic', title: 'Fictional recovery', body: '虚构内容',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }],
      consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } });
    const opts = makeOpts({ analyzerFactory });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    __testOnly_setProposalAfterCommitHook(() => { throw new Error('fictional interruption'); });
    await expect(approveBotMemoryProposal(APP_ID, proposal.id, opts)).rejects.toThrow('fictional interruption');
    __testOnly_setProposalAfterCommitHook();
    expect(__botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID).pendingSettlement).toBeTruthy();
    const proposalFile = join(stateDir, `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    writeFileSync(proposalFile, '{fictional-corruption');
    const result = await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: false } }, opts);
    expect(result.autoCompile.enabled).toBe(false);
    expect(__botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID).pendingSettlement).toBeTruthy();
    expect(readFileSync(proposalFile, 'utf8')).toBe('{fictional-corruption');
  });

  it.each(['manual', 'auto'] as const)('round9-6 aborts %s compilation if extraction rules change during analysis', async (mode) => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, intervalMinutes: 30, approvalMode: mode } }, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '虚构规则变更', body: '虚构内容。' }, makeOpts());
    let unblock!: () => void; let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const resume = new Promise<void>(resolve => { unblock = resolve; });
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() {
      started(); await resume;
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构旧规则结果', body: '虚构正文',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] });
    } }) });
    const compile = compileBotMemory(APP_ID, opts);
    await running;
    try { await updateBotMemorySettings(APP_ID, { extractionRules: '虚构新的提取规则' }, opts); } finally { unblock(); }
    await expect(compile).rejects.toMatchObject({ code: 'configuration_changed' });
    expect((await getBotMemoryOverview(APP_ID, opts)).pendingProposal).toBeNull();
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);
  });

  it('round9-7 continues the same compile after the first 12 inbox notes are all blocked', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    for (let i = 0; i < 13; i++) writeWikiInboxNote(enabled.root!, { source: 'assistant', entity: `fictional-${i}`,
      kind: 'topic', title: `虚构便签 ${i}`, body: `虚构内容 ${i}`, createdAt: '2026-12-19T08:00:00.000Z' });
    writeMemoryRejections(stateDir, APP_ID, [{ id: 'fictional-denied', category: 'topic', title: '虚构拒绝',
      summary: '', body: '虚构拒绝内容', createdAt: '2026-12-19T08:00:00.000Z', sourceSessions: [] }]);
    let extracts = 0;
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze(system, input) {
      if (system.includes('比较候选记忆')) {
        const data = JSON.parse(input);
        return JSON.stringify({ matches: extracts === 1 ? data.candidates.map((c: { index: number }) =>
          ({ candidateIndex: c.index, rejectionId: 'fictional-denied' })) : [] });
      }
      extracts++;
      const payload = JSON.parse(/<untrusted_materials>\n([\s\S]*?)\n<\/untrusted_materials>/.exec(input)![1]!);
      return JSON.stringify({ operations: payload.pendingInboxNotes.map((n: { path: string; sourceId: string }, i: number) =>
        ({ action: 'create', category: 'topic', title: `虚构提案 ${extracts}-${i}`, body: '虚构正文', sources: [n.sourceId] })),
      consumedInbox: payload.pendingInboxNotes.map((n: { path: string }) => n.path), consumedTraces: [], skippedTraces: [] });
    } }) });
    await compileBotMemory(APP_ID, opts);
    expect(extracts).toBe(2);
  });

  it('round9-review advances at most 32 empty sessions per scan and eventually reaches all', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    for (let i = 0; i < 70; i++) {
      const sessionId = `empty-fictional-${String(i).padStart(3, '0')}`;
      const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
        chatType: 'group', status: 'active', turnCount: 1, createdAt: '2026-12-19T08:00:00Z' }));
      writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn_redacted', turnId: '1', at: '2026-12-19T08:01:00Z' }) + '\n');
    }
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z') });
    for (const expected of [32, 64, 70]) {
      await getBotMemoryOverview(APP_ID, opts);
      expect(Object.keys(readMemoryProgress(stateDir, APP_ID).sessions)).toHaveLength(expected);
    }
  });

  it('round9-review rotates past repeatedly stale empty sessions and retries them later', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const directories: string[] = [];
    for (let i = 0; i < 64; i++) {
      const sessionId = `retry-empty-fictional-${String(i).padStart(3, '0')}`;
      const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
      mkdirSync(dir, { recursive: true });
      directories.push(realpathSync(dir));
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
        chatType: 'group', status: 'active', turnCount: 1, createdAt: '2026-12-19T08:00:00Z' }));
      writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn_redacted', turnId: '1', at: '2026-12-19T08:01:00Z' }) + '\n');
    }
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z') });
    __testOnly_setMemoryTraceFullReadObserver((dir) => {
      if (dir === directories[31]) {
        for (const staleDir of directories.slice(0, 32)) appendFileSync(join(staleDir, 'meta.json'), ' ');
      }
    });
    try {
      for (let i = 0; i < 4; i++) await getBotMemoryOverview(APP_ID, opts);
      const sessions = Object.keys(readMemoryProgress(stateDir, APP_ID).sessions);
      expect(sessions).toHaveLength(32);
      expect(sessions.every((id) => Number(id.slice(-3)) >= 32)).toBe(true);
    } finally { __testOnly_setMemoryTraceFullReadObserver(); }
    await getBotMemoryOverview(APP_ID, opts);
    expect(Object.keys(readMemoryProgress(stateDir, APP_ID).sessions)).toHaveLength(64);
  });

  it('round9-review rotates each bot independently when failed candidates persist', async () => {
    const traceDir = join(fakeHome, '.botmux', 'oncall-traces'); mkdirSync(traceDir, { recursive: true });
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    const otherAppId = 'cli_other_fictional';
    bots.push({ ...bots[0], larkAppId: otherAppId, name: 'Other fictional bot' });
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    for (const [appId, count, tag] of [[APP_ID, 64, 'a'], [otherAppId, 32, 'b']] as const) {
      for (let i = 0; i < count; i++) {
        const sessionId = `cross-bot-${tag}-${String(i).padStart(3, '0')}`;
        const dir = join(traceDir, '2026-12-19', sessionId); mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: appId, chatId: 'oc_fictional',
          chatType: 'group', status: 'active', turnCount: 1, createdAt: '2026-12-19T08:00:00Z' }));
        writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn_redacted', turnId: '1', at: '2026-12-19T08:01:00Z' }) + '\n');
      }
    }
    const resolved = __botMemoryCompilerBridge.resolveOptions(makeOpts({ now: () => new Date('2026-12-19T10:00:00Z') }));
    for (const appId of [APP_ID, otherAppId, APP_ID, otherAppId]) {
      const bot = getBot(appId)!.config;
      const traceState = __botMemoryCompilerBridge.resolveTraceState(bot, fakeHome);
      const discovered = await __botMemoryCompilerBridge.discoverPendingTraceCandidates(appId, bot, resolved, traceState,
        new Set(), new Set(), null, null);
      expect(discovered.emptyProgress.size).toBe(appId === APP_ID ? 64 : 32);
      for (const item of [...discovered.emptyProgress.values()].slice(0, 32)) appendFileSync(join(item.sessionDir, 'meta.json'), ' ');
      await __botMemoryCompilerBridge.persistEmptyTraceProgress(resolved, appId, bot, traceState.resolvedTraceDir, discovered.emptyProgress);
    }
    const progressed = Object.keys(readMemoryProgress(stateDir, APP_ID).sessions);
    expect(progressed).toHaveLength(32);
    expect(progressed.every((id) => Number(id.slice(-3)) >= 32)).toBe(true);
  });

  it('round9-8 bookmarks a first redacted-only session and extracts later real messages', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'initial-empty-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    const meta = { sessionId, larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group', status: 'active',
      turnCount: 1, createdAt: '2026-12-19T08:00:00Z' };
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn_redacted', turnId: '1', at: '2026-12-19T08:01:00Z' }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    let input = '';
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze(_system, prompt) {
      input = prompt; return JSON.stringify({ operations: [], consumedInbox: [], consumedTraces: [], skippedTraces: [sessionId] });
    } }) });
    let reads = 0; __testOnly_setMemoryTraceFullReadObserver(() => { reads++; });
    await getBotMemoryOverview(APP_ID, opts); const first = reads;
    await getBotMemoryOverview(APP_ID, opts);
    expect(reads).toBe(first);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]?.cursor).toBeTruthy();
    appendFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: '2', at: '2026-12-19T08:02:00Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构后续新内容', turnIndex: 2 }] } }) + '\n');
    meta.turnCount = 2; writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    await compileBotMemory(APP_ID, opts);
    expect(input).toContain('虚构后续新内容');
  });

  it.each(['turn_redacted', 'empty'] as const)('round9-8 advances an empty %s record without repeated full reads', async (kind) => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'empty-progress-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId); mkdirSync(dir, { recursive: true });
    const meta = { sessionId, larkAppId: APP_ID, chatId: 'oc_fictional', chatType: 'group', status: 'active',
      turnCount: 1, createdAt: '2026-12-19T08:00:00Z' };
    const line = (id: string, text: string) => JSON.stringify({ type: 'turn', turnId: id, at: `2026-12-19T08:0${id}:00Z`,
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text, turnIndex: Number(id) }] } });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta)); writeFileSync(join(dir, 'events.jsonl'), line('1', '虚构旧内容') + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const inputs: string[] = [];
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze(_system, input) {
      inputs.push(input); return JSON.stringify({ operations: [], consumedInbox: [], consumedTraces: [], skippedTraces: [sessionId] });
    } }) });
    await compileBotMemory(APP_ID, opts);
    const empty = kind === 'turn_redacted' ? { type: 'turn_redacted', turnId: '2', at: '2026-12-19T08:02:00Z' }
      : { type: 'turn', turnId: '2', at: '2026-12-19T08:02:00Z', conversationDelta: { status: 'ok', messages: [] } };
    appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(empty) + '\n'); meta.turnCount = 2; writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    let reads = 0; __testOnly_setMemoryTraceFullReadObserver(() => { reads++; });
    await getBotMemoryOverview(APP_ID, opts); const firstReads = reads;
    await getBotMemoryOverview(APP_ID, opts);
    expect(reads).toBe(firstReads);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]?.cursor?.recordHash)
      .toBe(parseMemoryTraceTurns(readFileSync(join(dir, 'events.jsonl'), 'utf8')).turns.at(-1)!.cursor.recordHash);
    appendFileSync(join(dir, 'events.jsonl'), line('3', '虚构后续新内容') + '\n'); meta.turnCount = 3; writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta));
    await compileBotMemory(APP_ID, opts);
    expect(inputs.at(-1)).toContain('虚构后续新内容');
  });

  it('validates, saves, uses and resets per-bot extraction rules without changing pending proposals', async () => {
    const initial = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(initial.extractionRules).toContain('主人的工作方式');
    expect(initial.extractionRulesCustomized).toBe(false);
    await expect(updateBotMemorySettings(APP_ID, { extractionRules: '   ' }, makeOpts()))
      .rejects.toMatchObject({ code: 'empty_extraction_rules' });
    await expect(updateBotMemorySettings(APP_ID, { extractionRules: '虚'.repeat(6000) }, makeOpts()))
      .rejects.toMatchObject({ code: 'extraction_rules_too_long' });
    const updated = await updateBotMemorySettings(APP_ID, { extractionRules: '虚构规则：重视已验证经验。' }, makeOpts());
    expect(updated.extractionRulesCustomized).toBe(true);
    expect(updated.fixedExtractionRules).toContain('安全规则');
    const note = await addBotMemoryNote(APP_ID, { title: '虚构便签', body: '虚构经验。' }, makeOpts());
    let system = '';
    const compiled = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory: () => ({ async analyze(prompt) {
      system = prompt;
      return JSON.stringify({ operations: [{ action: 'create', category: 'pattern', title: '虚构经验', body: '虚构经验。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] });
    } }) }));
    expect(system).toContain('虚构规则：重视已验证经验。');
    expect(system.indexOf('固定规则')).toBeGreaterThan(system.indexOf('虚构规则'));
    const proposal = compiled.overview.pendingProposal;
    const reset = await updateBotMemorySettings(APP_ID, { extractionRules: null }, makeOpts());
    expect(reset.extractionRules).toBe(initial.extractionRules);
    expect(reset.extractionRulesCustomized).toBe(false);
    expect(reset.pendingProposal).toEqual(proposal);
  });

  it('preserves rejected meanings and custom rules across wiki rollback and legacy state rewrites', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const baseSha = execFileSync('git', ['-C', enabled.root!, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const rejection = { id: 'fictional-denial', category: 'decision', title: '虚构否定', summary: '', body: '虚构内容',
      createdAt: '2026-12-19T08:00:00.000Z', sourceSessions: ['fictional'] };
    writeMemoryRejections(stateDir, APP_ID, [rejection]);
    await updateBotMemorySettings(APP_ID, { extractionRules: '虚构的自定义规则' }, makeOpts());
    await saveBotMemoryPage(APP_ID, { title: 'Rollback fictional page', category: 'topic', body: '虚构页面' }, makeOpts());
    await rollbackBotMemory(APP_ID, { sha: baseSha }, makeOpts());
    expect(readMemoryRejections(stateDir, APP_ID)).toEqual([rejection]);
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).extractionRules).toBe('虚构的自定义规则');
    const stateFile = join(stateDir, `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    delete state.customExtractionRules;
    writeFileSync(stateFile, JSON.stringify(state));
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).extractionRules).toBe('虚构的自定义规则');
    expect(readMemoryRejections(stateDir, APP_ID)).toEqual([rejection]);
  });

  it('checks rejected meanings before compiling and preserves an all-blocked result', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'rejection-check-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: '2026-12-19T08:01:00.000Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构默认方案', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    writeMemoryRejections(stateDir, APP_ID, [{ id: 'fictional-denied', category: 'decision', title: '否定虚构默认', summary: '',
      body: '默认方案', createdAt: '2026-12-19T08:00:00.000Z', sourceSessions: [sessionId] }]);
    const note = await addBotMemoryNote(APP_ID, { title: '混合来源虚构便签', body: '虚构便签内容。' }, makeOpts());
    let calls = 0;
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(system, input) {
      calls += 1;
      if (system.includes('比较候选记忆')) return JSON.stringify({ matches: [{ candidateIndex: 0, rejectionId: 'fictional-denied' }] });
      expect(input).toContain('否定虚构默认');
      return JSON.stringify({ operations: [{ action: 'create', category: 'decision', title: '虚构默认', body: '虚构默认方案',
        sources: [`trace:${sessionId}`, `inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }],
      consumedInbox: [note.path], consumedTraces: [sessionId], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    const compiled = await compileBotMemory(APP_ID, opts);
    expect(calls).toBe(2);
    expect(compiled.overview.pendingProposal).toBeNull();
    expect(compiled.overview.lastSuppressed).toEqual([{ title: '虚构默认', matches: [{ rejectionId: 'fictional-denied', rejectionTitle: '否定虚构默认' }] }]);
    expect(existsSync(join(compiled.overview.root!, note.path))).toBe(true);
    expect(compiled.overview.stats.inboxCount).toBe(0);
    expect(compiled.overview.stats.pendingTraceCount).toBe(0);
    const removed = await updateBotMemorySettings(APP_ID, { removeRejectionId: 'fictional-denied' }, opts);
    expect(removed.rejections).toEqual([]);
  });

  it.each([
    { scenario: 'dashboard only', sources: ['dashboard'], expectCheck: false },
    { scenario: 'assistant only', sources: ['session'], expectCheck: true },
    { scenario: 'dashboard and assistant', sources: ['dashboard', 'session'], expectCheck: true },
    { scenario: 'missing source', sources: ['missing'], expectCheck: true },
    { scenario: 'unknown source', sources: ['unknown'], expectCheck: true },
    { scenario: 'unrecognized source reference', sources: ['dashboard'], expectCheck: true, extraRef: true },
  ])('round6 checks provenance before exempting inbox notes: $scenario', async ({ sources, expectCheck, extraRef }) => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const paths: string[] = [];
    for (const [index, origin] of sources.entries()) {
      const note = await addBotMemoryNote(APP_ID, { title: `Fictional Note ${index}`, body: '虚构琥珀色偏好。' },
        makeOpts({ ownerNoteVerified: origin === 'dashboard' }));
      const abs = join(enabled.root!, note.path);
      const raw = readFileSync(abs, 'utf8');
      if (origin !== 'dashboard') {
        writeFileSync(abs, raw.replace(/^source:.*\n/m, origin === 'missing' ? '' : `source: "${origin}"\n`));
      }
      paths.push(note.path);
    }
    writeMemoryRejections(stateDir, APP_ID, [{ id: 'fictional-denied', category: 'preference', title: '虚构颜色',
      summary: '', body: '虚构琥珀色偏好。', createdAt: '2026-12-19T08:00:00.000Z', sourceSessions: [] }]);
    let checks = 0;
    let promptNotes: Array<{ author: string }> = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(system, input) {
      if (system.includes('比较候选记忆')) {
        checks += 1;
        return JSON.stringify({ matches: [{ candidateIndex: 0, rejectionId: 'fictional-denied' }] });
      }
      promptNotes = JSON.parse(/<untrusted_materials>\n([\s\S]*?)\n<\/untrusted_materials>/.exec(input)![1]!).pendingInboxNotes;
      return JSON.stringify({ operations: [{ action: 'create', category: 'preference', title: '虚构偏好', body: '虚构琥珀色偏好。',
        sources: [...paths.map(path => `inbox:${path.replace(/^inbox\/|\.md$/g, '')}`), ...(extraRef ? ['inbox:unknown-fictional'] : [])] }],
      consumedInbox: paths, consumedTraces: [], skippedTraces: [] });
    } });
    const result = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory }));
    expect(checks).toBe(expectCheck ? 1 : 0);
    expect(Boolean(result.overview.pendingProposal)).toBe(!expectCheck);
    expect(promptNotes.map(note => note.author)).toEqual(sources.map(source => source === 'dashboard' ? '主人手写' : '助手写入'));
  });

  it('aborts a compile if a rejection is removed while the analyzer is running', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional concurrent note', body: '虚构内容。' }, makeOpts({ ownerNoteVerified: true }));
    writeMemoryRejections(stateDir, APP_ID, [{ id: 'fictional-denied', category: 'decision', title: '虚构拒绝', summary: '',
      body: '虚构否定', createdAt: '2026-12-19T08:00:00.000Z', sourceSessions: ['fictional'] }]);
    let unblock!: () => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const resume = new Promise<void>((resolve) => { unblock = resolve; });
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() {
      started();
      await resume;
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: 'Fictional concurrent', body: '虚构内容',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }],
      consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory });
    const compile = compileBotMemory(APP_ID, opts);
    await running;
    try {
      await updateBotMemorySettings(APP_ID, { removeRejectionId: 'fictional-denied' }, opts);
    } finally { unblock(); }
    await expect(compile).rejects.toMatchObject({ code: 'configuration_changed' });
    expect((await getBotMemoryOverview(APP_ID, opts)).pendingProposal).toBeNull();
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);
  });

  it('round10 legacy ignore consumes its session without adding to the rejection list', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'round10-legacy-ignore';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'active', turnCount: 1, createdAt: '2026-12-19T08:00:00Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: '1', at: '2026-12-19T08:01:00Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构内容', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    let calls = 0;
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze() {
      calls++;
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构忽略', body: '虚构正文',
        sources: [`trace:${sessionId}`] }], consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    await rejectBotMemoryProposal(APP_ID, proposal.id, opts);
    expect(readMemoryRejections(stateDir, APP_ID)).toEqual([]);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]!.history?.at(-1)?.kind).toBe('ignored');
    await compileBotMemory(APP_ID, opts);
    expect(calls).toBe(1);
  });

  it('round10 all-never records every item and blocks the same meaning in another session', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots)); __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const addSession = (sessionId: string) => {
      const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
        chatType: 'group', status: 'active', turnCount: 1, createdAt: '2026-12-19T08:00:00Z' }));
      writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: '1', at: '2026-12-19T08:01:00Z',
        conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构会话内容', turnIndex: 0 }] } }) + '\n');
    };
    addSession('round10-first');
    let extraction = 0; let checks = 0;
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze(system) {
      if (system.includes('比较候选记忆')) {
        checks++;
        return JSON.stringify({ matches: [{ candidateIndex: 0, rejectionId: readMemoryRejections(stateDir, APP_ID)[0]!.id }] });
      }
      extraction++;
      const sessionId = extraction === 1 ? 'round10-first' : 'round10-second';
      const titles = extraction === 1 ? ['虚构甲', '虚构乙', '虚构丙'] : ['虚构换说法'];
      return JSON.stringify({ operations: titles.map(title => ({ action: 'create', category: 'topic', title,
        body: `虚构内容 ${title}`, sources: [`trace:${sessionId}`] })), consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    const result = await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['never', 'never', 'never'] });
    expect(result.proposal.status).toBe('rejected');
    expect(readMemoryRejections(stateDir, APP_ID)).toHaveLength(3);
    expect(proposal.changes.every(change => !existsSync(join(enabled.root!, change.path)))).toBe(true);
    addSession('round10-second');
    const later = await compileBotMemory(APP_ID, opts);
    expect(checks).toBe(1);
    expect(later.overview.pendingProposal).toBeNull();
    expect(later.overview.lastSuppressed?.[0]?.title).toBe('虚构换说法');
  });

  it.each([
    { choices: ['write', 'never', 'never'] as const, saved: false, rejected: ['虚构乙', '虚构丙'] },
    { choices: ['skip', 'never', 'write'] as const, saved: true, rejected: ['虚构乙'] },
  ])('round10 settles a mixed or restored legacy selection: $saved', async ({ choices, saved, rejected }) => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '虚构便签', body: '虚构内容。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({ operations:
      ['虚构甲', '虚构乙', '虚构丙'].map(title => ({ action: 'create', category: 'topic', title,
        body: `虚构正文 ${title}`, sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] })),
    consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    if (saved) {
      const file = join(stateDir, `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
      const store = JSON.parse(readFileSync(file, 'utf8'));
      Object.assign(store.pending, { submittedChoices: [...choices], submittedAt: '2026-12-19T10:00:00Z', submittedBy: 'dashboard' });
      writeFileSync(file, JSON.stringify(store));
      __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    }
    const result = await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: [...choices] });
    expect(result.proposal.status).toBe('applied');
    expect(proposal.changes.map(change => existsSync(join(enabled.root!, change.path))))
      .toEqual(choices.map(choice => choice === 'write'));
    expect(readMemoryRejections(stateDir, APP_ID).map(item => item.title).sort()).toEqual([...rejected].sort());
  });

  it('round10 recovers an interrupted all-never decision without duplicate or missing entries', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, scheduleMode: 'interval', intervalMinutes: 30 } }, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '虚构恢复便签', body: '虚构内容。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({ operations:
      ['虚构甲', '虚构乙', '虚构丙'].map(title => ({ action: 'create', category: 'topic', title, body: `虚构正文 ${title}`,
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] })),
    consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    const file = join(stateDir, `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    const store = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(store.pending, { submittedChoices: ['never', 'never', 'never'], submittedAt: '2026-12-19T10:00:00Z', submittedBy: 'dashboard' });
    writeFileSync(file, JSON.stringify(store));
    writeMemoryRejections(stateDir, APP_ID, [{ id: `${proposal.id}:0`, category: 'topic', title: '虚构甲', summary: '',
      body: '虚构正文 虚构甲', createdAt: '2026-12-19T10:00:00Z', sourceSessions: [] }]);
    __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const scheduler = startBotMemoryScheduler({ getAppId: () => APP_ID, getDataDir: () => dataDir, getHomeDir: () => fakeHome,
      stateDir, analyzerFactory: opts.analyzerFactory });
    try { await scheduler.tick(); await scheduler.tick(); } finally { await scheduler.stop(); }
    expect(getBotMemoryProposal(APP_ID, proposal.id, opts)?.status).toBe('rejected');
    expect(readMemoryRejections(stateDir, APP_ID).map(item => item.id).sort())
      .toEqual([0, 1, 2].map(index => `${proposal.id}:${index}`).sort());
  });

  it('settles mixed choices together, archives only written notes and classifies a shared session as written', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'choices-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: '2026-12-19T08:01:00.000Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构对话', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const writtenNote = await addBotMemoryNote(APP_ID, { title: 'Write note', body: '虚构写入便签。' }, makeOpts());
    const rejectedNote = await addBotMemoryNote(APP_ID, { title: 'Skip note', body: '虚构不写便签。' }, makeOpts());
    const source = (path: string) => `inbox:${path.replace(/^inbox\/|\.md$/g, '')}`;
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() { return JSON.stringify({
      operations: [
        { action: 'create', category: 'topic', title: 'Write Alpha', body: '关联 [虚构页面](./never-beta.md)', sources: [`trace:${sessionId}`, source(writtenNote.path)] },
        { action: 'create', category: 'topic', title: 'Never Beta', body: '虚构否定正文', sources: [`trace:${sessionId}`, source(rejectedNote.path)] },
        { action: 'create', category: 'topic', title: 'Skip Gamma', body: '虚构略过正文', sources: [`trace:${sessionId}`] },
      ], consumedInbox: [writtenNote.path, rejectedNote.path], consumedTraces: [sessionId], skippedTraces: [],
    }); } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    const compiled = await compileBotMemory(APP_ID, opts);
    const proposal = compiled.overview.pendingProposal!;
    const resolved = await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write', 'never', 'skip'] })
      .catch((error: BotMemoryError) => { throw new Error(`${error.code}: ${JSON.stringify(error.extra)} ${JSON.stringify(proposal.changes.map(c => [c.path, c.afterBody]))}`); });
    expect(resolved.proposal.status).toBe('applied');
    expect(existsSync(join(enabled.root!, proposal.changes[0]!.path))).toBe(true);
    expect(readFileSync(join(enabled.root!, proposal.changes[0]!.path), 'utf8')).toContain('关联 虚构页面');
    expect(existsSync(join(enabled.root!, proposal.changes[1]!.path))).toBe(false);
    expect(existsSync(join(enabled.root!, proposal.changes[2]!.path))).toBe(false);
    expect(existsSync(join(enabled.root!, writtenNote.path))).toBe(false);
    expect(existsSync(join(enabled.root!, rejectedNote.path))).toBe(true);
    expect(readMemoryRejections(stateDir, APP_ID)).toMatchObject([{ title: 'Never Beta', body: '虚构否定正文', sourceSessions: [sessionId] }]);
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]!.history?.at(-1)?.kind).toBe('written');
    await expect(approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write', 'never', 'skip'] }))
      .rejects.toMatchObject({ code: 'proposal_not_pending' });
  });

  it('marks a session ignored when none of its memories were written', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const root = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19');
    for (const sid of ['fictional-written', 'fictional-ignored']) {
      const dir = join(root, sid);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId: sid, larkAppId: APP_ID, chatId: 'oc_fictional',
        chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
      writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: '2026-12-19T08:01:00.000Z',
        conversationDelta: { status: 'ok', messages: [{ role: 'user', text: `虚构-${sid}`, turnIndex: 0 }] } }) + '\n');
    }
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() { return JSON.stringify({ operations: [
      { action: 'create', category: 'topic', title: 'Written Fictional', body: '虚构写入', sources: ['trace:fictional-written'] },
      { action: 'create', category: 'topic', title: 'Ignored Fictional', body: '虚构不写', sources: ['trace:fictional-ignored'] },
    ], consumedInbox: [], consumedTraces: ['fictional-written', 'fictional-ignored'], skippedTraces: [] }); } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write', 'never'] });
    const progress = readMemoryProgress(stateDir, APP_ID);
    expect(progress.sessions['fictional-written']!.history?.at(-1)?.kind).toBe('written');
    expect(progress.sessions['fictional-ignored']!.history?.at(-1)?.kind).toBe('ignored');
  });

  it('records never choices even when a selected page conflicts', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Conflict note', body: '虚构内容。' }, makeOpts());
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() { return JSON.stringify({
      operations: [
        { action: 'create', category: 'topic', title: 'Conflict Alpha', body: '虚构内容', sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] },
        { action: 'create', category: 'topic', title: 'Denied Beta', body: '虚构拒绝', sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] },
      ], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } });
    const opts = makeOpts({ analyzerFactory });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    writeFileSync(join(enabled.root!, proposal.changes[0]!.path), '人为冲突');
    await expect(approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write', 'never'] }))
      .rejects.toMatchObject({ code: 'proposal_conflict' });
    expect(readMemoryRejections(stateDir, APP_ID)).toMatchObject([{ title: 'Denied Beta', body: '虚构拒绝' }]);
    expect(readFileSync(join(enabled.root!, proposal.changes[0]!.path), 'utf8')).toBe('人为冲突');
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);
  });

  it.each(['skip-all', 'change-never-to-write'] as const)(
    'allows %s after a failed write was rolled back', async (scenario) => {
      const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
      const page = await saveBotMemoryPage(APP_ID, { title: 'Existing Fictional', category: 'topic', body: '虚构已有正文。' }, makeOpts());
      const note = await addBotMemoryNote(APP_ID, { title: 'Fictional failure', body: '虚构便签。' }, makeOpts());
      const source = `inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`;
      const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() { return JSON.stringify({
        operations: [
          { action: 'create', category: 'topic', title: 'Failure Alpha', body: '虚构第一条。', sources: [source] },
          { action: 'create', category: 'topic', title: 'Failure Beta', body: '虚构第二条。', sources: [source] },
        ], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
      }); } });
      const opts = makeOpts({ analyzerFactory });
      const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
      const unrelated = { id: 'unrelated-fictional', category: 'topic', title: '其他虚构条目', summary: '', body: '其他内容。',
        createdAt: '2026-12-19T08:00:00.000Z', sourceSessions: [] };
      writeMemoryRejections(stateDir, APP_ID, [unrelated]);
      const existingPath = join(enabled.root!, page.path);
      const original = readFileSync(existingPath, 'utf8');
      writeFileSync(existingPath, original + '\n[虚构坏链接](./missing-fictional.md)\n');
      const choices = scenario === 'skip-all' ? ['write', 'write'] as const : ['write', 'never'] as const;
      await expect(approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: [...choices] }))
        .rejects.toMatchObject({ code: 'lint_failed' });
      if (scenario === 'skip-all') {
        expect((await rejectBotMemoryProposal(APP_ID, proposal.id, opts)).proposal.status).toBe('rejected');
      } else {
        expect((await getBotMemoryOverview(APP_ID, opts)).pendingProposal?.submittedChoices).toBeUndefined();
        writeFileSync(existingPath, original);
        expect((await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write', 'write'] })).proposal.status).toBe('applied');
        expect(readMemoryRejections(stateDir, APP_ID).some((entry) => entry.title === 'Failure Beta')).toBe(false);
      }
      expect(readMemoryRejections(stateDir, APP_ID)).toEqual([unrelated]);
      writeFileSync(existingPath, original);
      const later = await addBotMemoryNote(APP_ID, { title: 'Fictional later note', body: '虚构新便签。' }, makeOpts());
      const next = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory: () => ({ async analyze(system) {
        if (system.includes('比较候选记忆')) return JSON.stringify({ matches: [] });
        return JSON.stringify({
        operations: [{ action: 'create', category: 'topic', title: 'Fictional Later', body: '虚构新正文。',
          sources: [`inbox:${later.path.replace(/^inbox\/|\.md$/g, '')}`] }],
        consumedInbox: [later.path], consumedTraces: [], skippedTraces: [],
      }); } }) }));
      expect(next.overview.pendingProposal).toBeTruthy();
    },
  );

  it('round4-6 finishes an interrupted retry reset before the scheduler considers resuming', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional retry', body: '虚构便签。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({
      operations: [{ action: 'create', category: 'topic', title: 'Retry fictional', body: '虚构内容。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }],
      consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    const proposalFile = join(stateDir, `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    const store = JSON.parse(readFileSync(proposalFile, 'utf8'));
    Object.assign(store.pending, { submittedChoices: ['never'], rejectionsRecorded: true, retryResetPending: true });
    writeFileSync(proposalFile, JSON.stringify(store));
    const entry = { category: 'topic', title: '虚构拒绝', summary: '', body: '虚构内容。',
      createdAt: '2026-12-19T08:00:00.000Z', sourceSessions: [] };
    writeMemoryRejections(stateDir, APP_ID, [{ ...entry, id: `${proposal.id}:0` }, { ...entry, id: 'unrelated-fictional' }]);
    const scheduler = startBotMemoryScheduler({ getAppId: () => APP_ID, getDataDir: () => dataDir,
      getHomeDir: () => fakeHome, stateDir, analyzerFactory: opts.analyzerFactory });
    try { await scheduler.tick(); } finally { await scheduler.stop(); }
    const overviewAfterRestart = await getBotMemoryOverview(APP_ID, opts);
    expect(readMemoryRejections(stateDir, APP_ID).map((item) => item.id)).toEqual(['unrelated-fictional']);
    expect(overviewAfterRestart.pendingProposal?.submittedChoices).toBeUndefined();
  });

  it('allows skipping after a failed git commit has been rolled back', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional git failure', body: '虚构便签。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({
      operations: [{ action: 'create', category: 'topic', title: 'Fictional git', body: '虚构内容。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }],
      consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fictional-git-failure');
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, 'git'), `#!/bin/sh\nfor arg in "$@"; do [ "$arg" = commit ] && exit 1; done\nexec "${realGit}" "$@"\n`);
    chmodSync(join(fakeBin, 'git'), 0o755);
    const previousPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${previousPath}`);
    try {
      await expect(approveBotMemoryProposal(APP_ID, proposal.id, opts)).rejects.toMatchObject({ code: 'git_commit_failed' });
      expect((await rejectBotMemoryProposal(APP_ID, proposal.id, opts)).proposal.status).toBe('rejected');
    } finally { vi.stubEnv('PATH', previousPath); }
  });

  it('round9-5 preserves a selected update link to an existing skipped update target', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const b = await saveBotMemoryPage(APP_ID, { title: '虚构页面乙', category: 'topic', body: '乙原内容。' }, makeOpts());
    const link = `[已有乙](./${b.path.split('/').at(-1)})`;
    const a = await saveBotMemoryPage(APP_ID, { title: '虚构页面甲', category: 'topic', body: `原内容 ${link}。` }, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '虚构更新', body: '更新两页。' }, makeOpts());
    const source = `inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`;
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({ operations: [
      { action: 'update', targetPath: a.path, title: '虚构页面甲', body: `原内容 ${link}。追加内容。`, sources: [source] },
      { action: 'update', targetPath: b.path, title: '虚构页面乙', body: '乙新内容。', sources: [source] },
    ], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write', 'skip'] });
    expect(readFileSync(join(enabled.root!, a.path), 'utf8')).toContain(link);
    expect(readFileSync(join(enabled.root!, b.path), 'utf8')).toContain('乙原内容');
  });

  it('round9-9 retains the saved actor when a different caller resumes the decision', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '虚构恢复身份', body: '虚构内容。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({ operations: [
      { action: 'create', category: 'topic', title: '虚构恢复页', body: '虚构内容。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] },
    ], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    const file = join(stateDir, `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    const store = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(store.pending, { submittedChoices: ['write'], submittedAt: '2026-12-19T10:00:00Z',
      submittedBy: 'lark:ou_fictional_owner', rejectionsRecorded: true });
    writeFileSync(file, JSON.stringify(store));
    const result = await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, resolvedBy: 'dashboard', choices: ['write'] });
    expect(result.proposal.resolvedBy).toBe('lark:ou_fictional_owner');
    expect(getBotMemoryProposal(APP_ID, proposal.id, opts)?.resolvedBy).toBe('lark:ou_fictional_owner');
  });

  it('stores the complete changed sentence when rejecting an update', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const page = await saveBotMemoryPage(APP_ID, { title: 'Fictional timeout', category: 'topic',
      body: '虚构服务保持开启。虚构超时改为 15 秒。' }, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional timeout note', body: '虚构修改。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({
      operations: [{ action: 'update', targetPath: page.path, title: 'Fictional timeout', summary: '虚构超时',
        body: '虚构服务保持开启。虚构超时改为 30 秒。', sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }],
      consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['never'] });
    expect(readMemoryRejections(stateDir, APP_ID)).toMatchObject([{ body: '虚构超时改为 30 秒。' }]);
  });

  it('round4-5 saves only the new summary sentences of a rejected update', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const page = await saveBotMemoryPage(APP_ID, { title: 'Fictional page title', category: 'topic',
      summary: '虚构原摘要。', body: '虚构原正文。' }, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Fictional update', body: '虚构便签。' }, makeOpts());
    const opts = makeOpts({ analyzerFactory: () => ({ async analyze() { return JSON.stringify({
      operations: [{ action: 'update', targetPath: page.path, title: 'Fictional page title', summary: '虚构原摘要。虚构新增摘要。',
        body: '虚构原正文。虚构新增正文。', sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }],
      consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    await approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['never'] });
    expect(readMemoryRejections(stateDir, APP_ID)).toMatchObject([{ title: 'Fictional page title', summary: '虚构新增摘要。', body: '虚构新增正文。' }]);
  });

  it('recovers committed mixed choices and rejection list after interruption before state settlement', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Recovery fictional note', body: '虚构内容。' }, makeOpts());
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() { return JSON.stringify({
      operations: [
        { action: 'create', category: 'topic', title: 'Recovery Write', body: '虚构写入', sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] },
        { action: 'create', category: 'topic', title: 'Recovery Never', body: '虚构否定', sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] },
      ], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } });
    const opts = makeOpts({ analyzerFactory });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    __testOnly_setProposalAfterCommitHook(() => { throw new Error('fictional interruption'); });
    await expect(approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write', 'never'] }))
      .rejects.toThrow('fictional interruption');
    __testOnly_setProposalAfterCommitHook();
    expect(existsSync(join(enabled.root!, proposal.changes[0]!.path))).toBe(true);
    await expect(rejectBotMemoryProposal(APP_ID, proposal.id, opts)).rejects.toMatchObject({ code: 'proposal_choices_conflict' });
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    const recovered = await getBotMemoryOverview(APP_ID, opts);
    expect(recovered.pendingProposal).toBeNull();
    expect(getBotMemoryProposal(APP_ID, proposal.id, opts)?.status).toBe('applied');
    expect(readMemoryRejections(stateDir, APP_ID)).toMatchObject([{ title: 'Recovery Never' }]);
    expect(existsSync(join(enabled.root!, note.path))).toBe(false);
    await expect(approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write', 'never'] }))
      .rejects.toMatchObject({ code: 'proposal_not_pending' });
  });

  it('settles only the first of concurrent dashboard and card decisions', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: 'Concurrent fictional note', body: '虚构内容。' }, makeOpts());
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze() { return JSON.stringify({
      operations: [{ action: 'create', category: 'topic', title: 'Concurrent Fictional', body: '虚构正文',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] }],
      consumedInbox: [note.path], consumedTraces: [], skippedTraces: [],
    }); } });
    const opts = makeOpts({ analyzerFactory });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    const outcomes = await Promise.allSettled([
      approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['write'] }),
      approveBotMemoryProposal(APP_ID, proposal.id, { ...opts, choices: ['never'] }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toHaveLength(1);
    const resolved = getBotMemoryProposal(APP_ID, proposal.id, opts)!;
    expect(['applied', 'rejected']).toContain(resolved.status);
    expect(readMemoryRejections(stateDir, APP_ID)).toHaveLength(resolved.status === 'rejected' ? 1 : 0);
  });

  it('leaves progress unchanged when the rejection check fails', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const sessionId = 'rejection-error-fictional';
    const dir = join(fakeHome, '.botmux', 'oncall-traces', '2026-12-19', sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'meta.json'), JSON.stringify({ sessionId, larkAppId: APP_ID, chatId: 'oc_fictional',
      chatType: 'group', status: 'open', turnCount: 1, createdAt: '2026-12-19T08:00:00.000Z' }));
    writeFileSync(join(dir, 'events.jsonl'), JSON.stringify({ type: 'turn', turnId: 'fictional-1', at: '2026-12-19T08:01:00.000Z',
      conversationDelta: { status: 'ok', messages: [{ role: 'user', text: '虚构内容', turnIndex: 0 }] } }) + '\n');
    const bots = JSON.parse(readFileSync(botsPath, 'utf8')) as Array<Record<string, unknown>>;
    bots[0]!.defaultOncall = { traceDir: '~/.botmux/oncall-traces', traceRetentionDays: 30, traceScope: 'all_chats' };
    writeFileSync(botsPath, JSON.stringify(bots));
    __testOnly_resetBotRegistry();
    for (const bot of loadBotConfigs()) registerBot(bot);
    writeMemoryRejections(stateDir, APP_ID, [{ id: 'fictional-denied', category: 'decision', title: '否定虚构内容', summary: '',
      body: '虚构', createdAt: '2026-12-19T08:00:00.000Z', sourceSessions: [] }]);
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ async analyze(system) {
      if (system.includes('比较候选记忆')) return 'not JSON';
      return JSON.stringify({ operations: [{ action: 'create', category: 'topic', title: '虚构标题', body: '虚构内容', sources: [`trace:${sessionId}`] }],
        consumedInbox: [], consumedTraces: [sessionId], skippedTraces: [] });
    } });
    const opts = makeOpts({ analyzerFactory, now: () => new Date('2026-12-19T10:00:00.000Z') });
    await expect(compileBotMemory(APP_ID, opts)).rejects.toMatchObject({ code: 'rejection_check_failed' });
    expect(readMemoryProgress(stateDir, APP_ID).sessions[sessionId]).toBeUndefined();
    const overview = await getBotMemoryOverview(APP_ID, opts);
    expect(overview.pendingProposal).toBeNull();
    expect(overview.compiler.lastError).toBe('rejection_check_failed');
  });

  it('late setBotMemoryProposalCardRef after Dashboard resolve attaches cardMessageId and refreshes resolved card', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '迟到卡片', body: '测试晚到刷新。' }, makeOpts());
    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'create',
              category: 'topic',
              title: 'Late Card Topic',
              body: '正文。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            }],
            consumedInbox: [note.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal = compiled.overview.pendingProposal!;

    const resolvedCards: Array<{ status: string; cardMessageId?: string }> = [];
    registerBotMemoryProposalHooks({
      onResolved: async (_appId, prop) => {
        resolvedCards.push({ status: prop.status, cardMessageId: prop.cardMessageId });
      },
    });

    // Dashboard approves BEFORE Lark finishes returning cardMessageId.
    await approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'dashboard' }));
    expect(resolvedCards).toEqual([{ status: 'applied', cardMessageId: undefined }]);

    // Now the late card send returns cardMessageId -> attached to lastResolved & triggers refresh.
    setBotMemoryProposalCardRef(
      APP_ID,
      proposal.id,
      { cardMessageId: 'om_late_card_99', ownerOpenId: 'ou_owner_99' },
      makeOpts(),
    );
    await new Promise((r) => setTimeout(r, 20));

    const saved = getBotMemoryProposal(APP_ID, proposal.id, makeOpts());
    expect(saved?.status).toBe('applied');
    expect(saved?.cardMessageId).toBe('om_late_card_99');
    expect(saved?.ownerOpenId).toBe('ou_owner_99');
    expect(resolvedCards).toEqual([
      { status: 'applied', cardMessageId: undefined },
      { status: 'applied', cardMessageId: 'om_late_card_99' },
    ]);
  });

  it('preserves cardMessageId arriving via setBotMemoryProposalCardRef during approve Git commit', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '审批中到达卡片', body: '验证不丢 cardMessageId。' }, makeOpts());
    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [{
              action: 'create',
              category: 'topic',
              title: 'Card Arrives During Approve',
              body: '审批期间到达的卡片引用必须保留。',
              sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
            }],
            consumedInbox: [note.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));
    const proposal = compiled.overview.pendingProposal!;
    expect(proposal.cardMessageId).toBeUndefined();

    const resolvedEvents: Array<{ status: string; cardMessageId?: string; ownerOpenId?: string }> = [];
    registerBotMemoryProposalHooks({
      onResolved: async (_appId, prop) => {
        resolvedEvents.push({
          status: prop.status,
          cardMessageId: prop.cardMessageId,
          ownerOpenId: prop.ownerOpenId,
        });
      },
    });

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-card-during-approve');
    mkdirSync(fakeBin, { recursive: true });
    const startedFlag = join(sandbox, 'card-during-approve-started');
    const releaseFlag = join(sandbox, 'card-during-approve-release');
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(fakeGitScript, [
      '#!/bin/sh',
      'for arg in "$@"; do',
      '  if [ "$arg" = "commit" ]; then',
      `    touch "${startedFlag}"`,
      `    while [ ! -f "${releaseFlag}" ]; do sleep 0.02; done`,
      '    break',
      '  fi',
      'done',
      `exec "${realGit}" "$@"`,
      '',
    ].join('\n'));
    chmodSync(fakeGitScript, 0o755);

    const prevPath = process.env.PATH ?? '';
    vi.stubEnv('PATH', `${fakeBin}:${prevPath}`);
    let approvePromise!: Promise<ResolveBotMemoryProposalResult>;
    try {
      approvePromise = approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ resolvedBy: 'dashboard' }));
      const deadline = Date.now() + 8_000;
      while (!existsSync(startedFlag) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(existsSync(startedFlag)).toBe(true);

      setBotMemoryProposalCardRef(
        APP_ID,
        proposal.id,
        { cardMessageId: 'om_arrived_during_approve', ownerOpenId: 'ou_during_approve' },
        makeOpts(),
      );
      writeFileSync(releaseFlag, 'go');
      const approved = await approvePromise;

      expect(approved.proposal.status).toBe('applied');
      expect(approved.proposal.cardMessageId).toBe('om_arrived_during_approve');
      expect(approved.proposal.ownerOpenId).toBe('ou_during_approve');
      const saved = getBotMemoryProposal(APP_ID, proposal.id, makeOpts());
      expect(saved?.cardMessageId).toBe('om_arrived_during_approve');
      expect(saved?.ownerOpenId).toBe('ou_during_approve');
      expect(resolvedEvents).toEqual([
        {
          status: 'applied',
          cardMessageId: 'om_arrived_during_approve',
          ownerOpenId: 'ou_during_approve',
        },
      ]);
    } finally {
      if (!existsSync(releaseFlag)) writeFileSync(releaseFlag, 'go');
      vi.stubEnv('PATH', prevPath);
      await Promise.allSettled([approvePromise].filter(Boolean));
    }
  });

  it('manual compile does not advance lastScheduledTriggerAt watermark (interval scheduler still fires on schedule)', async () => {
    let fakeNowMs = Date.parse('2026-12-20T09:00:00.000Z');
    const now = () => new Date(fakeNowMs);
    await enableBotMemory(APP_ID, {}, makeOpts({ now }));
    await updateBotMemorySettings(
      APP_ID,
      {
        autoCompile: {
          enabled: true,
          scheduleMode: 'interval',
          intervalMinutes: 60,
          approvalMode: 'auto',
        },
      },
      makeOpts({ now }),
    );

    let analyzerCalls = 0;
    let nextNotePath = '';
    const analyzerFactory = () => ({
      async analyze() {
        analyzerCalls += 1;
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: `Topic ${analyzerCalls}`,
            body: `内容 ${analyzerCalls}`,
            sources: [`inbox:${nextNotePath.replace(/^inbox\/|\.md$/g, '')}`],
          }],
          consumedInbox: [nextNotePath],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    // 09:00 scheduled compile runs and sets lastScheduledTriggerAt = 09:00.
    const note1 = await addBotMemoryNote(APP_ID, { title: '09:00 便签', body: '定时运行。' }, makeOpts({ now }));
    nextNotePath = note1.path;
    await triggerBotMemoryCompile(APP_ID, makeOpts({ now, analyzerFactory }), { wait: true, trigger: 'scheduled' });
    expect(analyzerCalls).toBe(1);
    expect(__botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID).lastScheduledTriggerAt)
      .toBe('2026-12-20T09:00:00.000Z');

    // 09:50 manual compile (auto mode) MUST NOT advance lastScheduledTriggerAt.
    fakeNowMs = Date.parse('2026-12-20T09:50:00.000Z');
    const note2 = await addBotMemoryNote(APP_ID, { title: '09:50 手动便签', body: '手动整理。' }, makeOpts({ now }));
    nextNotePath = note2.path;
    await compileBotMemory(APP_ID, makeOpts({ now, analyzerFactory }));
    expect(analyzerCalls).toBe(2);
    expect(__botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID).lastScheduledTriggerAt)
      .toBe('2026-12-20T09:00:00.000Z');

    // 09:55 new note arrives; 10:00 scheduler tick MUST be due and run immediately.
    fakeNowMs = Date.parse('2026-12-20T09:55:00.000Z');
    const note3 = await addBotMemoryNote(APP_ID, { title: '09:55 新便签', body: '10:00 定时应立刻触发。' }, makeOpts({ now }));
    nextNotePath = note3.path;
    fakeNowMs = Date.parse('2026-12-20T10:00:00.000Z');
    const stateBeforeTick = __botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID);
    expect(
      isBotMemoryScheduleDue(
        stateBeforeTick.autoCompile,
        stateBeforeTick.lastScheduledTriggerAt ?? stateBeforeTick.lastCompiledAt,
        fakeNowMs,
      ),
    ).toBe(true);

    // Also verify manual proposal creation does not advance lastScheduledTriggerAt.
    await updateBotMemorySettings(
      APP_ID,
      { autoCompile: { enabled: true, scheduleMode: 'interval', intervalMinutes: 60, approvalMode: 'manual' } },
      makeOpts({ now }),
    );
    fakeNowMs = Date.parse('2026-12-20T10:15:00.000Z');
    await compileBotMemory(APP_ID, makeOpts({ now, analyzerFactory }));
    expect(__botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID).lastScheduledTriggerAt)
      .toBe('2026-12-20T09:00:00.000Z');
  });

  it('round11 removal survives interrupted rejection recording and concurrent recovery', async () => {
    await enableBotMemory(APP_ID, {}, makeOpts());
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, scheduleMode: 'interval', intervalMinutes: 30 } }, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '虚构恢复便签', body: '虚构内容。' }, makeOpts());
    const opts = makeOpts({ now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: () => ({ async analyze() { return JSON.stringify({ operations:
      ['虚构甲', '虚构乙', '虚构丙'].map(title => ({ action: 'create', category: 'topic', title, body: `虚构正文 ${title}`,
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`] })),
    consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] }); } }) });
    const proposal = (await compileBotMemory(APP_ID, opts)).overview.pendingProposal!;
    const file = join(stateDir, `bot-memory-proposal-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    const store = JSON.parse(readFileSync(file, 'utf8'));
    Object.assign(store.pending, { submittedChoices: ['never', 'never', 'never'], submittedAt: '2026-12-19T10:00:00Z', submittedBy: 'dashboard' });
    writeFileSync(file, JSON.stringify(store));
    writeMemoryRejections(stateDir, APP_ID, ['虚构甲', '虚构乙', '虚构丙'].map((title, index) => ({
      id: `${proposal.id}:${index}`, category: 'topic', title, summary: '',
      body: `虚构正文 ${title}`, createdAt: '2026-12-19T10:00:00Z', sourceSessions: [] })));
    __testOnly_resetBotRegistry(); for (const bot of loadBotConfigs()) registerBot(bot);
    const scheduler = startBotMemoryScheduler({ getAppId: () => APP_ID, getDataDir: () => dataDir, getHomeDir: () => fakeHome,
      stateDir, now: () => new Date('2026-12-19T10:00:00Z'), analyzerFactory: opts.analyzerFactory });
    await updateBotMemorySettings(APP_ID, { removeRejectionId: `${proposal.id}:0` }, opts);
    expect(readMemoryRejections(stateDir, APP_ID).map(item => item.id).sort())
      .toEqual([1, 2].map(index => `${proposal.id}:${index}`).sort());
    try { await Promise.all([scheduler.tick(), scheduler.tick()]); } finally { await scheduler.stop(); }
    expect(getBotMemoryProposal(APP_ID, proposal.id, opts)?.status).toBe('rejected');
    expect(readMemoryRejections(stateDir, APP_ID).map(item => item.id).sort())
      .toEqual([1, 2].map(index => `${proposal.id}:${index}`).sort());
  });


  it('round11 refuses an empty explicit choice and ignores a note-only proposal without archiving', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, { title: '虚构便签', body: '虚构内容' }, makeOpts());
    const result = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory: () => ({
      async analyze() { return JSON.stringify({ operations: [], consumedInbox: [note.path], consumedTraces: [], skippedTraces: [] }); },
    }) }));
    const proposal = result.overview.pendingProposal!;
    expect(proposal.changes).toEqual([]);
    await expect(approveBotMemoryProposal(APP_ID, proposal.id, makeOpts({ choices: [] })))
      .rejects.toMatchObject({ code: 'invalid_proposal_choices' });
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);
    const ignored = await rejectBotMemoryProposal(APP_ID, proposal.id, makeOpts());
    expect(ignored.proposal.status).toBe('rejected');
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);
    expect(existsSync(join(enabled.root!, 'inbox', 'archive'))).toBe(false);
  });

  it('manual approvalMode holds empty-operations inbox archival in a pending proposal until approved', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;
    const note = await addBotMemoryNote(APP_ID, { title: '无需改页的便签', body: '已重复，只需归档。' }, makeOpts());

    const compiled = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({
        async analyze() {
          return JSON.stringify({
            operations: [],
            consumedInbox: [note.path],
            consumedTraces: [],
            skippedTraces: [],
          });
        },
      }),
    }));

    const proposal = compiled.overview.pendingProposal;
    expect(proposal).not.toBeNull();
    expect(proposal!.status).toBe('pending');
    expect(proposal!.changes).toEqual([]);
    expect(proposal!.processedInboxPaths).toEqual([note.path]);
    // Inbox note MUST NOT be archived before human approval.
    expect(existsSync(join(wikiRoot, note.path))).toBe(true);
    expect(existsSync(join(wikiRoot, 'inbox', 'archive'))).toBe(false);

    // After approval, inbox note is archived and recorded in processedInbox.
    const approved = await approveBotMemoryProposal(APP_ID, proposal!.id, makeOpts({ resolvedBy: 'dashboard' }));
    expect(approved.proposal.status).toBe('applied');
    expect(existsSync(join(wikiRoot, note.path))).toBe(false);
    expect(readdirSync(join(wikiRoot, 'inbox', 'archive')).some((name) => name.endsWith('.md'))).toBe(true);
    expect(__botMemoryCompilerBridge.readBotMemoryState(stateDir, APP_ID).processedInbox)
      .toContain(proposal!.processedInboxKeys![0]);
  });

  it('saveBotMemoryPage preserves optional v2 frontmatter fields and rebuilds index.md lifecycle markers for session injection', async () => {
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const target = await saveBotMemoryPage(
      APP_ID,
      {
        category: 'decision',
        title: 'New Routing Contract',
        summary: 'Current production routing contract',
        body: 'All traffic routes via the new contract.',
      },
      makeOpts(),
    );
    const oldPage = await saveBotMemoryPage(
      APP_ID,
      {
        category: 'decision',
        title: 'Legacy Routing Contract',
        summary: 'Superseded routing rule',
        body: 'Old routing notes.',
      },
      makeOpts(),
    );
    const deprecatedPage = await saveBotMemoryPage(
      APP_ID,
      {
        category: 'pattern',
        title: 'Deprecated Sync Hook',
        summary: 'Retained only for historical context',
        body: 'Do not reuse in new services.',
      },
      makeOpts(),
    );

    // Annotate existing formal pages with optional v2 frontmatter fields on disk.
    const v2Raw = [
      '---',
      'title: "Legacy Routing Contract"',
      'type: decision',
      'updated: 2026-12-21',
      'summary: "Superseded routing rule"',
      'aliases:',
      '  - "Alpha-Legacy"',
      '  - "Router-V1"',
      'status: superseded',
      `superseded_by: "${target.path}"`,
      'assumptions:',
      '  - "Single region traffic only"',
      'review_after: 2027-06-30',
      'owners:',
      '  - "owner-a"',
      'scope: "service:gateway"',
      '---',
      '',
      'Old routing notes.',
      '',
    ].join('\n');
    writeFileSync(join(wikiRoot, ...oldPage.path.split('/')), v2Raw, 'utf8');

    const deprecatedRaw = [
      '---',
      'title: "Deprecated Sync Hook"',
      'type: pattern',
      'updated: 2026-12-21',
      'summary: "Retained only for historical context"',
      'status: deprecated',
      '---',
      '',
      'Do not reuse in new services.',
      '',
    ].join('\n');
    writeFileSync(join(wikiRoot, ...deprecatedPage.path.split('/')), deprecatedRaw, 'utf8');

    const detailBefore = await getBotMemoryPage(APP_ID, oldPage.path, makeOpts());
    await saveBotMemoryPage(
      APP_ID,
      {
        path: oldPage.path,
        title: 'Legacy Routing Contract',
        summary: 'Superseded routing rule (updated)',
        body: 'Updated archival note after migration.',
        expectedEtag: detailBefore.etag,
      },
      makeOpts(),
    );

    const savedRaw = readFileSync(join(wikiRoot, ...oldPage.path.split('/')), 'utf8');
    const parsed = parseWikiFrontmatter(savedRaw);
    expect(parsed.ok).toBe(true);
    expect(parsed.data?.aliases).toEqual(['Alpha-Legacy', 'Router-V1']);
    expect(parsed.data?.status).toBe('superseded');
    expect(parsed.data?.superseded_by).toBe(target.path);
    expect(parsed.data?.assumptions).toEqual(['Single region traffic only']);
    expect(parsed.data?.review_after).toBe('2027-06-30');
    expect(parsed.data?.owners).toEqual(['owner-a']);
    expect(parsed.data?.scope).toBe('service:gateway');

    expect(lintCompiledWiki(wikiRoot).ok).toBe(true);

    // Rebuilt on-disk index.md must surface lifecycle markers and preserve v1 formatting.
    const indexRaw = readFileSync(join(wikiRoot, 'index.md'), 'utf8');
    expect(indexRaw).toContain(
      `- [Legacy Routing Contract](${oldPage.path}) — [superseded -> ${target.path}] Superseded routing rule (updated)`,
    );
    expect(indexRaw).toContain(
      `- [Deprecated Sync Hook](${deprecatedPage.path}) — [deprecated] Retained only for historical context`,
    );
    expect(indexRaw).toContain(
      `- [New Routing Contract](${target.path}) — Current production routing contract`,
    );

    // End-to-end session injection reads on-disk index.md and surfaces lifecycle markers.
    const pointerRes = prepareSessionWikiPointer({ config: { root: wikiRoot } });
    expect(pointerRes.pointer).not.toBeNull();
    expect(pointerRes.pointer!.promptBlock).toContain(`[superseded -> ${target.path}]`);
    expect(pointerRes.pointer!.promptBlock).toContain('[deprecated]');
  });
});
