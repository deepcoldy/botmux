import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, closeSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync,
  readdirSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { botHomePath } from '../src/adapters/cli/read-isolation.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_resetBotRegistry, getBotClient, loadBotConfigs, registerBot, type BotConfig } from '../src/bot-registry.js';
import { getCachedChatName, getChatNameAndMode } from '../src/im/lark/client.js';
import { oncallReportHint } from '../src/im/lark/oncall-trace-origin.js';
import { runTraceCommand, type TraceBundleV1 } from '../src/cli/trace-command.js';
import { DEFAULT_TRACE_GROUP_NAME_REGEX } from '../src/utils/trace-group-regex.js';
import {
  __testOnly_setBeforeOpenCreatedSessionTraceDir,
  captureOncallTraceInput, clearOncallTraceInputs, ensureSessionOncallTraceDir, isOncallPromptEligible, isOncallTraceEligible, recordOncallTraceClosed, recordOncallTraceClosedBestEffort, recordOncallTraceTurn, recordOncallTraceTurnBestEffort,
  shouldResolveGroupChatNameForTrace, suggestOncallTraceDir, validateOncallTraceDir, type OncallTraceMeta,
} from '../src/services/oncall-trace.js';
import { readOncallTraces, expireOncallTraces } from '../src/services/oncall-trace-view.js';
import * as traceRepos from '../src/services/oncall-trace-repo.js';
import { scrubTraceArtifactText, isTraceSecretKey } from '../src/services/oncall-trace-scrub.js';
import { encodeTraceArtifact } from '../src/services/oncall-trace-artifact.js';
import { encodeBytedcliTrace } from '../src/services/oncall-trace-bytedcli.js';
import { readTranscriptArtifacts, traceTranscriptEnd, traceTranscriptSnapshot } from '../src/services/oncall-trace-transcript.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { applyOncallBytedcliTraceBinEnv, applyOncallTraceDirEnv, ONCALL_BYTEDCLI_TRACE_BIN_ENV, scrubSessionTurnMarkerEnv } from '../src/utils/child-env.js';
import { acquireFileLockSync, FileLockTimeoutError } from '../src/utils/file-lock.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { compileBotMemory, enableBotMemory, getBotMemoryOverview } from '../src/services/bot-memory.js';
import { parseMemoryTraceTurns, readMemoryProgress, writeMemoryProgress } from '../src/services/bot-memory-progress.js';
import { once } from 'node:events';

let dir: string;
let bot: BotConfig;
let session: Parameters<typeof ensureSessionOncallTraceDir>[0]['session'];
let protection: ProtectedResultStore;
let transcript: string;
const start = new Date(2026, 11, 7, 8, 9, 10);
const later = new Date(2026, 11, 8, 13, 14, 15);

beforeEach(() => {
  __testOnly_resetBotRegistry();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-oncall-trace-')));
  const workingDir = join(dir, 'project');
  const traceDir = join(dir, 'trace');
  mkdirSync(workingDir);
  mkdirSync(traceDir);
  const configPath = join(dir, 'bots.json');
  writeFileSync(configPath, JSON.stringify([{
    larkAppId: 'cli_oncall_trace',
    larkAppSecret: 'test-secret',
    cliId: 'claude-code',
    defaultOncall: { enabled: true, workingDir, traceDir },
    oncallChats: [{ chatId: 'oc_traced', workingDir }],
  }]));
  vi.stubEnv('BOTS_CONFIG', configPath);
  vi.stubEnv('SESSION_DATA_DIR', join(dir, 'sessions'));
  [bot] = loadBotConfigs();
  registerBot(bot);
  session = {
    sessionId: 'abcdefgh-rest-of-id', chatId: 'oc_traced', chatType: 'group', title: 'First message',
    chatDisplayName: '业务 // Ops', createdAt: start.toISOString(), cliId: bot.cliId, cliSessionId: 'native-trace-fixture',
    workingDir, scope: 'thread', rootMessageId: 'om_first', status: 'active',
  };
  protection = new ProtectedResultStore(dir);
  const project = workingDir.replace(/[^A-Za-z0-9-]/g, '-');
  transcript = join(homedir(), '.claude', 'projects', project, `${session.cliSessionId}.jsonl`);
});

afterEach(() => {
  __testOnly_setBeforeOpenCreatedSessionTraceDir(undefined);
  if (session) clearOncallTraceInputs(session.sessionId);
  if (transcript) rmSync(dirname(transcript), { recursive: true, force: true });
  if (dir) rmSync(dir, { recursive: true, force: true });
  __testOnly_resetBotRegistry();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function prepare(input = session): string {
  const path = ensureSessionOncallTraceDir({ bot, session: input, protection, model: 'model-fixture', now: start });
  expect(path).toBeDefined();
  input.oncallTraceDir = path;
  input.oncallTraceRoot = dirname(dirname(path!));
  return path!;
}

function appendTranscript(entries: object[]): void {
  mkdirSync(dirname(transcript), { recursive: true });
  appendFileSync(transcript, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
}

function user(text: string, now = start) {
  return { type: 'user', timestamp: now.toISOString(), message: { role: 'user', content: [{ type: 'text', text }] } };
}

function readMeta(path: string): OncallTraceMeta {
  return JSON.parse(readFileSync(join(path, 'meta.json'), 'utf8'));
}

function readEvents(path: string): Record<string, unknown>[] {
  return readFileSync(join(path, 'events.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function record(turnId: string, dispatchAttempt = 1, input = session) {
  return recordOncallTraceTurn({
    bot, session: input, protection, now: later,
    turn: { turnId, dispatchAttempt, senderOpenId: 'ou_sender', status: 'completed' },
  });
}

function claudeTool(id: string, input: unknown, output: unknown, error = false): object[] {
  return [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: output, is_error: error }] } },
  ];
}

function artifact(path: string, leaf: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(path, leaf), 'utf8'));
}

describe('Oncall trace selection and path validation', () => {
  it('limits Git commands across simultaneous trace captures', async () => {
    const roots = Array.from({ length: 16 }, (_, i) => join(dir, `repo-${i}`));
    let active = 0;
    let peak = 0;
    const git = async (cwd: string, args: string[]) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>(resolve => setImmediate(resolve));
      active--;
      if (args.includes('--show-toplevel')) return cwd;
      return args.includes('HEAD') ? 'a'.repeat(40) : '';
    };
    const [first, second] = await Promise.all([
      traceRepos.traceRepoVersions(roots.slice(0, 8), git),
      traceRepos.traceRepoVersions(roots.slice(8), git),
    ]);
    expect([...first, ...second].map(repo => repo.root)).toEqual(roots);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThan(roots.length / 2);
  });

  it('deduplicates directories within each Git capture', async () => {
    const root = join(dir, 'repo');
    const head = 'a'.repeat(40);
    let release!: () => void;
    const holdStatus = new Promise<void>(resolve => { release = resolve; });
    let rootLookups = 0;
    let statusChecks = 0;
    const git = async (_cwd: string, args: string[]) => {
      if (args.includes('--show-toplevel')) {
        rootLookups++;
        return root;
      }
      if (args[0] === 'status') {
        statusChecks++;
        await holdStatus;
      }
      return args.includes('HEAD') ? head : '';
    };
    const first = traceRepos.traceRepoVersions([root, join(root, 'one')], git);
    let second: ReturnType<typeof traceRepos.traceRepoVersions> | undefined;
    try {
      await vi.waitFor(() => expect(statusChecks).toBe(1));
      second = traceRepos.traceRepoVersions([join(root, 'two'), join(root, 'three')], git);
      await vi.waitFor(() => expect(rootLookups).toBe(4));
    } finally { release(); }
    expect(await first).toMatchObject([{ root, head }]);
    expect(await second).toMatchObject([{ root, head }]);
    expect(statusChecks).toBe(2);
    await traceRepos.traceRepoVersions([root], git);
    expect(statusChecks).toBe(3);
  });

  it.each([
    ['https://user:fixture@secret@git.example.test/team/repo.git?access_token=fixture#marker', 'https://git.example.test/team/repo.git'],
    ['ssh://operator@git.example.test:2222/repo.git#marker', 'ssh://git.example.test:2222/repo.git'],
    ['git@git.example.test:team/repo.git', 'git.example.test:team/repo.git'],
    ['https://%invalid/repo.git?credential=fixture', undefined],
  ])('removes credentials and suffixes from a repository origin', (configured, expected) => {
    expect(traceRepos.stripUrlCredentials(configured)).toBe(expected);
  });

  it.each([
    ['/data00/home/user/vca-knowledge', '/data00/home/user/vca-knowledge-oncall-trace'],
    ['/data00/home/user/vca-knowledge/', '/data00/home/user/vca-knowledge-oncall-trace'],
    ['~/vca-knowledge', '~/vca-knowledge-oncall-trace'],
    ['/repos/my:project?', '/repos/myproject-oncall-trace'],
    ['/', '~/botmux-oncall-trace'],
    ['~/', '~/botmux-oncall-trace'],
    ['', '~/botmux-oncall-trace'],
  ])('suggests a sibling for %s', (workingDir, expected) => {
    expect(suggestOncallTraceDir(workingDir)).toBe(expected);
  });

  it.each([
    ['', 'codex', '~/botmux-trace-codex'],
    ['', 'My Bot!', '~/botmux-trace-my-bot'],
    ['', '中文机器人', '~/botmux-trace-中文机器人'],
    ['', '...', '~/botmux-oncall-trace'],
    ['~/', '  Bot_01  ', '~/botmux-trace-bot_01'],
    ['', 'a'.repeat(40), `~/botmux-trace-${'a'.repeat(32)}`],
    ['~/proj', 'codex', '~/proj-oncall-trace'],
  ])('distinguishes suggested trace directory by botName (%s, %s)', (workingDir, botName, expected) => {
    expect(suggestOncallTraceDir(workingDir, botName)).toBe(expected);
  });

  it('normalizes NFC and NFD bot names to the same suggested trace directory', () => {
    expect(suggestOncallTraceDir('', 'Café')).toBe('~/botmux-trace-café');
    expect(suggestOncallTraceDir('', 'Cafe\u0301')).toBe('~/botmux-trace-café');
    expect(suggestOncallTraceDir('', 'Café')).toBe(suggestOncallTraceDir('', 'Cafe\u0301'));
  });

  it('reuses the same session directory for NFC and NFD chat titles before persistence', () => {
    const nfc = ensureSessionOncallTraceDir({
      bot, session: { ...session, chatDisplayName: 'Café' }, protection, now: start,
    });
    const nfd = ensureSessionOncallTraceDir({
      bot, session: { ...session, chatDisplayName: 'Cafe\u0301' }, protection, now: start,
    });
    expect(nfc).toContain('-Café-abcdefgh');
    expect(nfd).toBe(nfc);
  });

  it('falls back to -2..-32 on directory collision without overwriting occupied dirs or symlinks, and reuses own dir', () => {
    const root = bot.defaultOncall!.traceDir!;
    const day = join(root, '2026-12-07');
    const baseName = '20261207-080910-业务-Ops-abcdefgh';
    const basePath = join(day, baseName);
    const otherMeta = (override: Partial<OncallTraceMeta>): OncallTraceMeta => ({
      schemaVersion: 1,
      sessionId: session.sessionId,
      larkAppId: bot.larkAppId,
      cliId: bot.cliId,
      chatId: session.chatId,
      createdAt: start.toISOString(),
      updatedAt: start.toISOString(),
      closedAt: null,
      status: 'active',
      turnCount: 0,
      recordedTurnIds: [],
      loadedSkills: [],
      ...override,
    });

    // 1. Pre-occupied with another sessionId's meta.json -> falls back to -2, preserves original
    mkdirSync(basePath, { recursive: true, mode: 0o700 });
    const otherSessionMeta = otherMeta({ sessionId: 'abcdefgh-other-session' });
    writeFileSync(join(basePath, 'meta.json'), JSON.stringify(otherSessionMeta));
    const allocated1 = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(allocated1).toBe(`${basePath}-2`);
    expect(readMeta(basePath).sessionId).toBe('abcdefgh-other-session');
    expect(readMeta(allocated1!).sessionId).toBe(session.sessionId);

    // 2. Pre-occupied with another larkAppId's meta.json -> falls back to -2, preserves original
    rmSync(day, { recursive: true, force: true });
    mkdirSync(basePath, { recursive: true, mode: 0o700 });
    const otherAppMeta = otherMeta({ larkAppId: 'cli_other_bot' });
    writeFileSync(join(basePath, 'meta.json'), JSON.stringify(otherAppMeta));
    const allocated2 = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(allocated2).toBe(`${basePath}-2`);
    expect(readMeta(basePath).larkAppId).toBe('cli_other_bot');
    expect(readMeta(allocated2!).larkAppId).toBe(bot.larkAppId);

    // 3. Pre-occupied empty directory -> falls back to -2 without writing into empty dir
    rmSync(day, { recursive: true, force: true });
    mkdirSync(basePath, { recursive: true, mode: 0o700 });
    const allocated3 = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(allocated3).toBe(`${basePath}-2`);
    expect(existsSync(join(basePath, 'meta.json'))).toBe(false);
    expect(readMeta(allocated3!).sessionId).toBe(session.sessionId);

    // 4. Pre-occupied with matching (larkAppId, sessionId, chatId) -> idempotently reuses basePath
    rmSync(day, { recursive: true, force: true });
    const first = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(first).toBe(basePath);
    const retry = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(retry).toBe(basePath);
    expect(existsSync(`${basePath}-2`)).toBe(false);

    // 5. Pre-occupied symlink -> skips symlink and falls back to -2 without writing into symlink target
    rmSync(day, { recursive: true, force: true });
    mkdirSync(day, { recursive: true, mode: 0o700 });
    const outsideTarget = join(dir, 'symlink-outside-target');
    mkdirSync(outsideTarget, { recursive: true, mode: 0o700 });
    symlinkSync(outsideTarget, basePath);
    const allocated5 = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(allocated5).toBe(`${basePath}-2`);
    expect(existsSync(join(outsideTarget, 'meta.json'))).toBe(false);
    expect(readMeta(allocated5!).sessionId).toBe(session.sessionId);

    // 6. All 32 slots occupied -> fails safely with undefined without overwriting any slot
    rmSync(day, { recursive: true, force: true });
    mkdirSync(day, { recursive: true, mode: 0o700 });
    for (let i = 1; i <= 32; i++) {
      mkdirSync(i === 1 ? basePath : `${basePath}-${i}`, { mode: 0o700 });
    }
    const exhausted = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(exhausted).toBeUndefined();
    expect(existsSync(join(basePath, 'meta.json'))).toBe(false);

    // 7. Reuses existing owned -2 even after basePath is deleted (Pass 1 before Pass 2)
    rmSync(day, { recursive: true, force: true });
    mkdirSync(basePath, { recursive: true, mode: 0o700 });
    writeFileSync(join(basePath, 'meta.json'), JSON.stringify(otherMeta({ sessionId: 'abcdefgh-other-session' })));
    const allocatedOn2 = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(allocatedOn2).toBe(`${basePath}-2`);
    rmSync(basePath, { recursive: true, force: true });
    const reusedOn2 = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(reusedOn2).toBe(`${basePath}-2`);
    expect(existsSync(basePath)).toBe(false);

    // 8. Allocates boundary slot -32 when basePath and -2..-31 are occupied
    rmSync(day, { recursive: true, force: true });
    mkdirSync(day, { recursive: true, mode: 0o700 });
    for (let i = 1; i <= 31; i++) {
      mkdirSync(i === 1 ? basePath : `${basePath}-${i}`, { mode: 0o700 });
    }
    const boundary = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(boundary).toBe(`${basePath}-32`);
    expect(readMeta(boundary!).sessionId).toBe(session.sessionId);

    // 9. Identity matches but meta.json is structurally invalid (missing recordedTurnIds) -> skip & preserve, allocate -2
    rmSync(day, { recursive: true, force: true });
    mkdirSync(basePath, { recursive: true, mode: 0o700 });
    const { recordedTurnIds: _omitted, ...corruptMeta } = otherMeta({});
    const corruptRaw = JSON.stringify(corruptMeta);
    writeFileSync(join(basePath, 'meta.json'), corruptRaw);
    const allocatedAfterCorrupt = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(allocatedAfterCorrupt).toBe(`${basePath}-2`);
    expect(readFileSync(join(basePath, 'meta.json'), 'utf8')).toBe(corruptRaw);
    expect(readMeta(allocatedAfterCorrupt!).recordedTurnIds).toEqual([]);

    // 10. Session lock held -> unpersisted init fails cleanly without creating basePath or -2; after release allocates unique dir
    rmSync(day, { recursive: true, force: true });
    const lockDir = join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks');
    mkdirSync(lockDir, { recursive: true, mode: 0o700 });
    const lockKey = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lease = acquireFileLockSync(join(lockDir, lockKey));
    try {
      const blocked = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
      expect(blocked).toBeUndefined();
      expect(existsSync(basePath)).toBe(false);
      expect(existsSync(`${basePath}-2`)).toBe(false);
    } finally {
      lease.release();
    }
    const afterRelease = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(afterRelease).toBe(basePath);
    expect(existsSync(`${basePath}-2`)).toBe(false);
    const secondAfterRelease = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
    expect(secondAfterRelease).toBe(basePath);
    expect(existsSync(`${basePath}-2`)).toBe(false);
  });

  it('uses O_EXCL on first meta.json write when a newly created dir is swapped before open', () => {
    const root = bot.defaultOncall!.traceDir!;
    const day = join(root, '2026-12-07');
    const baseName = '20261207-080910-业务-Ops-abcdefgh';
    const basePath = join(day, baseName);
    const makeMeta = (override: Partial<OncallTraceMeta>): OncallTraceMeta => ({
      schemaVersion: 1,
      sessionId: session.sessionId,
      larkAppId: bot.larkAppId,
      cliId: bot.cliId,
      chatId: session.chatId,
      createdAt: start.toISOString(),
      updatedAt: start.toISOString(),
      closedAt: null,
      status: 'active',
      turnCount: 0,
      recordedTurnIds: [],
      loadedSkills: [],
      ...override,
    });

    // Scenario A: swapped to a regular directory with foreign meta.json -> untouched, allocate -2
    const foreignDir = join(dir, 'swapped-foreign');
    mkdirSync(foreignDir, { recursive: true, mode: 0o700 });
    const foreignRaw = JSON.stringify(makeMeta({ sessionId: 'abcdefgh-other-session' }));
    writeFileSync(join(foreignDir, 'meta.json'), foreignRaw);
    let swappedForeign = 0;
    __testOnly_setBeforeOpenCreatedSessionTraceDir(candidate => {
      if (candidate === basePath && swappedForeign === 0) {
        swappedForeign++;
        rmSync(basePath, { recursive: true, force: true });
        renameSync(foreignDir, basePath);
      }
    });
    try {
      const allocated = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
      expect(swappedForeign).toBe(1);
      expect(allocated).toBe(`${basePath}-2`);
      expect(readFileSync(join(basePath, 'meta.json'), 'utf8')).toBe(foreignRaw);
      expect(readMeta(allocated!).sessionId).toBe(session.sessionId);
    } finally {
      __testOnly_setBeforeOpenCreatedSessionTraceDir(undefined);
    }

    // Scenario A2: swapped to a regular directory whose meta.json is a symlink -> target untouched, allocate -2
    rmSync(day, { recursive: true, force: true });
    const symlinkDir = join(dir, 'swapped-symlink-meta');
    const outsideTarget = join(dir, 'outside-meta-target.json');
    mkdirSync(symlinkDir, { recursive: true, mode: 0o700 });
    writeFileSync(outsideTarget, 'outside-untouched');
    symlinkSync(outsideTarget, join(symlinkDir, 'meta.json'));
    let swappedSymlink = 0;
    __testOnly_setBeforeOpenCreatedSessionTraceDir(candidate => {
      if (candidate === basePath && swappedSymlink === 0) {
        swappedSymlink++;
        rmSync(basePath, { recursive: true, force: true });
        renameSync(symlinkDir, basePath);
      }
    });
    try {
      const allocated = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'm', now: start });
      expect(swappedSymlink).toBe(1);
      expect(allocated).toBe(`${basePath}-2`);
      expect(readFileSync(outsideTarget, 'utf8')).toBe('outside-untouched');
      expect(readMeta(allocated!).sessionId).toBe(session.sessionId);
    } finally {
      __testOnly_setBeforeOpenCreatedSessionTraceDir(undefined);
    }

    // Scenario B: swapped to a regular directory with same-identity valid meta.json -> reuse basePath & refresh
    rmSync(day, { recursive: true, force: true });
    const ownDir = join(dir, 'swapped-own');
    mkdirSync(ownDir, { recursive: true, mode: 0o700 });
    const earlier = new Date(start.getTime() - 60_000).toISOString();
    writeFileSync(join(ownDir, 'meta.json'), JSON.stringify(makeMeta({
      model: 'old-model',
      updatedAt: earlier,
      turnCount: 3,
      recordedTurnIds: ['["turn-1",1]'],
    })));
    let swappedOwn = 0;
    __testOnly_setBeforeOpenCreatedSessionTraceDir(candidate => {
      if (candidate === basePath && swappedOwn === 0) {
        swappedOwn++;
        rmSync(basePath, { recursive: true, force: true });
        renameSync(ownDir, basePath);
      }
    });
    try {
      const reused = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, model: 'refreshed-model', now: start });
      expect(swappedOwn).toBe(1);
      expect(reused).toBe(basePath);
      expect(existsSync(`${basePath}-2`)).toBe(false);
      const refreshed = readMeta(basePath);
      expect(refreshed.turnCount).toBe(3);
      expect(refreshed.recordedTurnIds).toEqual(['["turn-1",1]']);
      expect(refreshed.model).toBe('refreshed-model');
      expect(refreshed.updatedAt).toBe(start.toISOString());
    } finally {
      __testOnly_setBeforeOpenCreatedSessionTraceDir(undefined);
    }
  });

  it('claims the owned directory when an in-process queued write exists but the OS lock is free', async () => {
    // Reproduces the rollback / forked-session overlap: the live session already
    // allocated its directory and wrote meta.json, then a session-store failure
    // rolled oncallTraceDir back while a queued settlement is still in flight.
    // A fresh session object with the same id but no directory must claim the
    // owned dir instead of being rejected by the in-process queued-write map.
    const root = bot.defaultOncall!.traceDir!;
    const basePath = join(root, '2026-12-07', '20261207-080910-业务-Ops-abcdefgh');
    const live = { ...session };
    const first = ensureSessionOncallTraceDir({ bot, session: live, protection, model: 'm', now: start });
    expect(first).toBe(basePath);
    live.oncallTraceDir = first;

    // Fire without awaiting: withQueuedTraceLock inserts the map entry on its
    // synchronous prefix, before its async IIFE opens the OS lock file.
    const queued = recordOncallTraceTurn({
      bot, session: { ...live }, protection, now: start,
      turn: { turnId: 'map-window-1', dispatchAttempt: 1, senderOpenId: 'ou_sender', status: 'completed' },
    }).catch(() => {});

    const stale = { ...session };
    const inWindow = ensureSessionOncallTraceDir({ bot, session: stale, protection, model: 'm', now: start });
    expect(inWindow).toBe(basePath);
    expect(existsSync(`${basePath}-2`)).toBe(false);
    expect(readMeta(basePath).sessionId).toBe(session.sessionId);

    await queued;
  });

  it('restores owner-only permissions on the first meta write under a restrictive umask', () => {
    const previousUmask = process.umask();
    __testOnly_setBeforeOpenCreatedSessionTraceDir(() => { process.umask(0o777); });
    try {
      const allocated = ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, now: start });
      expect(allocated).toBeDefined();
      expect(statSync(join(allocated!, 'meta.json')).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
      __testOnly_setBeforeOpenCreatedSessionTraceDir(undefined);
    }
  });

  it('canonicalizes an existing directory and only creates a missing path when requested', () => {
    const root = bot.defaultOncall!.traceDir!;
    const alias = join(dir, 'alias');
    symlinkSync(root, alias);
    expect(validateOncallTraceDir(alias + '/')).toEqual({ ok: true, resolvedPath: root });
    const missing = join(alias, 'parent', 'new');
    expect(validateOncallTraceDir(missing, { createIfMissing: false })).toEqual({ ok: false, error: 'traceDir_not_found' });
    expect(existsSync(missing)).toBe(false);
    expect(validateOncallTraceDir(missing, { createIfMissing: true })).toEqual({
      ok: true, resolvedPath: join(root, 'parent', 'new'),
    });
    expect(statSync(missing).mode & 0o777).toBe(0o700);
    expect(statSync(dirname(missing)).mode & 0o777).toBe(0o700);
    expect(validateOncallTraceDir('~/')).toEqual({ ok: true, resolvedPath: realpathSync(homedir()) });
  });

  it('rejects unsafe paths, including symlinks into .git and dangling ancestors', () => {
    const git = join(dir, '.git');
    const file = join(dir, 'file');
    const link = join(dir, 'linked-file');
    const gitLink = join(dir, 'linked-git');
    const dangling = join(dir, 'dangling');
    mkdirSync(git);
    writeFileSync(file, '');
    symlinkSync(file, link);
    symlinkSync(git, gitLink);
    symlinkSync(join(dir, 'gone'), dangling);
    symlinkSync('/', join(dir, 'linked-root'));
    const rootEscape = join(dir, ...dir.split(sep).filter(Boolean).map(() => '..'));
    expect(rootEscape).toBe(parse(dir).root);
    for (const path of [
      'relative', '/', rootEscape, dir + '/bad\0path', git, join(git, 'logs'), file,
      link, join(link, 'new'), gitLink, join(gitLink, 'new'), dangling, join(dangling, 'new'),
      join(dir, 'linked-root'),
    ]) {
      expect(validateOncallTraceDir(path, { createIfMissing: true }).ok, path).toBe(false);
    }
  });

  it('enables only currently bound groups of an enabled and configured bot', () => {
    expect(isOncallTraceEligible(bot, session)).toBe(true);
    expect(isOncallTraceEligible(bot, { ...session, chatType: 'p2p' })).toBe(false);
    expect(isOncallTraceEligible(bot, { ...session, chatId: 'oc_other' })).toBe(false);
    expect(isOncallTraceEligible({ ...bot, larkAppId: 'cli_other' }, session)).toBe(false);
    const defaultOncall = bot.defaultOncall!;
    expect(isOncallTraceEligible({ ...bot, defaultOncall: { ...defaultOncall, enabled: false } }, session)).toBe(false);
    expect(isOncallTraceEligible({ ...bot, defaultOncall: { ...defaultOncall, traceDir: ' ' } }, session)).toBe(false);
    expect(ensureSessionOncallTraceDir({ bot, session: { ...session, chatType: 'p2p' }, protection })).toBeUndefined();
  });
});

describe('ordinary group trace recording', () => {
  beforeEach(() => {
    bot.defaultOncall = { enabled: false, since: 1, workingDir: '', traceDir: join(dir, 'trace'),
      traceGroupNameRegexEnabled: true, traceGroupNameRegex: DEFAULT_TRACE_GROUP_NAME_REGEX };
    session.chatId = 'oc_unbound';
    session.chatDisplayName = '服务告警';
  });

  it('keeps simultaneous alerts in separate thread archives, then lists, reads and expires them', async () => {
    const other = { ...session, sessionId: 'second01-alert', rootMessageId: 'om_second' };
    const paths = [prepare(session), prepare(other)];
    expect(paths[0]).not.toEqual(paths[1]);
    await Promise.all([record('om_first'), record('om_second', 1, other)]);
    const rows = [session, other];
    for (const [index, row] of rows.entries()) {
      expect(readMeta(paths[index])).toMatchObject({ sessionId: row.sessionId, rootMessageId: row.rootMessageId,
        chatName: '服务告警', turnCount: 1 });
      expect(readEvents(paths[index])).toMatchObject([{ turnId: row.rootMessageId }]);
      expect(await readOncallTraces(bot, rows, protection, row.sessionId)).toMatchObject({ row: { sessionId: row.sessionId } });
    }
    expect(await readOncallTraces(bot, rows, protection)).toMatchObject({ rows: expect.arrayContaining(
      rows.map(row => expect.objectContaining({ sessionId: row.sessionId }))) });
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    const closed = { ...session, status: 'closed' as const, closedAt: later.toISOString() };
    bot.defaultOncall!.traceRetentionDays = 7;
    await expireOncallTraces(bot, [closed, other], () => closed, later.getTime() + 8 * 86400000);
    expect(existsSync(join(paths[0], 'events.jsonl'))).toBe(false);
    expect(readMeta(paths[0]).expired).toBe(true);
    expect(readEvents(paths[1])).toHaveLength(1);
  });

  it.each([['服务值班', DEFAULT_TRACE_GROUP_NAME_REGEX], ['Core P0', DEFAULT_TRACE_GROUP_NAME_REGEX],
    ['Ops-42', '^ops-\\d+$']])('records %s without an Oncall binding', (name, pattern) => {
    bot.defaultOncall!.traceGroupNameRegex = pattern;
    session.chatDisplayName = name;
    expect(readMeta(prepare()).chatName).toBe(name);
  });

  it('never uses a message title, private display name or unsafe pattern to allocate a directory', () => {
    session.title = 'P0 告警';
    for (const patch of [{ chatDisplayName: '日常讨论' }, { chatDisplayName: undefined }, { chatType: 'p2p' }] as const) {
      expect(ensureSessionOncallTraceDir({ bot, session: { ...session, ...patch }, protection })).toBeUndefined();
    }
    for (const pattern of ['[', '(告警+)+', undefined]) {
      bot.defaultOncall!.traceGroupNameRegex = pattern;
      expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
    }
    expect(readdirSync(join(dir, 'trace'))).toEqual([]);
  });

  it('keeps a retained rule inactive while its switch is off: no admission, directory or hint', () => {
    bot.defaultOncall!.traceGroupNameRegexEnabled = false;
    // The pattern is still stored (stop-recording keeps it), but the switch is
    // the admission gate; dropping it would record a group the user turned off.
    expect(isOncallTraceEligible(bot, session)).toBe(false);
    expect(oncallReportHint(bot, session.chatId, 'group', false, session.chatDisplayName)).toBe('');
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
    expect(readdirSync(join(dir, 'trace'))).toEqual([]);
  });

  it('leaves legacy unbound groups excluded and keeps bound groups eligible despite a broken filter', () => {
    bot.defaultOncall = { enabled: true, workingDir: join(dir, 'project'), since: 1, traceDir: join(dir, 'trace') };
    expect(isOncallTraceEligible(bot, session)).toBe(false);
    bot.defaultOncall.traceGroupNameRegexEnabled = true;
    bot.defaultOncall.traceGroupNameRegex = '[';
    expect(isOncallTraceEligible(bot, { ...session, chatId: 'oc_traced' })).toBe(true);
    expect(isOncallTraceEligible(bot, session)).toBe(false);
    bot.defaultOncall.traceGroupNameRegex = '告警';
    expect(isOncallTraceEligible(bot, session)).toBe(true);
  });

  it('shares cold lookups by app and chat, prefers the durable name and ignores stale cache entries', async () => {
    const app = bot.larkAppId;
    const chatId = 'oc_cold';
    const target = { chatId, chatType: 'group' as const };
    const request = vi.spyOn(getBotClient(app), 'request').mockResolvedValue({
      code: 0, data: { name: '  服务告警  ', group_message_type: 'thread' },
    });
    expect(isOncallTraceEligible(bot, target)).toBe(false);
    const lookups = await Promise.all([getChatNameAndMode(app, chatId), getChatNameAndMode(app, chatId)]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(lookups).toEqual(Array(2).fill({ name: '服务告警', mode: 'topic' }));
    expect(getCachedChatName('another_app', chatId)).toBeUndefined();
    expect(isOncallTraceEligible(bot, target)).toBe(true);
    expect(isOncallTraceEligible(bot, { ...target, chatDisplayName: '日常' })).toBe(false);
    expect(oncallReportHint(bot, chatId, 'group')).toBeTruthy();
    session.chatId = chatId;
    session.chatDisplayName = undefined;
    expect(readMeta(prepare()).chatName).toBe('服务告警');
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6 * 60_000);
    expect(isOncallTraceEligible(bot, target)).toBe(false);
    expect(isOncallTraceEligible(bot, session)).toBe(true);
    expect(oncallReportHint(bot, chatId, 'group', true, '服务告警')).toBeTruthy();
    await getChatNameAndMode(app, chatId);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('supports traceScope all_chats, traceIncludePrivate opt-in, traceMode tagging and p2p followup exclusion', async () => {
    const p2p = { ...session, sessionId: 'p2p-session-1', chatId: 'oc_dm_user1', chatType: 'p2p' as const, scope: 'chat' as const, chatDisplayName: 'Alice Wang', title: 'Private secret question' };
    const casual = { ...session, sessionId: 'group-casual-1', chatId: 'oc_casual', chatType: 'group' as const, chatDisplayName: 'Lunch' };

    // oncall_only ignores traceIncludePrivate and unbound groups.
    bot.defaultOncall = { enabled: true, workingDir: join(dir, 'project'), since: 1, traceDir: join(dir, 'trace'), traceScope: 'oncall_only', traceIncludePrivate: true };
    expect(isOncallTraceEligible(bot, casual)).toBe(false);
    expect(isOncallTraceEligible(bot, p2p)).toBe(false);
    expect(isOncallTraceEligible(bot, { ...casual, chatId: 'oc_traced' })).toBe(true);
    const oncallPath = prepare({ ...casual, sessionId: 'oncall-1', chatId: 'oc_traced' });
    expect(readMeta(oncallPath)).toMatchObject({ traceMode: 'oncall', chatType: 'group' });

    // group_regex + traceIncludePrivate allows p2p and matching groups only.
    bot.defaultOncall = { enabled: false, workingDir: '', since: 1, traceDir: join(dir, 'trace'), traceScope: 'group_regex', traceGroupNameRegex: '^ops', traceIncludePrivate: true, traceChatFollowup: { enabled: true, delayHours: 1, maxMessages: 10, maxBytes: 4096 } };
    expect(isOncallTraceEligible(bot, casual)).toBe(false);
    expect(isOncallTraceEligible(bot, p2p)).toBe(true);
    expect(isOncallTraceEligible(bot, { ...p2p, chatType: 'p2p' })).toBe(true);
    const p2pPath = prepare(p2p);
    // p2p folder name must not embed real user name or private prompt title.
    expect(basename(p2pPath)).not.toContain('Alice');
    expect(basename(p2pPath)).not.toContain('Private');
    expect(readMeta(p2pPath)).toMatchObject({ traceMode: 'general', chatType: 'p2p' });
    const later = new Date(start.getTime() + 60_000);
    await recordOncallTraceClosed({
      bot, session: { ...p2p, oncallTraceDir: p2pPath, status: 'closed', closedAt: later.toISOString(), lastTurn: { outcome: 'delivered', at: later.getTime(), deliveredAt: later.getTime() } as any },
      reason: 'closed', now: later,
    });
    expect(readMeta(p2pPath)).toMatchObject({ status: 'closed' });
    expect(readMeta(p2pPath).chatFollowup).toBeUndefined();

    // all_chats admits all groups and p2p only when traceIncludePrivate is true.
    bot.defaultOncall = { enabled: false, workingDir: '', since: 1, traceDir: join(dir, 'trace'), traceScope: 'all_chats', traceIncludePrivate: false };
    expect(isOncallTraceEligible(bot, casual)).toBe(true);
    expect(isOncallTraceEligible(bot, p2p)).toBe(false);
    const casualPath = prepare(casual);
    expect(readMeta(casualPath)).toMatchObject({ traceMode: 'general', chatType: 'group' });
    // Protected results stay fail-closed.
    writeFileSync(join(casualPath, 'meta.json'), JSON.stringify({
      ...readMeta(casualPath), loadedSkills: [{ name: 'triage', path: '/secret/triage/SKILL.md', sha256: 'a'.repeat(64) }],
    }));
    const listed = await readOncallTraces(bot, [
      { ...p2p, oncallTraceDir: p2pPath, oncallTraceRoot: join(dir, 'trace'), status: 'closed', closedAt: later.toISOString() },
      { ...casual, oncallTraceDir: casualPath, oncallTraceRoot: join(dir, 'trace') },
      { ...casual, sessionId: 'oncall-1', chatId: 'oc_traced', oncallTraceDir: oncallPath, oncallTraceRoot: join(dir, 'trace') },
    ], protection);
    expect(listed && 'rows' in listed).toBe(true);
    if (listed && 'rows' in listed) {
      expect(listed.rows.find(r => r.sessionId === p2p.sessionId)).toMatchObject({ traceMode: 'general', chatType: 'p2p', status: 'closed' });
      expect(listed.rows.find(r => r.sessionId === casual.sessionId)).toMatchObject({ traceMode: 'general', chatType: 'group', status: 'active', skills: ['triage'] });
      expect(listed.rows.find(r => r.sessionId === 'oncall-1')).toMatchObject({ traceMode: 'oncall', chatType: 'group', status: 'active' });
    }
    const restricted = await readOncallTraces(bot, [{ ...casual, oncallTraceDir: casualPath, oncallTraceRoot: join(dir, 'trace') }], { sessionHasProtection: () => true });
    expect(restricted && 'rows' in restricted && restricted.rows[0]?.skills).toBeUndefined();

    // Retention expires closed p2p traces as well.
    bot.defaultOncall.traceRetentionDays = 7;
    const closedP2p = { ...p2p, oncallTraceDir: p2pPath, oncallTraceRoot: join(dir, 'trace'), status: 'closed' as const, closedAt: later.toISOString() };
    await expireOncallTraces(bot, [closedP2p], () => closedP2p, later.getTime() + 8 * 86400000);
    expect(readMeta(p2pPath).expired).toBe(true);
  });

  it('keeps prompt hints scoped to bound Oncall and matching group_regex, fails closed on missing regex or invalid scope, and tags legacy unbound groups unknown', async () => {
    const traceDir = join(dir, 'trace');
    // group_regex without regex rejects p2p even when traceIncludePrivate=true.
    bot.defaultOncall = { enabled: false, workingDir: '', since: 1, traceDir, traceScope: 'group_regex', traceIncludePrivate: true };
    expect(isOncallTraceEligible(bot, { chatId: 'oc_dm', chatType: 'p2p' })).toBe(false);
    expect(shouldResolveGroupChatNameForTrace(bot, 'oc_any', 'group')).toBe(false);

    // Invalid traceScope mixed with legacy regex flag fails closed for ordinary groups and p2p.
    bot.defaultOncall = {
      enabled: true, workingDir: join(dir, 'project'), since: 1, traceDir,
      traceScope: 'invalid' as any, traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^ops', traceIncludePrivate: true,
    };
    expect(isOncallTraceEligible(bot, { chatId: 'oc_ops', chatType: 'group', chatDisplayName: 'ops-1' })).toBe(false);
    expect(isOncallTraceEligible(bot, { chatId: 'oc_dm', chatType: 'p2p' })).toBe(false);
    expect(isOncallTraceEligible(bot, { chatId: 'oc_traced', chatType: 'group' })).toBe(true);

    // all_chats records unbound groups silently without Oncall prompt injection.
    bot.defaultOncall = {
      enabled: true, workingDir: join(dir, 'project'), since: 1, traceDir,
      traceScope: 'all_chats', traceGroupNameRegex: '^ops', traceIncludePrivate: true,
    };
    expect(isOncallTraceEligible(bot, { chatId: 'oc_casual', chatType: 'group', chatDisplayName: 'ops-chat' })).toBe(true);
    expect(isOncallPromptEligible(bot, { chatId: 'oc_casual', chatType: 'group', chatDisplayName: 'ops-chat' })).toBe(false);
    expect(isOncallPromptEligible(bot, { chatId: 'oc_dm', chatType: 'p2p' })).toBe(false);
    expect(isOncallPromptEligible(bot, { chatId: 'oc_traced', chatType: 'group' })).toBe(true);

    // group_regex without legacy boolean still requests cold group-name lookup and injects hint on match.
    bot.defaultOncall = { enabled: false, workingDir: '', since: 1, traceDir, traceScope: 'group_regex', traceGroupNameRegex: '^ops' };
    expect(shouldResolveGroupChatNameForTrace(bot, 'oc_cold_ops', 'group')).toBe(true);
    expect(isOncallPromptEligible(bot, { chatId: 'oc_cold_ops', chatType: 'group', chatDisplayName: 'ops-prod' })).toBe(true);
    expect(isOncallPromptEligible(bot, { chatId: 'oc_cold_other', chatType: 'group', chatDisplayName: 'lunch' })).toBe(false);

    // Legacy trace without traceMode: unbound group -> unknown, bound group -> oncall, p2p -> general.
    bot.defaultOncall = { enabled: true, workingDir: join(dir, 'project'), since: 1, traceDir, traceScope: 'all_chats', traceIncludePrivate: true };
    const legacyGroup = { ...session, sessionId: 'legacy-grp', chatId: 'oc_unbound_legacy', chatType: 'group' as const };
    const legacyGroupPath = prepare(legacyGroup);
    const legacyMeta = readMeta(legacyGroupPath);
    delete (legacyMeta as any).traceMode;
    delete (legacyMeta as any).chatType;
    writeFileSync(join(legacyGroupPath, 'meta.json'), JSON.stringify(legacyMeta));
    const listed = await readOncallTraces(bot, [
      { ...legacyGroup, oncallTraceDir: legacyGroupPath, oncallTraceRoot: traceDir },
    ], protection);
    expect(listed && 'rows' in listed && listed.rows[0]?.traceMode).toBe('unknown');
  });
});

describe('Oncall session trace files', () => {
  it('lists 100 sessions with 100 turns each without exposing messages or falling back to prompt titles', async () => {
    const path = prepare();
    const meta = readMeta(path);
    const rows = Array.from({ length: 100 }, (_, n) => {
      const sessionId = 'stored-' + n;
      const oncallTraceDir = path + '-' + n;
      mkdirSync(oncallTraceDir);
      writeFileSync(join(oncallTraceDir, 'meta.json'), JSON.stringify({ ...meta, sessionId, turnCount: 100 }));
      const events = Array.from({ length: 100 }, (_, i) => JSON.stringify({
        type: 'turn', at: new Date(start.getTime() + i * 1000).toISOString(), turnId: 'turn-' + i, status: 'success',
        conversationDelta: { messages: [{ role: 'user', text: sessionId + ' question ' + i }, { role: 'agent', text: 'reply ' + i }] },
      }));
      writeFileSync(join(oncallTraceDir, 'events.jsonl'), events.join('\n') + '\n');
      return { ...session, sessionId, oncallTraceDir };
    });
    const listing = await readOncallTraces(bot, rows, protection);
    if (!listing || !('rows' in listing)) throw new Error('missing session list');
    expect(listing.rows).toHaveLength(100);
    expect(new Set(listing.rows.map(row => row.sessionId)).size).toBe(100);
    expect(listing.rows.find(row => row.sessionId === 'stored-5')).toMatchObject({
      turnCount: 100, chatName: session.chatDisplayName, createdAt: session.createdAt, restricted: false,
    });
    expect(JSON.stringify(listing)).not.toMatch(/question|reply |First message/);
    const detail = await readOncallTraces(bot, rows, protection, 'stored-5');
    expect(detail).toMatchObject({ row: { turnCount: 100 }, path: rows[5].oncallTraceDir, cli: bot.cliId });
    expect(JSON.stringify(detail)).not.toMatch(/question|reply |First message/);
  });

  it('shows explicit topic metadata, sanitizes saved Git origins and only returns Skill version labels', async () => {
    session.model = 'model-fixture';
    const path = prepare();
    const named = { ...session, title: 'Service reliability', titleSource: 'dashboard' as const };
    appendTranscript([user('private question'), ...claudeTool('run', { command: 'private command' }, 'private output')]);
    await record('om_env');
    await vi.waitFor(() => expect(readMeta(path).startVersions).toBeDefined());
    const head = 'a'.repeat(40);
    const hash = 'b'.repeat(64);
    const bytes = JSON.stringify({
      schemaVersion: 1,
      repos: [{ root: '/repo', remote: 'https://user:token@example.org/repo.git?key=private', branch: 'main', head, dirty: true }],
      skills: [{ name: 'deploy', dirSha256: hash, snapshot: 'private snapshot' }],
      userSkills: [{ name: 'build', fileSha256: hash, path: '/private/skill' }],
    });
    const versionsFile = 'versions/' + createHash('sha256').update(bytes).digest('hex').slice(0, 32) + '.json';
    writeFileSync(join(path, versionsFile), bytes);
    writeFileSync(join(path, 'meta.json'), JSON.stringify({
      ...readMeta(path), startVersions: { at: start.toISOString(), versionsFile },
    }));
    const listing = await readOncallTraces(bot, [named], protection);
    expect(listing).toMatchObject({ rows: [{ topic: named.title, turnCount: 1 }] });
    expect(listing && 'bytes' in listing && listing.rows[0].bytes).toBeGreaterThan(statSync(join(path, 'events.jsonl')).size);
    const detail = await readOncallTraces(bot, [named], protection, session.sessionId);
    expect(detail).toMatchObject({
      row: { topic: named.title }, partial: false, path, model: 'model-fixture', workingDir: session.workingDir,
      repos: [{ remote: 'https://example.org/repo.git', head, branch: 'main', dirty: true }],
      skills: [{ name: 'deploy', hash }], userSkills: [{ name: 'build', hash }],
    });
    expect(JSON.stringify([listing, detail])).not.toMatch(/private (question|command|output|snapshot)|private\/skill|user:token|om_env/);
    const protectedStore = { sessionHasProtection: () => true };
    expect(await readOncallTraces(bot, [named], protectedStore, session.sessionId)).toBeUndefined();
    const restricted = await readOncallTraces(bot, [named], protectedStore);
    expect(restricted).toMatchObject({ rows: [{ restricted: true }] });
    expect(JSON.stringify(restricted)).not.toContain(named.title);
    expect(await readOncallTraces(bot, [{ ...named, chatId: 'other' }], protection, session.sessionId)).toBeUndefined();
    const leaf = join(path, versionsFile);
    renameSync(leaf, join(dir, 'outside'));
    symlinkSync(join(dir, 'outside'), leaf);
    expect(await readOncallTraces(bot, [named], protection, session.sessionId)).toMatchObject({ partial: true, repos: [] });
  });

  it('expires replay evidence and tool indexes while preserving unrelated files with matching names', async () => {
    const path = prepare();
    const changes = JSON.stringify({ schemaVersion: 1, untracked: [], diff: 'patch' }) + '\n';
    const index = JSON.stringify({ schemaVersion: 1, turnId: 'turn', toolFiles: [] });
    const hash = (s: string) => createHash('sha256').update(s).digest('hex');
    const invocation = encodeBytedcliTrace({
      schemaVersion: 1, startedAt: start.toISOString(), finishedAt: later.toISOString(), args: ['status'],
      stdout: { omitted: 'terminal' }, stderr: { text: '' }, exitCode: 0, signal: null, truncated: false,
    }, { turnId: 'turn' });
    const evidence = [
      ['changes', hash(changes) + '.json', changes],
      ['tools', 'turn-index-' + hash(index).slice(0, 32) + '.json', index + '\n'],
      ['bytedcli', 'a'.repeat(32) + '-12345678-0000-4000-8000-000000000000.json', invocation],
    ] as const;
    for (const [group, name, content] of evidence) {
      mkdirSync(join(path, group), { recursive: true });
      writeFileSync(join(path, group, name), content);
      writeFileSync(join(path, group, '0' + name.slice(1)), '{}');
    }
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    const closed = { ...session, status: 'closed' as const, closedAt: later.toISOString() };
    bot.defaultOncall!.traceRetentionDays = 7;
    await expireOncallTraces(bot, [closed], () => closed, later.getTime() + 8 * 86400000);
    for (const [group, name] of evidence) {
      expect(existsSync(join(path, group, name))).toBe(false);
      expect(readFileSync(join(path, group, '0' + name.slice(1)), 'utf8')).toBe('{}');
    }
  });

  it('expires only opted-in closed content, preserves the resume checkpoint and refuses a concurrent reopen', async () => {
    const path = prepare();
    appendTranscript([user('First turn')]);
    await record('om_old');
    const before = readMeta(path);
    const offset = statSync(join(path, 'events.jsonl')).size;
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    const event = readFileSync(join(path, 'events.jsonl')).subarray(offset);
    writeFileSync(join(path, 'meta.json'), JSON.stringify({
      ...before, pendingAppend: { progress: readMeta(path), offset, bytes: event.length, sha256: createHash('sha256').update(event).digest('hex') },
    }));
    const closed = { ...session, status: 'closed' as const, closedAt: later.toISOString() };
    const events = join(path, 'events.jsonl');
    const now = later.getTime() + 8 * 86400000;
    await expireOncallTraces(bot, [closed], () => closed, now);
    expect(existsSync(events)).toBe(true);
    bot.defaultOncall!.traceRetentionDays = 7;
    await expireOncallTraces(bot, [closed], () => session, now);
    await expireOncallTraces(bot, [closed], () => closed, later.getTime());
    expect(existsSync(events)).toBe(true);
    writeFileSync(join(path, 'inputs', 'notes.json'), '{"note":"keep"}');
    await expireOncallTraces(bot, [closed], () => closed, now);
    expect(existsSync(events)).toBe(false);
    expect(existsSync(join(path, 'inputs', 'om_old.json'))).toBe(false);
    expect(readFileSync(join(path, 'inputs', 'notes.json'), 'utf8')).toContain('keep');
    expect(await readOncallTraces(bot, [closed], protection)).toMatchObject({ rows: [] });
    expect(prepare()).toBe(path);
    writeFileSync(transcript, JSON.stringify(user('Earlier')) + '\n' + readFileSync(transcript, 'utf8'));
    appendTranscript([user('Second turn', later)]);
    await record('om_new');
    expect(readFileSync(events, 'utf8')).not.toContain('First turn');
    expect(await readOncallTraces(bot, [session], protection)).toMatchObject({ rows: [{ turnCount: 1, restricted: false }] });
  });

  it.each(['unchanged prefix', 'prefix drift'])('round7 keeps expired conversation out of memory after real retention and resume: %s', async (scenario) => {
    const path = prepare();
    appendTranscript([user('Fictional ignored earlier turn')]);
    await record('om_old');
    const eventsPath = join(path, 'events.jsonl');
    const old = parseMemoryTraceTurns(readFileSync(eventsPath, 'utf8')).turns[0]!.cursor;
    const dataDir = join(dir, 'sessions'); const stateDir = join(dir, 'memory-state');
    mkdirSync(dataDir, { recursive: true });
    const opts = { homeDir: dir, dataDir, stateDir, loadedBotsConfigPath: join(dir, 'bots.json'),
      now: () => new Date(2026, 11, 18) };
    await enableBotMemory(bot.larkAppId, {}, opts);
    writeMemoryProgress(stateDir, bot.larkAppId, { version: 1, sessions: { [session.sessionId]: { cursor: old,
      history: [{ from: null, to: old, kind: 'ignored' }] } } });
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    const closed = { ...session, status: 'closed' as const, closedAt: later.toISOString() };
    bot.defaultOncall!.traceRetentionDays = 7;
    await expireOncallTraces(bot, [closed], () => closed, later.getTime() + 8 * 86400000);
    expect(existsSync(eventsPath)).toBe(false);
    expect(readMeta(path)).toMatchObject({ expired: true, retentionBoundary: true, turnCount: 0 });
    await getBotMemoryOverview(bot.larkAppId, opts);
    expect(readMemoryProgress(stateDir, bot.larkAppId).sessions[session.sessionId]).toBeUndefined();
    expect(prepare()).toBe(path);
    if (scenario === 'prefix drift') {
      // Prefix drift causes the writer to establish a fresh checkpoint, not replay old messages.
      writeFileSync(transcript, JSON.stringify(user('Fictional earlier prefix')) + '\n' + readFileSync(transcript, 'utf8'));
      appendTranscript([user('Fictional checkpoint', later)]);
      await record('om_checkpoint');
    }
    appendTranscript([user('Fictional genuinely new turn', later)]);
    await record('om_new');
    const newEvents = readFileSync(eventsPath, 'utf8');
    expect(newEvents).not.toContain('Fictional ignored earlier turn');
    let prompt = '';
    await compileBotMemory(bot.larkAppId, { ...opts, analyzerFactory: () => ({ async analyze(_system, input) {
      prompt = input;
      return JSON.stringify({ operations: [], consumedInbox: [], consumedTraces: [], skippedTraces: [session.sessionId] });
    } }) });
    expect(prompt).toContain('Fictional genuinely new turn');
    expect(prompt).not.toContain('Fictional ignored earlier turn');
  });

  it('creates private files, snapshots scoped skills, and reuses the persisted directory on a later date', async () => {
    const projectSkill = join(session.workingDir!, '.agents', 'skills', 'project');
    const boundSkill = join(dir, 'linked-skills', 'bound');
    const explicitSkill = join(homedir(), '.agents', 'skills', basename(dir) + '-explicit');
    const unusedSkill = join(homedir(), '.agents', 'skills', basename(dir) + '-unused');
    const text = '---\nname: example\n---\nSkill fixture.\n';
    try {
      for (const [folder, name] of [[projectSkill, 'project'], [boundSkill, 'bound'], [explicitSkill, 'explicit'], [unusedSkill, 'unused']]) {
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'SKILL.md'), text.replace('example', name));
      }
      bot.oncallSelfImprovement = {
        enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: false,
        skillPaths: [join(projectSkill, 'SKILL.md'), join(boundSkill, 'SKILL.md'), join(dir, 'missing', 'SKILL.md')],
      };
      bot.skills = { include: ['skill:explicit'] };

      const path = prepare();
      expect(path).toBe(join(bot.defaultOncall!.traceDir!, '2026-12-07', '20261207-080910-业务-Ops-abcdefgh'));
      expect(statSync(path).mode & 0o777).toBe(0o700);
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
      expect(statSync(join(path, 'meta.json')).mode & 0o777).toBe(0o600);
      const hash = (name: string) => createHash('sha256').update(text.replace('example', name)).digest('hex');
      expect(readMeta(path)).toMatchObject({
        schemaVersion: 1, sessionId: session.sessionId, chatId: session.chatId, larkAppId: bot.larkAppId,
        chatName: session.chatDisplayName, rootMessageId: 'om_first', scope: 'thread', workingDir: session.workingDir,
        cliId: 'claude-code', model: 'model-fixture', status: 'active', createdAt: start.toISOString(),
        updatedAt: start.toISOString(), closedAt: null, turnCount: 0, recordedTurnIds: [],
        loadedSkills: expect.arrayContaining([
          { name: 'project', path: join(projectSkill, 'SKILL.md'), sha256: hash('project') },
          { name: 'bound', path: join(boundSkill, 'SKILL.md'), sha256: hash('bound') },
          { name: 'explicit', path: realpathSync(join(explicitSkill, 'SKILL.md')), sha256: hash('explicit') },
        ]),
      });
      expect(readMeta(path).loadedSkills).toHaveLength(3);
      const restored = { ...session, chatDisplayName: 'Renamed chat' };
      writeFileSync(join(projectSkill, 'SKILL.md'), text.replace('example', 'updated'));
      expect(ensureSessionOncallTraceDir({ bot, session: restored, protection, now: later })).toBe(path);
      expect(readMeta(path).loadedSkills).toContainEqual({
        name: 'updated', path: join(projectSkill, 'SKILL.md'), sha256: hash('updated'),
      });
    } finally {
      rmSync(explicitSkill, { recursive: true, force: true });
      rmSync(unusedSkill, { recursive: true, force: true });
    }
  });

  it('writes only new structured messages, scrubs secrets, and deduplicates with the dispatch attempt', async () => {
    const path = prepare();
    appendTranscript([
      user('first request token=sk-1234567890abcdef'),
      {
        type: 'assistant', timestamp: start.toISOString(), message: { role: 'assistant', content: [
          { type: 'tool_use', id: 'tool1', name: 'Bash', input: { command: 'echo --password synthetic-do-not-log' } },
        ] },
      },
      {
        type: 'user', timestamp: start.toISOString(), message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tool1', content: 'done' },
        ] },
      },
    ]);
    await record('om_first');
    await record('om_first', 1, { ...session });
    appendTranscript([user('follow-up request', later)]);
    await record('om_second');
    await record('om_second', 2);
    const events = readEvents(path);
    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      type: 'turn', at: later.toISOString(), turnId: 'om_first', dispatchAttempt: 1, status: 'success',
      terminalStatus: 'completed', senderOpenId: 'ou_sender',
      conversationDelta: { status: 'ok', messages: expect.arrayContaining([
        expect.objectContaining({ role: 'user', text: 'first request token=<redacted>' }),
        expect.objectContaining({ role: 'agent', event: expect.objectContaining({ kind: 'run' }) }),
      ]) },
    });
    expect(events[1]).toMatchObject({ conversationDelta: { messages: [expect.objectContaining({ text: 'follow-up request' })] } });
    expect(events[2]).toMatchObject({ turnId: 'om_second', dispatchAttempt: 2, conversationDelta: { status: 'ok', messages: [] } });
    const log = JSON.stringify(events);
    expect(log).not.toContain('1234567890abcdef');
    expect(log).not.toContain('synthetic-do-not-log');
    expect(statSync(join(path, 'events.jsonl')).mode & 0o777).toBe(0o600);
    expect(readMeta(path)).toMatchObject({ turnCount: 3, updatedAt: later.toISOString() });
    expect(readMeta(path).recordedTurnIds).toHaveLength(3);
  });

  it('does not replay earlier messages when a later identical command marks them as retries', async () => {
    const path = prepare();
    const tool = (id: string, now = start) => ({
      type: 'assistant', timestamp: now.toISOString(), message: { role: 'assistant', content: [
        { type: 'tool_use', id, name: 'Bash', input: { command: 'git status --short' } },
      ] },
    });
    const result = (id: string, now = start) => ({
      type: 'user', timestamp: now.toISOString(), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: id, content: 'done' },
      ] },
    });
    appendTranscript([user('first request'), tool('tool-one'), result('tool-one')]);
    await record('om_first_command');
    const firstDelta = readEvents(path)[0].conversationDelta as { throughOffset: number };
    appendTranscript([user('second request', later), tool('tool-two', later), result('tool-two', later)]);
    await record('om_second_command');
    const secondDelta = readEvents(path)[1].conversationDelta as {
      fromOffset: number; throughOffset: number; messages: Array<{ text?: string }>;
    };
    expect(secondDelta.fromOffset).toBe(firstDelta.throughOffset);
    expect(secondDelta.throughOffset).toBe(firstDelta.throughOffset + 2);
    expect(secondDelta.messages).toHaveLength(2);
    expect(secondDelta.messages[0]).toMatchObject({ text: 'second request' });
    expect(JSON.stringify(secondDelta.messages)).not.toContain('first request');
  });

  it.each(['session flag', 'durable protection store'])('writes only the redacted placeholder when protected by %s', async source => {
    const path = prepare();
    const secret = 'undelivered protected result';
    captureOncallTraceInput(session, 'om_protected', secret, 1);
    appendTranscript([user(secret), ...claudeTool('protected', { command: secret }, secret)]);
    if (source === 'session flag') session.protectedResults = true;
    else protection.begin({
      appId: bot.larkAppId, chatId: session.chatId, sessionId: session.sessionId,
      turnId: 'om_protected', ownerUnionId: 'on_fixture', pluginId: 'test-plugin',
    }, 'receipt_synthetic', 'a'.repeat(64));
    await record('om_protected');
    await record('om_protected');
    await record('om_protected', 2);
    const placeholder = {
      type: 'turn_redacted', at: later.toISOString(), turnId: 'om_protected', status: 'success',
      terminalStatus: 'completed', reason: 'protected_results',
    };
    expect(readEvents(path)).toEqual([placeholder, placeholder]);
    expect(existsSync(join(path, 'inputs'))).toBe(false);
    expect(existsSync(join(path, 'tools'))).toBe(false);
    expect(readFileSync(join(path, 'meta.json'), 'utf8')).not.toContain(secret);
    expect(readMeta(path).turnCount).toBe(2);
  });

  it.each(['existing meta', 'legacy empty marker', 'legacy empty marker with refresh', 'legacy gap already cleared'])('keeps failed protected checkpoints private with %s', async startingState => {
    const path = prepare();
    const privatePrompt = 'private protected prompt';
    const privateCommand = 'private protected command';
    appendTranscript([user(privatePrompt), ...claudeTool('protected-call', { command: privateCommand }, privatePrompt)]);
    const hardlink = transcript + '.protected-checkpoint-rejected';
    linkSync(transcript, hardlink);
    session.protectedResults = true;
    await record('om_protected_checkpoint_failure');
    expect(readEvents(path)).toEqual([expect.objectContaining({ type: 'turn_redacted', reason: 'protected_results' })]);
    if (startingState === 'existing meta' || startingState === 'legacy gap already cleared') {
      expect(readMeta(path)).toMatchObject({ protectedGap: true, artifactBaselineRequired: true });
      expect(readMeta(path)).not.toHaveProperty('artifactBaselineEmpty');
    } else {
      const meta = readMeta(path) as unknown as Record<string, unknown>;
      delete meta.artifactBaselineRequired;
      meta.artifactBaselineEmpty = true;
      writeFileSync(join(path, 'meta.json'), JSON.stringify(meta));
    }
    session.protectedResults = false;
    if (startingState === 'legacy empty marker with refresh') {
      expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
      expect(readMeta(path)).toMatchObject({ artifactBaselineRequired: true });
      expect(readMeta(path)).not.toHaveProperty('artifactBaselineEmpty');
    }
    unlinkSync(hardlink);
    await record('om_visible_after_protection');
    expect(readMeta(path)).toMatchObject({ artifactBaselineRequired: true });
    expect(readMeta(path)).not.toHaveProperty('protectedGap');
    if (startingState === 'legacy gap already cleared') {
      const meta = readMeta(path) as unknown as Record<string, unknown>;
      expect(meta.messageCursor).toBeDefined();
      delete meta.artifactBaselineRequired;
      meta.artifactBaselineEmpty = true;
      writeFileSync(join(path, 'meta.json'), JSON.stringify(meta));
    }
    clearOncallTraceInputs(session.sessionId);
    await record('om_restart_without_dispatch');

    const visible = readEvents(path).slice(1);
    expect(visible.map(event => event.turnId)).toEqual(['om_visible_after_protection', 'om_restart_without_dispatch']);
    for (const event of visible) {
      expect(event).toMatchObject({ type: 'turn', toolFilesTruncated: true });
      expect(event).not.toHaveProperty('inputFile');
      expect(event).not.toHaveProperty('toolFiles');
    }
    expect(existsSync(join(path, 'inputs'))).toBe(false);
    expect(existsSync(join(path, 'tools'))).toBe(false);
    expect(readMeta(path).artifactBaselineRequired).toBe(true);

    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    appendTranscript([user('verified visible prompt'), ...claudeTool('visible-call', {}, 'verified result')]);
    await record('om_after_verified_refresh');
    expect(artifact(path, 'inputs/om_after_verified_refresh.json')).toMatchObject({ text: 'verified visible prompt', source: 'transcript' });
    expect(artifact(path, 'tools/om_after_verified_refresh-001.json')).toMatchObject({ callId: 'visible-call' });
    expect(readdirSync(join(path, 'inputs'))).toEqual(['om_after_verified_refresh.json']);
    expect(readdirSync(join(path, 'tools'))).toEqual(['om_after_verified_refresh-001.json']);
    const events = JSON.stringify(readEvents(path));
    expect(events).not.toContain(privatePrompt);
    expect(events).not.toContain(privateCommand);
  });

  it('stores the complete dispatched Argos input, scrubs credentials, and retains query context', async () => {
    const path = prepare();
    const link = 'https://host/trace?logid=20261207abc&region=cn&meeting_id=123';
    const card = `Argos 告警卡片\n${'说明：会议链路细节。'.repeat(100)}\n${link}`;
    const prompt = `${card}\n${link}&token=opaque-secret&api_key=api-secret&viewToken=opaque-view&t=12345678&short=1&spare=sk-123456789abcdef\n`
      + 'Authorization: Bearer bearer-fixture Basic dXNlcjpwYXNz u-abc1234567890123 t-def1234567890123 '
      + 'BOTMUX_CUSTOM=environment-secret --api-key "quoted value" --keyword om_trace keypoint: reason';
    captureOncallTraceInput(session, 'om_card', prompt, 1);
    expect(existsSync(join(path, 'inputs'))).toBe(false);
    appendTranscript([user('This is a different transcript text')]);
    await record('om_card');
    const leaf = 'inputs/om_card.json';
    const saved = artifact(path, leaf);
    expect(saved).toMatchObject({
      schemaVersion: 1, turnId: 'om_card', dispatchAttempt: 1, senderOpenId: 'ou_sender',
      at: later.toISOString(), source: 'dispatch', truncated: false,
    });
    expect(saved.text).toBe(`${card}\n${link}&token=<redacted>&api_key=<redacted>&viewToken=<redacted>&t=<redacted>&short=1&spare=<redacted>\n`
      + 'Authorization: <redacted> <redacted> <redacted> <redacted> '
      + 'BOTMUX_CUSTOM=<redacted> --api-key "<redacted>" --keyword om_trace keypoint: reason');
    expect(readEvents(path)[0]).toMatchObject({ inputFile: leaf, skillsHash: [] });
    expect(statSync(join(path, 'inputs')).mode & 0o777).toBe(0o700);
    expect(statSync(join(path, leaf)).mode & 0o777).toBe(0o600);
  });

  it('captures an actual daemon-to-worker message without writing before settlement', async () => {
    const { sendWorkerSessionInput } = await import('../src/core/worker-pool.js');
    const path = prepare();
    const send = vi.fn(() => true);
    const ds = {
      session, larkAppId: bot.larkAppId, chatId: session.chatId, worker: { send, connected: true },
    } as unknown as DaemonSession;
    const text = 'Argos trace details '.repeat(75) + 'https://host/trace?logid=123&region=cn';
    const message = { type: 'message' as const, turnId: 'om_dispatched', dispatchAttempt: 1, content: text };
    expect(sendWorkerSessionInput(ds, message)).toBe(true);
    expect(send).toHaveBeenCalledWith(message);
    expect(existsSync(join(path, 'inputs'))).toBe(false);
    await record(message.turnId);
    expect(artifact(path, 'inputs/om_dispatched.json')).toMatchObject({ text, source: 'dispatch' });
  });

  it('does not attribute tools from pre-existing native history to a new archive', async () => {
    appendTranscript([user('prior request'), ...claudeTool('unrelated', { command: 'old' }, 'old')]);
    const path = prepare();
    appendTranscript([user('new request'), ...claudeTool('current', { command: 'new' }, 'new')]);
    await record('om_new_request');
    expect(readEvents(path)[0]).toMatchObject({ toolFiles: [{ callId: 'current' }] });
    expect(artifact(path, 'inputs/om_new_request.json').text).toBe('new request');
  });

  it('keeps post-open native evidence when a rotated transcript refresh waits for the trace lock', async () => {
    appendTranscript([user('original transcript')]);
    const path = prepare();
    renameSync(transcript, transcript + '.rotated');
    appendTranscript([user('replacement transcript history')]);
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lease = acquireFileLockSync(join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key));
    let settled: Promise<void>;
    try {
      expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
      appendTranscript([user('prompt after open'), ...claudeTool('after-open-call', {}, 'current output')]);
      settled = record('om_after_locked_open');
    } finally { lease.release(); }
    await settled;
    expect(artifact(path, 'inputs/om_after_locked_open.json').text).toBe('prompt after open');
    expect(readEvents(path)[0]).toMatchObject({ toolFiles: [{ callId: 'after-open-call' }] });
  });

  it('checkpoints a confirmed same-inode shrink before reading current tools', async () => {
    appendTranscript([user('x'.repeat(1_500))]);
    const path = prepare();
    const inode = statSync(transcript).ino;
    truncateSync(transcript, 0);
    appendTranscript([user('short rewritten history'), ...claudeTool('rewritten-call', {}, 'history')]);
    expect(statSync(transcript).ino).toBe(inode);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    await record('om_empty_after_shrink');
    expect(readEvents(path)[0]).not.toHaveProperty('toolFiles');
    appendTranscript([user('current after shrink'), ...claudeTool('current-after-shrink', {}, 'current')]);
    await record('om_after_shrink');
    expect(readEvents(path)[1]).toMatchObject({ toolFiles: [{ callId: 'current-after-shrink' }] });
  });

  it('recovers a full input from newly observed transcript entries after losing dispatch memory', async () => {
    const path = prepare();
    const prompt = '故障明细'.repeat(220) + ' https://host/trace?logid=123&region=cn';
    captureOncallTraceInput(session, 'om_restarted', prompt, 1);
    clearOncallTraceInputs(session.sessionId);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    appendTranscript([user(prompt)]);
    await record('om_restarted');
    await record('om_no_input');
    expect(artifact(path, 'inputs/om_restarted.json')).toMatchObject({ source: 'transcript', text: prompt, truncated: false });
    expect(readEvents(path)[1]).not.toHaveProperty('inputFile');
    expect(readdirSync(join(path, 'inputs'))).toEqual(['om_restarted.json']);
  });

  it('bounds input and tool artifacts by JSON UTF-8 bytes and preserves the small counterpart', async () => {
    const path = prepare();
    captureOncallTraceInput(session, 'om_large', '长🙂"\n'.repeat(200_000), 1);
    appendTranscript([user('large'), ...claudeTool('huge', { command: 'small' }, '长🙂"\n'.repeat(200_000))]);
    await record('om_large');
    const tool = 'tools/om_large-001.json';
    const input = 'inputs/om_large.json';
    for (const leaf of [tool, input]) {
      expect(statSync(join(path, leaf)).size).toBeLessThanOrEqual(1024 * 1024);
      expect(artifact(path, leaf).truncated).toBe(true);
    }
    const saved = artifact(path, tool);
    expect(saved.input).toEqual({ command: 'small' });
    expect(saved.output).toEqual(expect.stringMatching(/^长🙂"\n/));
    expect(String(saved.output)).not.toContain('�');
    expect(readEvents(path)[0]).toMatchObject({ inputFile: input, toolFiles: [{ file: tool, seq: 1, truncated: true }] });
  });

  it.each(['plain', 'URL-encoded'])('never archives a long JWT prefix cut by the input cap (%s)', async encoding => {
    const path = prepare();
    const jwtParts = ['eyJ' + 'h'.repeat(2000), 'p'.repeat(50), 'ss'];
    const partialJwt = encoding === 'plain' ? jwtParts.join('.') : 'https://host/trace?value=' + jwtParts.join('%2E');
    const useful = 'retain this triage context ';
    const prefix = useful + ' '.repeat(1024 * 1024 - useful.length - partialJwt.length);
    captureOncallTraceInput(session, 'om_truncated_jwt', prefix + partialJwt + 'signature-end', 1);
    await record('om_truncated_jwt');
    const saved = artifact(path, 'inputs/om_truncated_jwt.json');
    expect(saved.truncated).toBe(true);
    expect(String(saved.text).startsWith(useful)).toBe(true);
    expect(String(saved.text).includes('eyJ')).toBe(false);
    expect(/h{100}/.test(String(saved.text))).toBe(false);
  });

  it('archives raw Claude tool input and block output in call order, without duplicating them on the next turn', async () => {
    const path = prepare();
    const url = 'https://host/trace?logid=123&region=cn';
    const raw = '原始查询返回'.repeat(700) + ` ${url}&view_token=private-view`;
    appendTranscript([
      user('run the incident query'),
      ...claudeTool('call-1', { command: `trace --keyword my-log ${url}`, password: 'private-password' }, [{ type: 'text', text: raw }]),
      ...claudeTool('call-2', { command: 'fail' }, 'failed', true),
      claudeTool('call-3', { command: 'still running' }, undefined)[0]!,
    ]);
    await record('om_claude');
    appendTranscript([user('follow-up'), ...claudeTool('new-call', { command: 'new' }, 'new result')]);
    await record('om_next');
    const a = 'tools/om_claude-001.json';
    const b = 'tools/om_claude-002.json';
    const c = 'tools/om_claude-003.json';
    expect(artifact(path, a)).toMatchObject({
      seq: 1, schemaVersion: 1, turnId: 'om_claude', callId: 'call-1', toolName: 'Bash', status: 'ok', truncated: false,
      input: { command: `trace --keyword my-log ${url}`, password: '<redacted>' },
      output: [{ type: 'text', text: raw.replace('private-view', '<redacted>') }],
    });
    expect(artifact(path, b)).toMatchObject({ seq: 2, callId: 'call-2', status: 'error' });
    expect(artifact(path, c)).toMatchObject({ seq: 3, callId: 'call-3', status: 'pending' });
    expect(artifact(path, c)).not.toHaveProperty('output');
    expect(statSync(join(path, 'tools')).mode & 0o777).toBe(0o700);
    expect(statSync(join(path, a)).mode & 0o777).toBe(0o600);
    expect(readEvents(path)[0]).toMatchObject({ toolFiles: [
      { file: a, seq: 1, callId: 'call-1', toolName: 'Bash', truncated: false },
      { file: b, seq: 2, callId: 'call-2' }, { file: c, seq: 3, callId: 'call-3' },
    ] });
    expect(readEvents(path)[1]).toMatchObject({ toolFiles: [{ file: 'tools/om_next-001.json', seq: 1, callId: 'new-call' }] });
    expect(readdirSync(join(path, 'tools'))).toHaveLength(4);
  });

  it('extracts both Codex tool dialects and refreshes metadata across native-session and path changes', async () => {
    session.cliSessionId = undefined;
    const path = prepare();
    expect(readMeta(path)).not.toHaveProperty('cliSessionId');
    expect(readMeta(path)).not.toHaveProperty('transcriptPath');
    session.cliId = 'codex';
    session.cliSessionId = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
    const codexHome = join(dir, 'codex');
    vi.stubEnv('CODEX_HOME', codexHome);
    transcript = join(codexHome, 'sessions', '2026', '12', '07', `rollout-2026-12-07T08-09-10-${session.cliSessionId}.jsonl`);
    const args = '{"cmd":"inf trace --token fixture-secret https://host/trace?logid=123&region=cn"}';
    const output = 'Wall time: 0.1 seconds\nProcess exited with code 1\n' + '原始返回'.repeat(700);
    const response = (type: string, data: object) => ({ type: 'response_item', payload: { type, ...data } });
    const prompt = 'Codex query '.repeat(80);
    appendTranscript([
      { type: 'session_meta', payload: { id: session.cliSessionId } },
      response('message', { role: 'user', content: [{ type: 'input_text', text: prompt }] }),
      { type: 'event_msg', payload: { type: 'user_message', message: prompt } },
      response('function_call', { call_id: 'exec-1', name: 'exec_command', arguments: args }),
      response('function_call_output', { call_id: 'exec-1', output }),
      response('custom_tool_call', { call_id: 'custom-1', name: 'apply_patch', input: 'patch t-0123456789abcd' }),
      response('custom_tool_call_output', { call_id: 'custom-1', output: [{ type: 'text', text: 'ghp_abcdefghijklmnopqrstuvwxyz' }] }),
    ]);
    await record('om_codex');
    expect(readMeta(path)).toMatchObject({ cliId: 'codex', cliSessionId: session.cliSessionId, transcriptPath: realpathSync(transcript) });
    expect(artifact(path, 'inputs/om_codex.json')).toMatchObject({ text: prompt, source: 'transcript' });
    expect(artifact(path, 'tools/om_codex-001.json')).toMatchObject({
      callId: 'exec-1', status: 'error', input: args.replace('fixture-secret', '<redacted>'), output, truncated: false,
    });
    expect(artifact(path, 'tools/om_codex-002.json')).toMatchObject({
      callId: 'custom-1', status: 'ok', input: 'patch <redacted>', output: [{ type: 'text', text: '<redacted>' }],
    });
    session.cliId = 'claude-code';
    session.cliSessionId = 'another-native-session';
    transcript = join(homedir(), '.claude', 'projects', session.workingDir!.replace(/[^A-Za-z0-9-]/g, '-'), `${session.cliSessionId}.jsonl`);
    // The rotated transcript exists when the refresh pins its path; the new turn rows are written after the
    // refresh baseline (production fork -> dispatch order), so the artifact cursor starts just before them.
    appendTranscript([]);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    expect(readMeta(path)).toMatchObject({ cliSessionId: session.cliSessionId, transcriptPath: realpathSync(transcript) });
    appendTranscript([user('new native session'), ...claudeTool('new', { command: 'new' }, 'ok')]);
    await record('om_new_native');
    expect(readEvents(path)[1]).toMatchObject({ toolFiles: [{ callId: 'new', file: 'tools/om_new_native-001.json' }] });
  });

  it('assigns two native tool batches to their matching dispatches settled in reverse order', async () => {
    const path = prepare();
    captureOncallTraceInput(session, 'om_a', 'incident A', 1);
    captureOncallTraceInput(session, 'om_b', 'incident B', 1);
    appendTranscript([
      user('incident A'), ...claudeTool('call-a', { command: 'a' }, 'A'),
      user('incident B'), ...claudeTool('call-b', { command: 'b' }, 'B'),
    ]);
    await record('om_b');
    await record('om_a');
    await record('om_later');
    const events = readEvents(path);
    expect(events[0]).toMatchObject({ toolFiles: [{ callId: 'call-b' }] });
    expect(events[1]).toMatchObject({ toolFiles: [{ callId: 'call-a' }] });
    expect(events[2]).not.toHaveProperty('toolFiles');
    expect(readdirSync(join(path, 'tools')).sort()).toEqual(['om_a-001.json', 'om_b-001.json']);
  });

  it('does not assign a fresh native tool group to a contradictory complete dispatch', async () => {
    const path = prepare();
    captureOncallTraceInput(session, 'om_fresh_conflict', 'completely different complete dispatch', 1);
    appendTranscript([user('native A prompt'), ...claudeTool('fresh-a-call', {}, 'A')]);
    await record('om_fresh_conflict');
    const conflict = readEvents(path)[0];
    expect(conflict).toMatchObject({ inputFile: 'inputs/om_fresh_conflict.json', toolFilesTruncated: true });
    expect(conflict).not.toHaveProperty('toolFiles');
    expect(artifact(path, String(conflict.inputFile)).text).toBe('completely different complete dispatch');

    captureOncallTraceInput(session, 'om_fresh_a', 'native A prompt', 1);
    await record('om_fresh_a');
    expect(readEvents(path)[1]).toMatchObject({ toolFiles: [{ callId: 'fresh-a-call' }] });
  });

  it('keeps settled artifact files and reconciles their tool cursor after a completed append crash', async () => {
    const path = prepare();
    const before = readMeta(path);
    appendTranscript([user('recover'), ...claudeTool('old-call', { command: 'old' }, 'old')]);
    await record('om_recover');
    const event = readFileSync(join(path, 'events.jsonl'));
    const progress = readMeta(path);
    writeFileSync(join(path, 'meta.json'), JSON.stringify({
      ...before,
      pendingAppend: { offset: 0, bytes: event.length, sha256: createHash('sha256').update(event).digest('hex'), progress },
    }));
    await record('om_recover');
    appendTranscript([user('after'), ...claudeTool('new-call', { command: 'new' }, 'new')]);
    await record('om_after_recover');
    expect(readEvents(path)).toHaveLength(2);
    expect(readEvents(path)[1]).toMatchObject({ toolFiles: [{ callId: 'new-call' }] });
    expect(artifact(path, 'tools/om_recover-001.json')).toMatchObject({ callId: 'old-call' });
  });

  it('preserves earlier tool files when the same dispatch ID runs a new attempt', async () => {
    const path = prepare();
    appendTranscript([user('try'), ...claudeTool('old-call', { command: 'old' }, 'old')]);
    await record('om_attempt');
    appendTranscript([user('retry'), ...claudeTool('new-call', { command: 'new' }, 'new')]);
    await record('om_attempt', 2);
    expect(readEvents(path)[1]).toMatchObject({
      toolFiles: [{ seq: 2, callId: 'new-call', file: 'tools/om_attempt-002.json' }],
    });
    expect(artifact(path, 'tools/om_attempt-001.json')).toMatchObject({ callId: 'old-call' });
  });

  it('finishes publishing an artifact if a crash left its staging name linked', async () => {
    const path = prepare();
    const inputDir = join(path, 'inputs');
    mkdirSync(inputDir, { mode: 0o700 });
    const leaf = join(inputDir, 'om_publish.json');
    writeFileSync(leaf, JSON.stringify({ schemaVersion: 1, turnId: 'om_publish', text: 'first write' }), { mode: 0o600 });
    linkSync(leaf, leaf + '.pending');
    captureOncallTraceInput(session, 'om_publish', 'retry', 1);
    await record('om_publish');
    expect(statSync(leaf).nlink).toBe(1);
    expect(existsSync(leaf + '.pending')).toBe(false);
    expect(artifact(path, 'inputs/om_publish.json').text).toBe('first write');
    expect(readEvents(path)[0]).toMatchObject({ inputFile: 'inputs/om_publish.json' });
  });

  it('keeps all tool references and skill hashes ahead of the conversation budget', async () => {
    const skill = join(session.workingDir!, '.agents', 'skills', 'scope');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'scope');
    const path = prepare();
    captureOncallTraceInput(session, 'om_many', 'lots of tools', 1);
    const list = Array.from({ length: 270 }, (_, i) =>
      claudeTool(`call-${i}-${'x'.repeat(90)}`, { command: 'x' }, 'z'.repeat(40)));
    appendTranscript([
      user('lots of tools'),
      ...Array.from({ length: 120 }, (_, i) => ({
        type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `${i}: ${'长'.repeat(390)}` }] },
      })),
      ...list.flat(),
    ]);
    await record('om_many');
    const event = readEvents(path)[0]!;
    expect(event).toMatchObject({
      inputFile: 'inputs/om_many.json', toolFilesTruncated: true, toolFilesOmitted: 14,
      skillsHash: [{ name: 'scope', path: skill, dirSha256: expect.stringMatching(/^[a-f0-9]{64}$/) }],
      conversationDelta: { truncated: true },
    });
    expect(event.toolFiles).toHaveLength(100);
    const indexed = artifact(path, event.toolFilesIndex as string);
    expect(indexed.toolFiles).toHaveLength(256);
    expect(indexed.toolFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ callId: expect.stringContaining('call-169-'), file: 'tools/om_many-170.json' }),
    ]));
    expect(artifact(path, 'tools/om_many-256.json').output).toBe('z'.repeat(40));
    expect(readdirSync(join(path, 'tools')).filter(name => !name.includes('-index-'))).toHaveLength(256);
    const lines = readFileSync(join(path, 'events.jsonl'), 'utf8').trimEnd().split('\n');
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(64 * 1024);
    const events = readEvents(path);
    expect(events.slice(1).every(event => !event.inputFile && !event.toolFiles)).toBe(true);
    expect(readMeta(path).turnCount).toBe(1);
  });

  it('hashes complete skill directories deterministically, excludes symlinks and marks oversized/loose entries', async () => {
    const root = join(session.workingDir!, '.agents', 'skills');
    const skill = join(root, 'target');
    const big = join(root, 'oversized');
    const largeEntry = join(root, 'large-entrypoint');
    const guide = join(skill, 'references', 'guide.md');
    for (const folder of [dirname(guide), big, largeEntry]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'fixture');
    writeFileSync(guide, 'first');
    writeFileSync(join(big, 'SKILL.md'), 'fixture');
    writeFileSync(join(big, 'payload'), '');
    truncateSync(join(big, 'payload'), 3 * 1024 * 1024);
    writeFileSync(join(largeEntry, 'SKILL.md'), 'x'.repeat(70 * 1024));
    const loose = join(session.workingDir!, 'SKILL.md');
    writeFileSync(loose, 'loose');
    bot.oncallSelfImprovement = {
      enabled: true, time: '18:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' }, teamRole: false, skillPaths: [loose],
    };
    const outside = join(dir, 'outside-skill');
    writeFileSync(outside, 'unrelated');
    symlinkSync(outside, join(skill, 'escape'));
    symlinkSync(skill, join(skill, 'loop'));
    mkdirSync(join(skill, 'node_modules'));
    writeFileSync(join(skill, 'node_modules', 'ignored'), 'ignored');
    const path = prepare();
    await record('om_hash_first');
    writeFileSync(outside, 'changed outside');
    await record('om_hash_unchanged');
    writeFileSync(guide, 'second');
    await record('om_hash_changed');
    const [first, unchanged, changed] = readEvents(path);
    const expected = (text: string) => createHash('sha256').update('SKILL.md\0' + '7\0fixture')
      .update('references/guide.md\0' + text.length + '\0' + text).digest('hex');
    expect(first!.skillsHash).toEqual(expect.arrayContaining([
      { name: 'target', path: skill, dirSha256: expected('first') },
      { name: 'oversized', path: big, skipped: 'too_large' },
      { name: 'large-entrypoint', path: largeEntry, dirSha256: expect.any(String) },
      { name: 'project', path: loose, scope: 'entrypoint', fileSha256: createHash('sha256').update('loose').digest('hex') },
    ]));
    expect(unchanged!.skillsHash).toEqual(first!.skillsHash);
    expect(changed!.skillsHash).toContainEqual({ name: 'target', path: skill, dirSha256: expected('second') });
    expect(readMeta(path).loadedSkills).toContainEqual({ name: 'large-entrypoint', path: join(largeEntry, 'SKILL.md'), skipped: 'too_large' });
  });

  it('writes the starting code version into meta.json before any turn', async () => {
    const work = session.workingDir!;
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-C', work, ...args],
      { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(work, 'README'), 'x');
    git('add', '.'); git('commit', '-qm', 'init');
    const path = prepare();
    await vi.waitFor(() => expect(readMeta(path).startVersions).toMatchObject({
      repos: [{ root: realpathSync(work), head: git('rev-parse', 'HEAD'), branch: 'main', dirty: false }],
      versionsFile: expect.stringMatching(/^versions\/[a-f0-9]{32}\.json$/),
    }));
    expect(existsSync(join(path, 'events.jsonl'))).toBe(false);
  });

  it('carries a failed Git status check into the startup repository summary', async () => {
    const repo = await traceRepos.traceRepoVersion(session.workingDir, async (cwd, args) => {
      if (args[0] === 'rev-parse') return args[1] === 'HEAD' ? 'a'.repeat(40) : cwd;
      if (args[0] === 'symbolic-ref') return 'main';
      if (args[0] === 'submodule') return '';
      return undefined;
    });
    vi.spyOn(traceRepos, 'traceRepoVersions').mockResolvedValue([repo!]);
    const path = prepare();
    await vi.waitFor(() => expect(readMeta(path).startVersions?.repos).toEqual([
      { root: session.workingDir, head: 'a'.repeat(40), branch: 'main', dirty: false, incomplete: true },
    ]));
  });

  it('captures startup Skill contents before a slow Git scan finishes', async () => {
    const skill = join(session.workingDir!, '.agents', 'skills', 'playbook');
    mkdirSync(skill, { recursive: true });
    const entrypoint = join(skill, 'SKILL.md');
    writeFileSync(entrypoint, 'Original instructions.');
    let complete!: (versions: traceRepos.TraceRepoVersion[]) => void;
    vi.spyOn(traceRepos, 'traceRepoVersions').mockReturnValue(new Promise(resolve => { complete = resolve; }));
    const path = prepare();
    writeFileSync(entrypoint, 'Revised instructions.');
    complete([]);
    await vi.waitFor(() => expect(readMeta(path).startVersions).toBeDefined());
    const manifest = artifact(path, readMeta(path).startVersions!.versionsFile);
    const skills = manifest.skills as Array<{ name: string; snapshot: string }>;
    expect(artifact(path, skills.find(entry => entry.name === 'playbook')!.snapshot)).toMatchObject({
      files: [{ path: 'SKILL.md', content: 'Original instructions.' }],
    });
  });

  it('marks changes incomplete when the checkout is restored after the status sample', async () => {
    const work = session.workingDir!;
    const git = (...args: string[]) => execFileSync('git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-C', work, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(work, 'notes.txt'), 'original\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    writeFileSync(join(work, 'notes.txt'), 'changed\n');
    let captureStatus = true;
    const repo = await traceRepos.traceRepoVersion(work, async (_cwd, args) => {
      try {
        const result = git(...args);
        if (args[0] === 'status' && captureStatus) {
          captureStatus = false;
          git('restore', 'notes.txt');
        }
        return result;
      } catch { return undefined; }
    });
    expect(repo).toMatchObject({ dirty: true, incomplete: true, changes: { incomplete: true } });
    expect(repo?.changes?.diff).toBeUndefined();
  });

  it('samples a new patch for overlapping captures of the same checkout', async () => {
    const work = session.workingDir!;
    const git = (...args: string[]) => execFileSync('git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-C', work, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    const file = join(work, 'notes.txt');
    writeFileSync(file, 'original\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    writeFileSync(file, 'first patch\n');
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    let sampled!: () => void;
    const captured = new Promise<void>(resolve => { sampled = resolve; });
    let hold = true;
    const run = async (_cwd: string, args: string[]) => {
      try {
        const result = git(...args);
        if (args[0] === 'diff' && hold) {
          hold = false;
          sampled();
          await gate;
        }
        return result;
      } catch { return undefined; }
    };
    const first = traceRepos.traceRepoVersion(work, run);
    try {
      await captured;
      writeFileSync(file, 'second patch\n');
      let second: traceRepos.TraceRepoVersion | undefined;
      const next = traceRepos.traceRepoVersion(work, run).then(result => { second = result; });
      await vi.waitFor(() => expect(second?.changes?.diff).toContain('+second patch'));
      await next;
    } finally { resume(); }
    expect((await first)?.changes).toMatchObject({ incomplete: true, untracked: [] });
  });

  it.each(['tracked', 'untracked'])('marks same-status changes to %s contents incomplete', async kind => {
    const work = session.workingDir!;
    const git = (...args: string[]) => execFileSync('git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-C', work, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(work, 'tracked'), 'original\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    writeFileSync(join(work, kind), 'sampled\n');
    let statuses = 0;
    let diffs = 0;
    const repo = await traceRepos.traceRepoVersion(work, async (_cwd, args) => {
      try {
        const result = git(...args);
        if (kind === 'tracked' && args[0] === 'diff' && ++diffs === 1
          || kind === 'untracked' && args[0] === 'status' && ++statuses === 2) {
          writeFileSync(join(work, kind), 'updated\n');
        }
        return result;
      } catch { return undefined; }
    });
    expect(repo).toMatchObject({ dirty: true, incomplete: true, changes: { incomplete: true, untracked: [] } });
    expect(repo?.changes?.diff).toBeUndefined();
  });

  it('omits untracked content where the open descriptor path cannot be checked', async () => {
    const work = session.workingDir!;
    const git = (...args: string[]) => execFileSync('git', ['-C', work, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', 'commit', '-qm', 'initial', '--allow-empty');
    writeFileSync(join(work, 'untracked.txt'), 'fixture text\n');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
    try {
      const repo = await traceRepos.traceRepoVersion(work);
      expect(repo).toMatchObject({ incomplete: true, changes: { incomplete: true, untracked: [] } });
    } finally { Object.defineProperty(process, 'platform', platform); }
  });

  it('never archives an untracked symlink that escapes the checkout', async () => {
    const work = session.workingDir!;
    const git = (...args: string[]) => execFileSync('git',
      ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', '-C', work, ...args], { encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    writeFileSync(join(work, 'notes.txt'), 'original\n');
    git('add', '.');
    git('commit', '-qm', 'initial');
    // A benign untracked file is still sampled (positive control).
    writeFileSync(join(work, 'ok.txt'), 'ordinary untracked text\n');
    // The escape vector: an untracked symlink pointing outside the checkout.
    const outside = join(dir, 'outside-secret.txt');
    writeFileSync(outside, 'OUTSIDE_SECRET_MARKER_9f3a7c\n');
    symlinkSync(outside, join(work, 'evil-link'));

    const repo = await traceRepos.traceRepoVersion(work);
    expect(repo?.changes?.incomplete).toBe(true);
    const untracked = repo?.changes?.untracked ?? [];
    if (process.platform === 'linux') expect(untracked.map(f => f.path)).toContain('ok.txt');
    expect(untracked.map(f => f.path)).not.toContain('evil-link');
    expect(JSON.stringify(repo?.changes)).not.toContain('OUTSIDE_SECRET_MARKER_9f3a7c');
  });

  it('honors a durable protection record committed at the startup publication fence', async () => {
    const skill = join(session.workingDir!, '.agents', 'skills', 'playbook');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), 'Private instructions.');
    const fence = protection.withTraceProtectionFence.bind(protection);
    const publish = vi.spyOn(protection, 'withTraceProtectionFence').mockImplementation((chatId, operation) => {
      protection.begin({
        appId: bot.larkAppId, chatId, sessionId: session.sessionId, turnId: 'om_protected_launch',
        ownerUnionId: 'on_fixture', pluginId: 'test-plugin',
      }, 'during_launch', 'b'.repeat(64));
      return fence(chatId, operation);
    });
    const path = prepare();
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    expect(protection.sessionHasProtection(bot.larkAppId, session.sessionId)).toBe(true);
    expect(readMeta(path).startVersions).toBeUndefined();
    expect(existsSync(join(path, 'skills'))).toBe(false);
    expect(existsSync(join(path, 'versions'))).toBe(false);
  });

  it('keeps the latest launch version when an older Git scan finishes late', async () => {
    const prior = session.workingDir!;
    const next = join(dir, 'next-project');
    mkdirSync(next);
    let complete!: (versions: traceRepos.TraceRepoVersion[]) => void;
    const older = new Promise<traceRepos.TraceRepoVersion[]>(resolve => { complete = resolve; });
    vi.spyOn(traceRepos, 'traceRepoVersions')
      .mockReturnValueOnce(older)
      .mockResolvedValue([{ root: next, dirty: false, changedFiles: 0 }]);
    const path = prepare();
    expect(ensureSessionOncallTraceDir({ bot, session, protection, workingDir: next, now: later })).toBe(path);
    await vi.waitFor(() => expect(readMeta(path).startVersions).toMatchObject({ at: later.toISOString(), repos: [{ root: next }] }));
    complete([{ root: prior, dirty: false, changedFiles: 0 }]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(readMeta(path).startVersions?.repos?.[0]?.root).toBe(next);
  });

  it('writes turns and close in order while a repository version is still pending', async () => {
    let complete!: (versions: traceRepos.TraceRepoVersion[]) => void;
    const heldGit = new Promise<traceRepos.TraceRepoVersion[]>(resolve => { complete = resolve; });
    const snapshot = { root: session.workingDir!, dirty: false, changedFiles: 0 };
    vi.spyOn(traceRepos, 'traceRepoVersions')
      .mockResolvedValueOnce([snapshot])
      .mockReturnValueOnce(heldGit)
      .mockResolvedValue([snapshot]);
    const path = prepare();
    try {
      appendTranscript([user('first trace turn')]);
      const first = record('om_order_first');
      await vi.waitFor(() => expect(readEvents(path)[0]?.turnId).toBe('om_order_first'));
      appendTranscript([user('second trace turn', later)]);
      await record('om_order_second');
      await recordOncallTraceClosed({ bot, session, reason: 'closed' });
      const [firstEvent, secondEvent, closeEvent] = readEvents(path);
      expect([firstEvent?.turnId, secondEvent?.turnId, closeEvent?.type]).toEqual([
        'om_order_first', 'om_order_second', 'session_closed',
      ]);
      expect(JSON.stringify(firstEvent?.conversationDelta)).toContain('first trace turn');
      expect(JSON.stringify(firstEvent?.conversationDelta)).not.toContain('second trace turn');
      expect(JSON.stringify(secondEvent?.conversationDelta)).toContain('second trace turn');
      const manifest = join(path, String(firstEvent?.repoVersionsFile));
      expect(existsSync(manifest)).toBe(false);
      complete([snapshot]);
      await first;
      expect(JSON.parse(readFileSync(manifest, 'utf8')).repos).toEqual([snapshot]);
    } finally { complete([snapshot]); }
  });

  it('records git checkouts with submodules, user-level Skill hashes and content-addressed Skill snapshots', async () => {
    const git = (cwd: string, ...args: string[]) => execFileSync('git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'protocol.file.allow=always', '-C', cwd, ...args],
      { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' } }).trim();
    const lib = join(dir, 'lib-repo');
    mkdirSync(lib);
    git(lib, 'init', '-q', '-b', 'main');
    writeFileSync(join(lib, 'README'), 'lib');
    git(lib, 'add', '.'); git(lib, 'commit', '-qm', 'lib');
    const work = session.workingDir!;
    git(work, 'init', '-q', '-b', 'feature');
    git(work, 'remote', 'add', 'origin', 'https://user:secret-token@git.example.test/team/repo.git');
    git(work, 'submodule', '-q', 'add', lib, 'vendor/lib');
    const skill = join(work, '.agents', 'skills', 'playbook');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: playbook\n---\nStep one.');
    writeFileSync(join(skill, 'notes.md'), 'api_key = sk-abcdefghijklmnopqrstuvwxyz0123456789');
    writeFileSync(join(skill, 'auth.txt'), 'Authorization: Bearer fake-authorization-value');
    git(work, 'add', '.'); git(work, 'commit', '-qm', 'init');
    const head = git(work, 'rev-parse', 'HEAD');
    const libHead = git(lib, 'rev-parse', 'HEAD');
    const global = join(homedir(), '.agents', 'skills', 'global-helper');
    mkdirSync(global, { recursive: true });
    writeFileSync(join(global, 'SKILL.md'), 'global v1');

    const path = prepare();
    await record('om_versions_first');
    await record('om_versions_same');
    const replay = join(dir, 'replay');
    git(work, 'clone', '-q', '--no-recurse-submodules', work, replay);
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: playbook\n---\nStaged step.');
    git(work, 'add', '.agents/skills/playbook/SKILL.md');
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: playbook\n---\nStep two.');
    writeFileSync(join(work, 'new.txt'), 'untracked fixture');
    writeFileSync(join(work, 'private.txt'), 'api_key = sk-abcdefghijklmnopqrstuvwxyz0123456789');
    writeFileSync(join(work, 'binary.dat'), Buffer.from([0, 255]));
    writeFileSync(join(work, 'large.txt'), 'x'.repeat(128 * 1024));
    await record('om_versions_changed');
    const [first, same, changed] = readEvents(path);

    expect(same!.versionsFile).toBe(first!.versionsFile);
    expect(changed!.versionsFile).not.toBe(first!.versionsFile);
    const manifest = JSON.parse(readFileSync(join(path, first!.versionsFile as string), 'utf8'));
    const repoManifest = artifact(path, first!.repoVersionsFile as string);
    expect(repoManifest.repos).toMatchObject([{ root: realpathSync(work), head, branch: 'feature', dirty: false,
      remote: 'https://git.example.test/team/repo.git',
      submodules: [{ path: 'vendor/lib', commit: libHead, state: 'clean' }] }]);
    expect(JSON.stringify(repoManifest)).not.toContain('secret-token');
    expect(manifest.userSkills).toContainEqual({ name: 'global-helper', path: realpathSync(join(global, 'SKILL.md')),
      scope: 'entrypoint', fileSha256: createHash('sha256').update('global v1').digest('hex') });
    const playbook = manifest.skills.find((entry: { name: string }) => entry.name === 'playbook');
    const saved = readFileSync(join(path, playbook.snapshot), 'utf8');
    const snapshot = JSON.parse(saved);
    expect(snapshot.files).toEqual([
      { path: 'SKILL.md', encoding: 'utf8', content: '---\nname: playbook\n---\nStep one.' },
      { path: 'auth.txt', omitted: 'possible_secret' },
      { path: 'notes.md', omitted: 'possible_secret' },
    ]);
    expect(playbook.snapshot).toBe(`skills/${createHash('sha256').update(saved).digest('hex')}.json`);
    const changedRepos = artifact(path, changed!.repoVersionsFile as string).repos as Array<{ changesFile: string }>;
    expect(changedRepos).toMatchObject([{ dirty: true, changedFiles: 5, incomplete: true }]);
    const changes = artifact(path, changedRepos[0]!.changesFile);
    expect(changes).toMatchObject({
      head, incomplete: true,
      untracked: process.platform === 'linux' ? [
        { path: 'new.txt', content: 'untracked fixture' },
        { path: 'private.txt', content: 'api_key = <redacted>' },
      ] : [],
    });
    expect(changes.diff).toContain('+Step two.');
    expect(changes.diff).toContain('-Step one.');
    expect(changes.diff).not.toContain('Staged step.');
    writeFileSync(join(replay, 'changes.patch'), changes.diff as string);
    git(replay, 'apply', 'changes.patch');
    expect(readFileSync(join(replay, '.agents/skills/playbook/SKILL.md'), 'utf8'))
      .toBe(readFileSync(join(skill, 'SKILL.md'), 'utf8'));
    expect(JSON.stringify(changes)).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(readdirSync(join(path, 'skills'))).toHaveLength(2);
  });

  it('keeps unsafe turn IDs inside the archive and preserves an existing artifact across attempts', async () => {
    const path = prepare();
    const turnId = '../../outside\\name\n';
    captureOncallTraceInput(session, turnId, 'original', 1);
    appendTranscript([user('original'), ...claudeTool('same', { command: 'first' }, 'first')]);
    await record(turnId);
    const event = readEvents(path)[0]!;
    const leaf = event.inputFile as string;
    expect(leaf).toMatch(/^inputs\/[a-zA-Z0-9_-]+\.json$/);
    expect(event).toMatchObject({ toolFiles: [{ file: expect.stringMatching(/^tools\/[a-zA-Z0-9_-]+-001\.json$/) }] });
    captureOncallTraceInput(session, turnId, 'replacement', 2);
    await record(turnId, 2);
    expect(readEvents(path)[1]!.inputFile).toBe(leaf);
    expect(artifact(path, leaf)).toMatchObject({ text: 'original', dispatchAttempt: 1 });
    expect(readdirSync(join(path, 'inputs'))).toHaveLength(1);
  });

  it.each(['directory symlink', 'file symlink', 'hard link'])('fails softly on an artifact %s', async kind => {
    const path = prepare();
    const outside = join(dir, 'outside-artifacts');
    mkdirSync(outside);
    const sentinel = join(outside, 'om_linked.json');
    const outsideData = JSON.stringify({ schemaVersion: 1, turnId: 'om_linked', text: 'outside remains private' });
    writeFileSync(sentinel, outsideData, { mode: 0o600 });
    if (kind === 'directory symlink') symlinkSync(outside, join(path, 'inputs'));
    else {
      mkdirSync(join(path, 'inputs'), { mode: 0o700 });
      (kind === 'file symlink' ? symlinkSync : linkSync)(sentinel, join(path, 'inputs', 'om_linked.json'));
    }
    captureOncallTraceInput(session, 'om_linked', 'request', 1);
    appendTranscript([user('request'), ...claudeTool('tool', { command: 'some' }, 'result')]);
    await record('om_linked');
    expect(readFileSync(sentinel, 'utf8')).toBe(outsideData);
    expect(readEvents(path)[0]).toMatchObject({ type: 'turn', toolFiles: [{ callId: 'tool' }] });
    expect(readEvents(path)[0]).not.toHaveProperty('inputFile');
  });

  it('checks for a new durable protection marker at the publication fence', async () => {
    const path = prepare();
    const turnId = 'om_protection_mid_turn';
    captureOncallTraceInput(session, turnId, 'private dispatch', 1);
    appendTranscript([user('private transcript'), ...claudeTool('secret-call', { command: 'private' }, 'private output')]);
    const fence = protection.withTraceProtectionFence.bind(protection);
    vi.spyOn(protection, 'withTraceProtectionFence').mockImplementation((chatId, publish) => {
      protection.begin({
        appId: bot.larkAppId, chatId, sessionId: session.sessionId,
        turnId, ownerUnionId: 'on_fixture', pluginId: 'test-plugin',
      }, 'mid_turn', 'b'.repeat(64));
      return fence(chatId, publish);
    });
    await record(turnId);
    expect(readEvents(path)).toEqual([expect.objectContaining({ type: 'turn_redacted', reason: 'protected_results' })]);
    expect(existsSync(join(path, 'inputs'))).toBe(false);
    expect(existsSync(join(path, 'tools'))).toBe(false);
  });

  it('P2-1: upgrades a #4772 meta without artifactCursor without re-attributing history', async () => {
    const path = prepare();
    appendTranscript([user('historical prompt'), ...claudeTool('historical-call', { command: 'old' }, 'old result')]);
    await record('om_historical');
    expect(artifact(path, 'tools/om_historical-001.json')).toMatchObject({ callId: 'historical-call' });

    // Simulate an archive written by the pre-#4805 (#4772) code: no artifactCursor / cliSessionId / transcriptPath.
    const legacy = readMeta(path) as unknown as Record<string, unknown>;
    for (const field of ['artifactCursor', 'cliSessionId', 'transcriptPath']) delete legacy[field];
    writeFileSync(join(path, 'meta.json'), JSON.stringify(legacy, null, 2));

    // Refresh on the upgraded archive must establish the baseline cursor at the already-settled transcript end.
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    const upgraded = readMeta(path);
    expect(upgraded.artifactCursor).toBeDefined();
    expect(upgraded.cliSessionId).toBe(session.cliSessionId);
    expect(upgraded.transcriptPath).toBe(realpathSync(transcript));

    // The next settlement with no new native input must not claim the historical turn.
    await record('om_current_after_upgrade');
    const events = readEvents(path);
    expect(events.at(-1)).not.toHaveProperty('inputFile');
    expect(events.at(-1)).not.toHaveProperty('toolFiles');
    expect(existsSync(join(path, 'inputs', 'om_current_after_upgrade.json'))).toBe(false);
    expect(existsSync(join(path, 'tools', 'om_current_after_upgrade-001.json'))).toBe(false);
    expect(readdirSync(join(path, 'tools'))).toEqual(['om_historical-001.json']);
    expect(readdirSync(join(path, 'inputs'))).toEqual(['om_historical.json']);
  });

  it('withholds native artifacts until a failed legacy baseline is refreshed', async () => {
    const path = prepare();
    appendTranscript([user('historical prompt'), ...claudeTool('legacy-call', {}, 'old result')]);
    const legacy = readMeta(path) as unknown as Record<string, unknown>;
    for (const field of ['artifactCursor', 'artifactBaselineEmpty', 'artifactBaselineRequired', 'cliSessionId', 'transcriptPath']) delete legacy[field];
    writeFileSync(join(path, 'meta.json'), JSON.stringify(legacy));

    const hardlink = transcript + '.untrusted';
    linkSync(transcript, hardlink);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    rmSync(hardlink);

    await record('om_after_checkpoint_failure');
    expect(readEvents(path)[0]).toMatchObject({ toolFilesTruncated: true });
    expect(readEvents(path)[0]).not.toHaveProperty('inputFile');
    expect(existsSync(join(path, 'tools'))).toBe(false);

    captureOncallTraceInput(session, 'om_owned_dispatch', 'known dispatch', 1);
    await record('om_owned_dispatch');
    expect(readEvents(path)[1]).toMatchObject({
      inputFile: 'inputs/om_owned_dispatch.json', toolFilesTruncated: true,
    });
    expect(readEvents(path)[1]).not.toHaveProperty('toolFiles');

    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    appendTranscript([user('current prompt'), ...claudeTool('current-call', {}, 'current result')]);
    await record('om_after_checkpoint_recovery');
    expect(artifact(path, 'inputs/om_after_checkpoint_recovery.json').text).toBe('current prompt');
    expect(readEvents(path)[2]).toMatchObject({ toolFiles: [{ callId: 'current-call' }] });
    expect(readEvents(path)[2]).not.toHaveProperty('toolFilesTruncated');
  });

  it('keeps the first native turn when an empty session gains a transcript while refresh waits', async () => {
    const path = prepare();
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lease = acquireFileLockSync(join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key));
    let settled: Promise<void>;
    try {
      expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
      appendTranscript([user('first prompt'), ...claudeTool('first-call', {}, 'first result')]);
      settled = record('om_first_while_refresh_waits');
    } finally { lease.release(); }
    await settled;
    expect(artifact(path, 'inputs/om_first_while_refresh_waits.json').text).toBe('first prompt');
    expect(readEvents(path)[0]).toMatchObject({ toolFiles: [{ callId: 'first-call' }] });
    expect(readEvents(path)[0]).not.toHaveProperty('toolFilesTruncated');
  });

  it.each([
    '<environment_context>synthetic workspace</environment_context>',
    '<recommended_plugins>synthetic plugins</recommended_plugins>',
    '<permissions>synthetic permissions</permissions>',
    '# AGENTS.md instructions for /synthetic\n\nSynthetic instructions.',
  ])('recovers Codex transcript-only artifacts after startup preamble %s', async preamble => {
    session.cliId = 'codex';
    session.cliSessionId = 'bbbbbbbb-bbbb-7bbb-8bbb-bbbbbbbbbbbb';
    const codexHome = join(dir, 'codex');
    vi.stubEnv('CODEX_HOME', codexHome);
    transcript = join(codexHome, 'sessions', '2026', '12', '07', `rollout-2026-12-07T08-09-10-${session.cliSessionId}.jsonl`);
    const path = prepare();
    const response = (type: string, data: object) => ({ type: 'response_item', payload: { type, ...data } });
    const userItem = (text: string) => response('message', { role: 'user', content: [{ type: 'input_text', text }] });
    const prompt = 'Check the incident involving <environment_context> and # AGENTS.md instructions';
    appendTranscript([
      { type: 'session_meta', payload: { id: session.cliSessionId } },
      userItem(preamble),
      userItem(prompt),
      response('function_call', { call_id: 'real-call', name: 'exec_command', arguments: '{}' }),
      response('function_call_output', { call_id: 'real-call', output: 'real result' }),
    ]);

    await record('om_recovered_codex');
    expect(artifact(path, 'inputs/om_recovered_codex.json')).toMatchObject({ text: prompt, source: 'transcript' });
    expect(artifact(path, 'tools/om_recovered_codex-001.json')).toMatchObject({ callId: 'real-call', output: 'real result' });
    expect(readEvents(path)[0]).not.toHaveProperty('toolFilesTruncated');
  });

  it.each(['same length', 'longer'])('rejects a native scan after a same-inode rewrite to %s', length => {
    appendTranscript([user('original prompt'), ...claudeTool('original-call', {}, 'original result')]);
    const fd = openSync(transcript, 'r');
    try {
      const snapshot = traceTranscriptSnapshot(transcript, fd);
      const { end } = snapshot;
      truncateSync(transcript, 0);
      appendTranscript([
        user('replaced prompt'), ...claudeTool('replaced-call', {}, length === 'longer' ? 'replaced result plus padding' : 'replaced result'),
      ]);
      const replacement = statSync(transcript);
      expect(replacement.ino).toBe(end.ino);
      if (length === 'longer') expect(replacement.size).toBeGreaterThan(end.offset);
      else expect(replacement.size).toBe(end.offset);

      const artifacts = readTranscriptArtifacts('claude', fd, snapshot, undefined, 'om_rewritten');
      expect(artifacts).toMatchObject({ boundaryChanged: true, truncated: true, tools: [] });
      expect(artifacts).not.toHaveProperty('prompt');
    } finally { closeSync(fd); }
  });

  it('keeps the snapshotted native records when a later turn only appends to the file', () => {
    appendTranscript([user('first prompt'), ...claudeTool('first-call', {}, 'first result')]);
    const fd = openSync(transcript, 'r');
    try {
      const snapshot = traceTranscriptSnapshot(transcript, fd);
      const { end } = snapshot;
      appendTranscript([user('later prompt'), ...claudeTool('later-call', {}, 'later result')]);

      const first = readTranscriptArtifacts('claude', fd, snapshot, undefined, 'om_first');
      expect(first).toMatchObject({
        prompt: 'first prompt', tools: [{ callId: 'first-call' }], truncated: false, cursor: { offset: end.offset },
      });
      expect(first.tools).toHaveLength(1);
      const later = traceTranscriptSnapshot(transcript, fd, first.cursor);
      const next = readTranscriptArtifacts('claude', fd, later, first.cursor, 'om_later');
      expect(next).toMatchObject({ prompt: 'later prompt', tools: [{ callId: 'later-call' }], truncated: false });
      expect(next.tools).toHaveLength(1);
    } finally { closeSync(fd); }
  });

  it('rejects a same-size rewrite even when the snapshot and replacement have the same mtime', () => {
    appendTranscript([user('original prompt'), ...claudeTool('original-call', {}, 'original result')]);
    utimesSync(transcript, 200, 200);
    const fd = openSync(transcript, 'r');
    try {
      const original = statSync(transcript);
      const snapshot = traceTranscriptSnapshot(transcript, fd);
      truncateSync(transcript, 0);
      appendTranscript([user('replaced prompt'), ...claudeTool('replaced-call', {}, 'replaced result')]);
      utimesSync(transcript, 200, 200);
      const replacement = statSync(transcript);
      expect([replacement.ino, replacement.size, replacement.mtimeMs]).toEqual([
        original.ino, original.size, original.mtimeMs,
      ]);

      const artifacts = readTranscriptArtifacts('claude', fd, snapshot, undefined, 'om_snapshot_changed');
      expect(artifacts).toMatchObject({ boundaryChanged: true, truncated: true, tools: [] });
      expect(artifacts).not.toHaveProperty('prompt');
    } finally { closeSync(fd); }
  });

  it('rejects a native scan if the file shrinks after the validated EOF snapshot', () => {
    appendTranscript([user('original transcript ' + 'x'.repeat(1500))]);
    const fd = openSync(transcript, 'r');
    try {
      const checkpoint = traceTranscriptEnd(transcript, fd);
      appendTranscript([user('previously readable turn')]);
      const snapshot = traceTranscriptSnapshot(transcript, fd, checkpoint);
      truncateSync(transcript, 0);
      appendTranscript([user('replacement history'), ...claudeTool('replacement-call', {}, 'old')]);

      const artifacts = readTranscriptArtifacts('claude', fd, snapshot, checkpoint, 'om_during_shrink');
      expect(artifacts).toMatchObject({ boundaryChanged: true, truncated: true, tools: [] });
      expect(artifacts).not.toHaveProperty('prompt');
    } finally { closeSync(fd); }
  });

  it.each(['replaced', 'missing', 'hardlinked'])('rejects a native scan when the validated path was %s', change => {
    appendTranscript([user('old generation prompt'), ...claudeTool('old-generation-call', {}, 'old')]);
    const fd = openSync(transcript, 'r');
    try {
      const snapshot = traceTranscriptSnapshot(transcript, fd);
      if (change === 'hardlinked') linkSync(transcript, transcript + '.duplicate');
      else {
        renameSync(transcript, transcript + '.rotated');
        if (change === 'replaced') appendTranscript([user('new generation prompt')]);
      }
      const artifacts = readTranscriptArtifacts('claude', fd, snapshot, undefined, 'om_path_changed');
      expect(artifacts).toMatchObject({ boundaryChanged: true, truncated: true, tools: [] });
      expect(artifacts).not.toHaveProperty('prompt');
    } finally { closeSync(fd); }
  });

  it('R10 P2-1: skips the Codex synthetic preamble so transcript-only recovery finds the real turn', () => {
    appendTranscript([
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n<workdir>/x</workdir>\n</environment_context>' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'real incident prompt' }] } },
      { type: 'response_item', payload: { type: 'function_call', call_id: 'c-real', name: 'shell', arguments: '{}' } },
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c-real', output: 'done' } },
    ]);
    const fd = openSync(transcript, 'r');
    try {
      const snapshot = traceTranscriptSnapshot(transcript, fd);
      const artifacts = readTranscriptArtifacts('codex', fd, snapshot, undefined, 'om_codex_recover');
      expect(artifacts.truncated).toBe(false);
      expect(artifacts.prompt).toBe('real incident prompt');
      expect(artifacts.tools.map(t => t.callId)).toEqual(['c-real']);
    } finally { closeSync(fd); }
  });

  it('R10 P2-1b: a real Codex prompt mentioning preamble tags in prose is not skipped', () => {
    appendTranscript([
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请问 <environment_context> 标签怎么用？' }] } },
      { type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' } },
    ]);
    const fd = openSync(transcript, 'r');
    try {
      const snapshot = traceTranscriptSnapshot(transcript, fd);
      const artifacts = readTranscriptArtifacts('codex', fd, snapshot, undefined, 'om_codex_prose');
      expect(artifacts.prompt).toContain('<environment_context>');
      expect(artifacts.tools.map(t => t.callId)).toEqual(['c1']);
    } finally { closeSync(fd); }
  });

  it.each(['event', 'wrapped response'])('retains a confirmed Codex prompt starting with a preamble label in a %s', dialect => {
    const prompt = '<permissions> Summarize these tags for me';
    const input = dialect === 'event'
      ? { type: 'event_msg', payload: { type: 'user_message', message: prompt } }
      : { type: 'response_item', payload: { type: 'message', role: 'user', content: [
        { type: 'input_text', text: `<user_message>\n${prompt}\n</user_message>` },
      ] } };
    appendTranscript([input, { type: 'response_item', payload: { type: 'function_call', call_id: 'c1', name: 'shell', arguments: '{}' } }]);
    const fd = openSync(transcript, 'r');
    try {
      const snapshot = traceTranscriptSnapshot(transcript, fd);
      expect(readTranscriptArtifacts('codex', fd, snapshot, undefined, 'om_confirmed')).toMatchObject({
        prompt, truncated: false, tools: [{ callId: 'c1' }],
      });
    } finally { closeSync(fd); }
  });

  it('R10 P2-2: detects a same-inode in-place rewrite after the EOF snapshot', () => {
    appendTranscript([user('original prompt'), ...claudeTool('orig-call', {}, 'old')]);
    const fd = openSync(transcript, 'r');
    try {
      const snapshot = traceTranscriptSnapshot(transcript, fd);
      truncateSync(transcript, 0);
      appendTranscript([user('replacement prompt ' + 'x'.repeat(2000)), ...claudeTool('replacement-call', {}, 'new')]);
      const artifacts = readTranscriptArtifacts('claude', fd, snapshot, undefined, 'om_rewrite');
      expect(artifacts).toMatchObject({ boundaryChanged: true, truncated: true, tools: [] });
    } finally { closeSync(fd); }
  });

  it('P2-1: keeps the existing artifact cursor offset on refresh for the same transcript', async () => {
    const path = prepare();
    appendTranscript([user('settled prompt'), ...claudeTool('settled-call', { command: 'a' }, 'a')]);
    await record('om_settled');
    const cursorBefore = readMeta(path).artifactCursor;
    expect(cursorBefore?.offset).toBeGreaterThan(0);

    // A new partial line (no terminating newline) is an unsettled increment the cursor must keep pointing at.
    appendFileSync(transcript, JSON.stringify(user('partial unfinished')));
    ensureSessionOncallTraceDir({ bot, session, protection });
    expect(readMeta(path).artifactCursor).toEqual(cursorBefore);
  });

  it('P2-1: re-baselines the artifact cursor when the transcript path is replaced (inode rotation)', async () => {
    const path = prepare();
    appendTranscript([user('old session'), ...claudeTool('old-call', { command: 'old' }, 'old')]);
    await record('om_old_turn');
    const oldCursor = readMeta(path).artifactCursor!;

    // Rotate to a fresh transcript file at the same path. Rename the old generation
    // away first so the replacement gets a distinct inode (unlink+create can reuse
    // the just-freed inode on some filesystems). Refresh baselines the new identity
    // before the new turn rows are written (production fork -> dispatch order).
    renameSync(transcript, transcript + '.old-generation');
    appendTranscript([]); // create the new file (single leading newline) so the resolver can pin its path
    ensureSessionOncallTraceDir({ bot, session, protection });
    const rotated = readMeta(path).artifactCursor!;
    expect(rotated.path).toBe(realpathSync(transcript));
    expect(rotated.ino).not.toBe(oldCursor.ino);

    appendTranscript([user('new session'), ...claudeTool('new-call', { command: 'new' }, 'new')]);
    await record('om_new_after_rotate');
    expect(readEvents(path)[1]).toMatchObject({ toolFiles: [{ callId: 'new-call', file: 'tools/om_new_after_rotate-001.json' }] });
    expect(artifact(path, 'tools/om_new_after_rotate-001.json')).toMatchObject({ callId: 'new-call' });
  });

  it('P2-4: marks toolFilesTruncated when a supported transcript cannot be read', async () => {
    const path = prepare();
    appendTranscript([user('current request'), ...claudeTool('current-call', { command: 'some command' }, 'result')]);
    // A hardlink sibling raises nlink to 2; withTraceTranscript's nlink===1 anchor rejects the read.
    linkSync(transcript, transcript + '.hardlink');
    captureOncallTraceInput(session, 'om_native_open_failure', 'current request', 1);
    await record('om_native_open_failure');
    const event = readEvents(path)[0]!;
    expect(event).toMatchObject({ type: 'turn', inputFile: 'inputs/om_native_open_failure.json', toolFilesTruncated: true });
    expect(event).not.toHaveProperty('toolFiles');
    expect(existsSync(join(path, 'tools'))).toBe(false);
    expect(artifact(path, 'inputs/om_native_open_failure.json')).toMatchObject({ text: 'current request', source: 'dispatch' });
  });

  it('R4 P2-3: persists baseline-required when the checkpoint is unreadable and fails closed until refresh rebuilds it', async () => {
    const path = prepare();
    appendTranscript([user('legacy historical'), ...claudeTool('legacy-call', { command: 'legacy' }, 'legacy output')]);
    await record('om_legacy');
    expect(artifact(path, 'tools/om_legacy-001.json')).toMatchObject({ callId: 'legacy-call' });

    // Rewrite meta to the #4772 shape (no artifact cursor / new fields) and make the checkpoint read fail
    // via a hardlink (nlink===1 anchor rejects the transcript).
    const legacy = readMeta(path) as unknown as Record<string, unknown>;
    for (const field of ['artifactCursor', 'cliSessionId', 'transcriptPath', 'artifactBaselineRequired']) delete legacy[field];
    writeFileSync(join(path, 'meta.json'), JSON.stringify(legacy, null, 2));
    linkSync(transcript, transcript + '.hardlink');

    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    expect(readMeta(path).artifactBaselineRequired).toBe(true);

    // Readability returns; without a new ensure the settlement must fail closed instead of scan-zero
    // re-attributing the legacy history to the current turn.
    unlinkSync(transcript + '.hardlink');
    await record('om_after_checkpoint_failure');
    const failureEvent = readEvents(path).at(-1)!;
    expect(failureEvent).toMatchObject({ type: 'turn', toolFilesTruncated: true });
    expect(failureEvent).not.toHaveProperty('toolFiles');
    expect(existsSync(join(path, 'tools', 'om_after_checkpoint_failure-001.json'))).toBe(false);
    expect(existsSync(join(path, 'tools', 'om_legacy-001.json'))).toBe(true);

    // A later refresh with a readable checkpoint rebuilds the baseline and clears the requirement;
    // the next turn is then attributed normally.
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    const recoveredMeta = readMeta(path);
    expect(recoveredMeta.artifactBaselineRequired).toBeFalsy();
    expect(recoveredMeta.artifactCursor).toBeDefined();
    appendTranscript([user('current after recovery'), ...claudeTool('recovered-call', { command: 'now' }, 'ok')]);
    await record('om_after_recovery');
    expect(readEvents(path).at(-1)).toMatchObject({ toolFiles: [{ callId: 'recovered-call', file: 'tools/om_after_recovery-001.json' }] });
    expect(artifact(path, 'tools/om_after_recovery-001.json')).toMatchObject({ callId: 'recovered-call' });
  });

  it('R6 P2-2: a readable transcript rotation after settlement fails closed without a refresh', async () => {
    const path = prepare();
    appendTranscript([user('generation A prompt'), ...claudeTool('gen-a-call', { command: 'a' }, 'A result')]);
    await record('om_gen_a');
    expect(artifact(path, 'tools/om_gen_a-001.json')).toMatchObject({ callId: 'gen-a-call' });

    // Rotate to a readable generation B at the same path (new inode), with no ensure in between.
    renameSync(transcript, transcript + '.gen-a');
    appendTranscript([user('generation B prompt'), ...claudeTool('gen-b-call', { command: 'b' }, 'B result')]);
    await record('om_generation_b_without_refresh');

    const event = readEvents(path).at(-1)!;
    expect(event).toMatchObject({ type: 'turn', toolFilesTruncated: true });
    expect(event).not.toHaveProperty('toolFiles');
    expect(existsSync(join(path, 'tools', 'om_generation_b_without_refresh-001.json'))).toBe(false);
    // The rotated generation B call must not be published under the current turn.
    expect(readdirSync(join(path, 'tools'))).toEqual(['om_gen_a-001.json']);
  });

  it('R6 P2-3: with known dispatch text, a conflicting sole remaining native group stays unresolved', async () => {
    const path = prepare();
    appendTranscript([
      user('incident A prompt'), ...claudeTool('call-a', { command: 'a' }, 'A result'),
      user('incident B prompt'), ...claudeTool('call-b', { command: 'b' }, 'B result'),
    ]);
    captureOncallTraceInput(session, 'om_b', 'incident B prompt', 1);
    await record('om_b');
    expect(artifact(path, 'tools/om_b-001.json')).toMatchObject({ callId: 'call-b' });

    // C settles with no new native lines; its captured text differs from the only remaining group A.
    captureOncallTraceInput(session, 'om_c', 'completely different C prompt', 1);
    await record('om_c');
    const cEvent = readEvents(path).at(-1)!;
    expect(cEvent).toMatchObject({ type: 'turn', toolFilesTruncated: true });
    expect(cEvent).not.toHaveProperty('toolFiles');
    expect(existsSync(join(path, 'tools', 'om_c-001.json'))).toBe(false);
    expect(readdirSync(join(path, 'tools'))).toEqual(['om_b-001.json']);
  });

  it('R7 P2-4: a late second refresh after the first turn is written keeps the empty-first-generation baseline', async () => {
    const path = prepare(); // archive created with no transcript -> artifactBaselineEmpty=true
    // The worker writes the first turn before any settlement; a second refresh runs with the file already present.
    appendTranscript([user('first turn prompt'), ...claudeTool('first-turn-call', { command: 'first' }, 'first output')]);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBe(path);
    const afterLateRefresh = readMeta(path);
    expect(afterLateRefresh.artifactBaselineEmpty).toBe(true);
    expect(afterLateRefresh.artifactCursor).toBeUndefined();

    await record('om_first_after_late_refresh');
    const event = readEvents(path)[0]!;
    expect(event).toMatchObject({
      type: 'turn',
      inputFile: 'inputs/om_first_after_late_refresh.json',
      toolFiles: [{ callId: 'first-turn-call', file: 'tools/om_first_after_late_refresh-001.json' }],
    });
    expect(event).not.toHaveProperty('toolFilesTruncated');
    expect(artifact(path, 'inputs/om_first_after_late_refresh.json')).toMatchObject({ text: 'first turn prompt', source: 'transcript' });
    expect(artifact(path, 'tools/om_first_after_late_refresh-001.json')).toMatchObject({ callId: 'first-turn-call', status: 'ok' });
    // The successful first settlement consumes the sticky empty marker and advances the cursor.
    expect(readMeta(path).artifactBaselineEmpty).toBeFalsy();
    expect(readMeta(path).artifactCursor).toBeDefined();
  });

  it('bounds each UTF-8 event, drains every message, and closes only once', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 150 }, (_, i) => user(`${i} ${'长'.repeat(350)}`)));
    await record('om_long');
    await recordOncallTraceClosed({ bot, session, reason: 'user_closed', now: later });
    await recordOncallTraceClosed({ bot, session: { ...session }, reason: 'duplicate' });
    await record('om_after_close');
    const log = readFileSync(join(path, 'events.jsonl'), 'utf8');
    for (const line of log.trim().split('\n')) expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(64 * 1024);
    const events = readEvents(path);
    const turns = events.filter(event => event.type === 'turn');
    expect(turns.length).toBeGreaterThan(1);
    let offset = 0;
    let messageCount = 0;
    for (const event of turns) {
      const delta = event.conversationDelta as { fromOffset: number; throughOffset: number; messages: unknown[] };
      expect(delta.fromOffset).toBe(offset);
      offset = delta.throughOffset;
      messageCount += delta.messages.length;
    }
    expect({ offset, messageCount }).toEqual({ offset: 150, messageCount: 150 });
    expect(events.at(-1)).toEqual({ type: 'session_closed', at: later.toISOString(), reason: 'user_closed' });
    expect(readMeta(path)).toMatchObject({
      status: 'closed', closedAt: later.toISOString(), turnCount: 1, messageCursor: { offset: 150 },
    });
  });

  it('drains projection pages without skipping the first message beyond the page limit', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 201 }, (_, i) => user(`message ${i}`)));
    await record('om_page');
    let events = readEvents(path);
    expect(events).toHaveLength(2);
    expect(events.map(event => (event.conversationDelta as { messages: unknown[] }).messages.length)).toEqual([200, 1]);
    expect(events.map(event => event.conversationDelta)).toEqual([
      expect.objectContaining({ fromOffset: 0, throughOffset: 200 }),
      expect.objectContaining({ fromOffset: 200, throughOffset: 201 }),
    ]);
    expect(readMeta(path)).toMatchObject({ turnCount: 1, recordedTurnIds: [JSON.stringify(['om_page', 1])], messageCursor: { offset: 201 } });
    appendTranscript([user('message 201')]);
    await record('om_after_page');
    events = readEvents(path);
    expect(events.at(-1)?.conversationDelta).toMatchObject({
      fromOffset: 201, throughOffset: 202, messages: [expect.objectContaining({ text: 'message 201' })],
    });
  });

  it.each(['completed', 'torn'])('recovers a %s append when the final metadata update was interrupted', async shape => {
    const path = prepare();
    await record('om_prior');
    const metaPath = join(path, 'meta.json');
    const eventsPath = join(path, 'events.jsonl');
    const previous = readMeta(path);
    const before = readFileSync(eventsPath);
    await record('om_retry');
    const after = readFileSync(eventsPath);
    const tail = after.subarray(before.length);
    const progress = readMeta(path);
    writeFileSync(metaPath, JSON.stringify({
      ...previous,
      pendingAppend: {
        offset: before.length, bytes: tail.length,
        sha256: createHash('sha256').update(tail).digest('hex'), progress,
      },
    }));
    if (shape === 'torn') writeFileSync(eventsPath, after.subarray(0, before.length + 12));
    await record('om_retry');
    expect(readEvents(path).map(event => event.turnId)).toEqual(['om_prior', 'om_retry']);
    expect(readMeta(path)).toMatchObject({ turnCount: 2 });
    expect(readMeta(path)).not.toHaveProperty('pendingAppend');
  });

  it('keeps the same directory and history when an explicitly closed session resumes', async () => {
    const path = prepare();
    await record('om_before');
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    expect(readMeta(path).status).toBe('closed');
    expect(ensureSessionOncallTraceDir({ bot, session: { ...session }, protection, now: later })).toBe(path);
    expect(readMeta(path)).toMatchObject({ status: 'active', closedAt: null, turnCount: 1 });
    await record('om_resumed');
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'session_closed', 'turn']);
    expect(readMeta(path).turnCount).toBe(2);
  });

  it('keeps the 200 latest receipt keys without removing event history', async () => {
    const path = prepare();
    session.protectedResults = true;
    for (let i = 0; i < 202; i++) await record(`om_${i}`);
    await record('om_2');
    await record('om_201');
    expect(readMeta(path).recordedTurnIds).toHaveLength(200);
    expect(readMeta(path).turnCount).toBe(202);
    expect(readEvents(path)).toHaveLength(202);
  });

  it('fails softly for replaced directories and linked files, with no writes outside the root', async () => {
    const path = prepare();
    const outside = join(dir, 'outside');
    const sentinel = join(outside, 'external.jsonl');
    mkdirSync(outside);
    writeFileSync(sentinel, 'keep me');
    symlinkSync(sentinel, join(path, 'events.jsonl'));
    await record('om_blocked_file');
    await recordOncallTraceClosed({ bot, session, reason: 'closed' });
    expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
    expect(readMeta(path).turnCount).toBe(0);

    const displaced = path + '-old';
    renameSync(path, displaced);
    symlinkSync(outside, path);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
    await record('om_blocked_dir');
    await recordOncallTraceClosed({ bot, session, reason: 'closed' });
    expect(existsSync(join(outside, 'meta.json'))).toBe(false);
    expect(readMeta(displaced).status).toBe('active');

    bot.defaultOncall!.traceDir = join(dir, 'missing-root');
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
  });

  it('leaves an existing session trace unchanged when its binding or mode is disabled', async () => {
    const path = prepare();
    bot.defaultOncall!.enabled = false;
    await record('om_disabled');
    expect(existsSync(join(path, 'events.jsonl'))).toBe(false);
    expect(readMeta(path).turnCount).toBe(0);
  });

  it('rejects an oversized, valid meta file before opening events', async () => {
    const path = prepare();
    const oversized = JSON.stringify({ ...readMeta(path), padding: 'x'.repeat(600 * 1024) });
    writeFileSync(join(path, 'meta.json'), oversized);
    expect(ensureSessionOncallTraceDir({ bot, session, protection })).toBeUndefined();
    await record('om_oversized');
    await recordOncallTraceClosed({ bot, session, reason: 'closed' });
    expect(existsSync(join(path, 'events.jsonl'))).toBe(false);
    expect(readFileSync(join(path, 'meta.json'), 'utf8')).toBe(oversized);
  });

  it('serializes 80 settlements from four independent host writers', async () => {
    const path = prepare();
    const input = JSON.stringify({ ...session, protectedResults: true });
    const children = Array.from({ length: 4 }, (_, writer) => {
      const child = spawnTsEvalWithRepoImports(`
        import { loadBotConfigs, registerBot } from './src/bot-registry.js';
        import { recordOncallTraceTurn } from './src/services/oncall-trace.js';
        const [bot] = loadBotConfigs();
        registerBot(bot);
        const session = ${input};
        for (let i = 0; i < 20; i++) {
          await recordOncallTraceTurn({ bot, session, protection: { sessionHasProtection: () => false },
            turn: { turnId: 'om_' + ${writer} + '_' + i, dispatchAttempt: 1, status: 'completed' } });
        }
      `, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      let stderr = '';
      child.stderr?.on('data', chunk => { stderr += String(chunk); });
      return { closed: once(child, 'close'), stderr: () => stderr };
    });
    const results = await Promise.all(children.map(c => c.closed));
    // Keep child output visible: a swallowed lock timeout used to exit 0 while
    // dropping a settlement (CI observed 79/80). Every writer must succeed and
    // must not report a durable commit/lock failure.
    children.forEach((child, index) => {
      expect(results[index]).toEqual([0, null]);
      expect(child.stderr()).not.toMatch(/FILE_LOCK_TIMEOUT|record settled turn/i);
    });
    const events = readEvents(path);
    expect(events).toHaveLength(80);
    expect(new Set(events.map(event => event.turnId)).size).toBe(80);
    expect(readMeta(path).turnCount).toBe(80);
    expect(readMeta(path).recordedTurnIds).toHaveLength(80);
  }, 60_000);

  it('uses the production default lock budget: a live 7s holder is waited out (no env override)', async () => {
    const path = prepare();
    await record('om_before_default');
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lockPath = join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key);
    const lease = acquireFileLockSync(lockPath);
    // This guard must exercise the REAL default budget, not the env override,
    // so regressing DEFAULT_TRACE_LOCK_WAIT_MS back to 5s reliably goes red.
    const previousWait = process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS;
    delete process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS;
    const settled = record('om_default_budget');
    try {
      // Longer than the old fixed 5s give-up and past the stale age, but the
      // holder is live so the lock must be waited for, not broken/stolen.
      await new Promise(resolve => setTimeout(resolve, 7_000));
    } finally {
      lease.release();
      if (previousWait !== undefined) process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS = previousWait;
    }
    await expect(settled).resolves.toBeUndefined();
    const events = readEvents(path);
    expect(events.map(event => event.turnId)).toContain('om_default_budget');
    expect(events).toHaveLength(2);
  }, 30_000);

  it('keeps a cross-process settlement when a live writer holds the lock past the old 5s wait', async () => {
    const path = prepare();
    await record('om_before_starvation');
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lockPath = join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key);
    const lease = acquireFileLockSync(lockPath);
    const input = JSON.stringify({ ...session, protectedResults: true });
    // Cross-process check with an explicit budget and a hold long enough to
    // absorb bun/Node startup offset. The production-default guard is the
    // in-process test above; this one pins cross-process waiting + no steal.
    const child = spawnTsEvalWithRepoImports(`
      import { loadBotConfigs, registerBot } from './src/bot-registry.js';
      import { recordOncallTraceTurn } from './src/services/oncall-trace.js';
      const [bot] = loadBotConfigs();
      registerBot(bot);
      const session = ${input};
      await recordOncallTraceTurn({ bot, session, protection: { sessionHasProtection: () => false },
        turn: { turnId: 'om_starved', dispatchAttempt: 1, status: 'completed' } });
    `, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS: '20000' },
    });
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk); });
    // Attach the close listener synchronously: an early exit under the old
    // short budget must not be missed (which would hang the test to timeout).
    const closed = once(child, 'close');
    try {
      await new Promise(resolve => setTimeout(resolve, 9_000));
    } finally {
      lease.release();
    }
    const [code] = await closed;
    expect(code).toBe(0);
    expect(stderr).not.toMatch(/FILE_LOCK_TIMEOUT|record settled turn|broke stale lock/i);
    const events = readEvents(path);
    expect(events.map(event => event.turnId)).toContain('om_starved');
    expect(events).toHaveLength(2);
  }, 40_000);

  it('reclaims a trace lock left by a dead holder and still records', async () => {
    const path = prepare();
    await record('om_before_stale');
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lockTarget = join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key);
    const holder = spawnTsEvalWithRepoImports(`
      import { acquireFileLockSync } from './src/utils/file-lock.js';
      const lease = acquireFileLockSync(${JSON.stringify(lockTarget)});
      process.stdout.write('HELD\\n');
      setInterval(() => {}, 60_000);
    `, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('holder did not acquire lock')), 10_000);
      holder.stdout!.on('data', function onData(chunk: Buffer) {
        if (String(chunk).includes('HELD')) { clearTimeout(timer); holder.stdout!.off('data', onData); resolve(); }
      });
    });
    holder.kill('SIGKILL');
    await once(holder, 'close');
    // The stale-break respects a minimum lock age before reaping a dead PID.
    await new Promise(resolve => setTimeout(resolve, 300));
    await record('om_after_stale');
    const events = readEvents(path);
    expect(events.map(event => event.turnId)).toContain('om_after_stale');
    expect(events).toHaveLength(2);
  }, 30_000);

  it('propagates durable lock exhaustion instead of silently dropping the settlement', async () => {
    const path = prepare();
    await record('om_before_exhaustion');
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lockPath = join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key);
    const lease = acquireFileLockSync(lockPath);
    const previousWait = process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS;
    process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS = '150';
    try {
      await expect(record('om_exhausted')).rejects.toBeInstanceOf(Error);
      // Nothing was appended while the lock was unavailable.
      expect(readEvents(path)).toHaveLength(1);
    } finally {
      lease.release();
      if (previousWait === undefined) delete process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS;
      else process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS = previousWait;
    }
    // Once the lock is released the same turn records normally.
    await record('om_exhausted');
    expect(readEvents(path).map(event => event.turnId)).toContain('om_exhausted');
  }, 15_000);

  it('keeps the worker-facing best-effort seam non-rejecting under lock exhaustion', async () => {
    const path = prepare();
    await record('om_before_seam');
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lease = acquireFileLockSync(join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key));
    const previousWait = process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS;
    process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS = '150';
    try {
      // The worker-pool contract is fire-and-forget: the seam must contain the
      // durable failure (logged) instead of producing an unhandled rejection.
      await expect(recordOncallTraceTurnBestEffort({
        bot, session, protection, now: later,
        turn: { turnId: 'om_seam_dropped', dispatchAttempt: 1, status: 'completed' },
      })).resolves.toBeUndefined();
      expect(readEvents(path)).toHaveLength(1);
      await expect(recordOncallTraceClosedBestEffort({ bot, session, reason: 'closed', now: start }))
        .resolves.toBeUndefined();
    } finally {
      lease.release();
      if (previousWait === undefined) delete process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS;
      else process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS = previousWait;
    }
  }, 15_000);

  it('propagates session-close lock exhaustion with the same strict contract as turns', async () => {
    const path = prepare();
    await record('om_before_close_exhaustion');
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lease = acquireFileLockSync(join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key));
    const previousWait = process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS;
    process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS = '150';
    try {
      await expect(recordOncallTraceClosed({ bot, session, reason: 'closed', now: start }))
        .rejects.toBeInstanceOf(FileLockTimeoutError);
      // No session_closed event was appended while the lock was unavailable.
      expect(readEvents(path).map(event => event.type)).toEqual(['turn']);
    } finally {
      lease.release();
      if (previousWait === undefined) delete process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS;
      else process.env.BOTMUX_ONCALL_TRACE_LOCK_WAIT_MS = previousWait;
    }
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: start });
    expect(readEvents(path).map(event => event.type)).toContain('session_closed');
  }, 15_000);

  it('keeps existing archives writable after a root change and puts new sessions under the new root', async () => {
    const path = prepare();
    await record('om_before_root_change');
    const nextRoot = join(dir, 'trace-next');
    mkdirSync(nextRoot);
    bot.defaultOncall!.traceDir = nextRoot;
    const restored = { ...session };
    expect(ensureSessionOncallTraceDir({ bot, session: restored, protection })).toBe(path);
    await record('om_after_root_change', 1, restored);
    const nextPath = prepare({ ...session, sessionId: 'newtrace-other-id', oncallTraceDir: undefined, oncallTraceRoot: undefined });
    expect(dirname(dirname(nextPath))).toBe(nextRoot);
    delete bot.defaultOncall!.traceDir;
    await recordOncallTraceClosed({ bot, session: restored, reason: 'closed', now: later });
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'turn', 'session_closed']);
    expect(readMeta(path)).toMatchObject({ status: 'closed', turnCount: 2 });
  });

  it('resumes an interrupted continuation without counting the settlement twice', async () => {
    const path = prepare();
    captureOncallTraceInput(session, 'om_interrupted_page', 'original request', 1);
    appendTranscript(Array.from({ length: 201 }, (_, i) => user(`message ${i}`)));
    await record('om_interrupted_page');
    const eventsPath = join(path, 'events.jsonl');
    const completed = readFileSync(eventsPath, 'utf8');
    const finalMeta = readMeta(path) as OncallTraceMeta & {
      messageCursor: { transcript: string; offset: number; prefixSha256?: string };
    };
    const firstDelta = JSON.parse(completed.split('\n')[0]).conversationDelta as {
      messages: Array<{ id: string; text?: string; event?: { kind: string; intent?: object } }>;
    };
    let firstAnchor = 'oncall-trace-prefix-v1';
    for (const message of firstDelta.messages) {
      const messageHash = createHash('sha256').update(JSON.stringify([
        message.id, message.text, message.event?.kind, message.event?.intent,
      ])).digest('hex');
      firstAnchor = createHash('sha256').update(`${firstAnchor}:${messageHash}`).digest('hex');
    }
    writeFileSync(eventsPath, completed.split('\n')[0] + '\n');
    writeFileSync(join(path, 'meta.json'), JSON.stringify({
      ...finalMeta, messageCursor: { ...finalMeta.messageCursor, offset: 200, prefixSha256: firstAnchor },
    }));
    captureOncallTraceInput(session, 'om_interrupted_page', 'retry must preserve the first evidence', 1);
    await record('om_interrupted_page');
    const events = readEvents(path);
    expect(events).toHaveLength(2);
    expect(events[0]?.inputFile).toBe('inputs/om_interrupted_page.json');
    expect(events[1]).not.toHaveProperty('inputFile');
    expect(artifact(path, 'inputs/om_interrupted_page.json').text).toBe('original request');
    expect(events.map(event => event.conversationDelta)).toEqual([
      expect.objectContaining({ fromOffset: 0, throughOffset: 200 }),
      expect.objectContaining({ fromOffset: 200, throughOffset: 201 }),
    ]);
    expect(readMeta(path)).toMatchObject({
      turnCount: 1, recordedTurnIds: [JSON.stringify(['om_interrupted_page', 1])], messageCursor: { offset: 201 },
    });
  });

  it('round12 first record, normal append and same-turn continuation advance without markers', async () => {
    const path = prepare();
    appendTranscript([user('虚构第一条')]);
    await record('round12-normal');
    appendTranscript([user('虚构后补')]);
    await record('round12-normal');
    appendTranscript([user('虚构下一轮')]);
    await record('round12-next');
    const events = readEvents(path);
    expect(events.map(event => (event.conversationDelta as { replayThrough?: number }).replayThrough)).toEqual([undefined, undefined, undefined]);
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-normal')!.messages.map(message => message.text)).toEqual(['虚构第一条', '虚构后补']);
    expect(turns.find(turn => turn.turnId === 'round12-next')!.messages.map(message => message.text)).toEqual(['虚构下一轮']);
  });

  it('round12 failed projection does not reset replay and later new content remains readable', async () => {
    const path = prepare();
    appendTranscript([user('虚构旧内容')]); await record('round12-failure-old');
    await record('round12-failure', 1, { ...session, cliId: 'grok' });
    const failed = readEvents(path).find(event => event.turnId === 'round12-failure')!.conversationDelta as Record<string, unknown>;
    expect(failed).toMatchObject({ status: 'unsupported_cli', messages: [] });
    expect(failed).not.toHaveProperty('replayThrough');
    appendTranscript([user('虚构新内容')]); await record('round12-failure-new');
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-failure')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'round12-failure-new')!.messages.map(message => message.text)).toEqual(['虚构新内容']);
  });

  it('round12 partial shrink waits for a complete reset before capturing new messages', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 10 }, () => user('好')));
    await record('round12-partial-old');
    writeFileSync(transcript, Array.from({ length: 3 }, () => JSON.stringify(user('好'))).join('\n') + '\n{"unfinished":');
    await record('round12-partial-short');
    const partial = readEvents(path).find(event => event.turnId === 'round12-partial-short')!.conversationDelta as Record<string, unknown>;
    expect(partial).toMatchObject({ status: 'ok', partial: true, messages: [] });
    expect(partial).not.toHaveProperty('replayThrough');
    writeFileSync(transcript, Array.from({ length: 3 }, () => JSON.stringify(user('好'))).join('\n') + '\n');
    await record('round12-partial-complete');
    appendTranscript([user('好')]);
    await record('round12-partial-new');
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-partial-short')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'round12-partial-complete')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'round12-partial-new')!.messages.map(message => message.text)).toEqual(['好']);
  });

  it('round12 partial prefix drift has no marker and keeps distinct messages', async () => {
    const path = prepare();
    appendTranscript([user('旧甲'), user('旧乙')]); await record('round12-drift-old');
    writeFileSync(transcript, [user('新甲'), user('新乙')].map(entry => JSON.stringify(entry)).join('\n') + '\n{"unfinished":');
    await record('round12-drift-partial');
    const partial = readEvents(path).find(event => event.turnId === 'round12-drift-partial')!.conversationDelta as Record<string, unknown>;
    expect(partial).toMatchObject({ status: 'ok', partial: true, fromOffset: 0, throughOffset: 2 });
    expect(partial).not.toHaveProperty('replayThrough');
    writeFileSync(transcript, [user('新甲'), user('新乙'), user('新丙')].map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await record('round12-drift-new');
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-drift-partial')!.messages.map(message => message.text)).toEqual(['新甲', '新乙']);
    expect(turns.find(turn => turn.turnId === 'round12-drift-new')!.messages.map(message => message.text)).toEqual(['新丙']);
  });

  it('round12 full prefix drift marks replay and retains changed and later messages', async () => {
    const path = prepare();
    appendTranscript([user('虚构旧甲'), user('虚构相同')]); await record('round12-full-drift-old');
    writeFileSync(transcript, [user('虚构新甲'), user('虚构相同'), user('虚构新丙')]
      .map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await record('round12-full-drift-reset');
    appendTranscript([user('虚构新丁')]); await record('round12-full-drift-new');
    expect(readEvents(path).find(event => event.turnId === 'round12-full-drift-reset')!.conversationDelta)
      .toMatchObject({ fromOffset: 0, throughOffset: 3, replayThrough: 3 });
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-full-drift-reset')!.messages.map(message => message.text))
      .toEqual(['虚构新甲', '虚构新丙']);
    expect(turns.find(turn => turn.turnId === 'round12-full-drift-new')!.messages.map(message => message.text)).toEqual(['虚构新丁']);
  });

  it('round12 protected checkpoint closes replay and keeps the next identical message', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 100 }, () => user('好')));
    await record('round12-old');
    session.protectedResults = true;
    writeFileSync(transcript, Array.from({ length: 3 }, () => JSON.stringify(user('好'))).join('\n') + '\n');
    await record('round12-protected');
    session.protectedResults = false;
    await record('round12-checkpoint');
    appendTranscript([user('好')]);
    await record('round12-new');
    const events = readEvents(path);
    expect(events.find(event => event.turnId === 'round12-protected')).toMatchObject({ type: 'turn_redacted' });
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-new')!.messages.map(message => message.text)).toEqual(['好']);
    expect(events.find(event => event.turnId === 'round12-checkpoint')!.conversationDelta)
      .toMatchObject({ fromOffset: 3, throughOffset: 3, replayThrough: 3, messages: [] });
    expect(turns.find(turn => turn.turnId === 'round12-checkpoint')!.messages).toHaveLength(0);
  });

  it('round12 protected recovery waits for a complete projection before recording new content', async () => {
    const path = prepare();
    appendTranscript([user('虚构旧消息')]); await record('round12-gap-old');
    session.protectedResults = true;
    appendTranscript([user('虚构受保护内容')]); await record('round12-gap-protected');
    session.protectedResults = false;
    appendFileSync(transcript, '{"unfinished":');
    await record('round12-gap-partial');
    const partial = readEvents(path).find(event => event.turnId === 'round12-gap-partial')!.conversationDelta as Record<string, unknown>;
    expect(partial).toMatchObject({ status: 'ok', partial: true, messages: [] });
    expect(partial).not.toHaveProperty('replayThrough');
    writeFileSync(transcript, [user('虚构旧消息'), user('虚构受保护内容')].map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await record('round12-gap-complete');
    appendTranscript([user('虚构新消息')]); await record('round12-gap-new');
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-gap-partial')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'round12-gap-complete')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'round12-gap-new')!.messages.map(message => message.text)).toEqual(['虚构新消息']);
    expect(readFileSync(join(path, 'events.jsonl'), 'utf8')).not.toContain('虚构受保护内容');
  });

  it('round12 repeated protected receipt does not clear the gap before a later checkpoint', async () => {
    const path = prepare();
    appendTranscript([user('虚构旧消息')]); await record('round12-repeat-old');
    session.protectedResults = true;
    appendTranscript([user('虚构受保护消息')]); await record('round12-repeat-protected');
    await record('round12-repeat-protected');
    session.protectedResults = false;
    await record('round12-repeat-protected');
    expect(readEvents(path).filter(event => event.turnId === 'round12-repeat-protected')).toHaveLength(1);
    expect(readMeta(path)).toMatchObject({ protectedGap: true });
    await record('round12-repeat-checkpoint');
    appendTranscript([user('虚构新消息')]); await record('round12-repeat-new');
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-repeat-checkpoint')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'round12-repeat-new')!.messages.map(message => message.text)).toEqual(['虚构新消息']);
    expect(readFileSync(join(path, 'events.jsonl'), 'utf8')).not.toContain('虚构受保护消息');
  });

  it('round12 retention recovery waits for a complete projection before recording new content', async () => {
    const path = prepare();
    appendTranscript([user('虚构过期内容')]); await record('round12-expiry-old');
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    const closed = { ...session, status: 'closed' as const, closedAt: later.toISOString() };
    bot.defaultOncall!.traceRetentionDays = 7;
    await expireOncallTraces(bot, [closed], () => closed, later.getTime() + 8 * 86400000);
    expect(prepare()).toBe(path);
    appendFileSync(transcript, '{"unfinished":');
    await record('round12-expiry-partial');
    const partial = readEvents(path).find(event => event.turnId === 'round12-expiry-partial')!.conversationDelta as Record<string, unknown>;
    expect(partial).toMatchObject({ status: 'ok', partial: true, messages: [] });
    expect(partial).not.toHaveProperty('replayThrough');
    writeFileSync(transcript, JSON.stringify(user('虚构过期内容')) + '\n');
    await record('round12-expiry-complete');
    appendTranscript([user('虚构新消息')]); await record('round12-expiry-new');
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-expiry-partial')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'round12-expiry-complete')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'round12-expiry-new')!.messages.map(message => message.text)).toEqual(['虚构新消息']);
    expect(readFileSync(join(path, 'events.jsonl'), 'utf8')).not.toContain('虚构过期内容');
  });

// Insert in Oncall session trace files describe.
  it('round12 checkpoint then partial reset does not re-extract old positions', async () => {
    const path = prepare();
    const old = Array.from({ length: 100 }, (_, i) => user(`虚构旧${i}`));
    appendTranscript(old); await record('independent-old');
    session.protectedResults = true;
    writeFileSync(transcript, old.slice(0, 3).map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await record('independent-protected');
    session.protectedResults = false;
    await record('independent-checkpoint');
    appendTranscript([user('虚构新消息')]); await record('independent-new');
    writeFileSync(transcript, old.map(entry => JSON.stringify(entry)).join('\n') + '\n{"unfinished":');
    await record('independent-partial');
    const events = readEvents(path);
    const delta = events.find(event => event.turnId === 'independent-partial')!.conversationDelta as Record<string, unknown>;
    expect(delta).toMatchObject({ status: 'ok', partial: true, fromOffset: 0, throughOffset: 100 });
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    const repeated = turns.find(turn => turn.turnId === 'independent-partial')!.messages;
    expect(repeated).toHaveLength(0);
  });


// Insert in Oncall session trace files describe.
  it('round12 consecutive checkpoints keep distinct new text during full reset', async () => {
    const path = prepare();
    const old = [user('虚构旧零'), user('虚构旧一'), user('虚构旧二')];
    appendTranscript(old); await record('double-old');
    session.protectedResults = true;
    writeFileSync(transcript, old.slice(0, 2).map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await record('double-protected-a');
    session.protectedResults = false; await record('double-checkpoint-a');
    appendTranscript([user('虚构公开二')]); await record('double-visible');
    session.protectedResults = true; await record('double-protected-b');
    session.protectedResults = false; await record('double-checkpoint-b');
    writeFileSync(transcript, [old[0], old[1], user('虚构全新二')].map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await record('double-reset');
    const events = readEvents(path);
    expect(events.find(event => event.turnId === 'double-reset')!.conversationDelta)
      .toMatchObject({ status: 'ok', fromOffset: 0, throughOffset: 3, replayThrough: 3 });
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'double-visible')!.messages.map(message => message.text)).toEqual(['虚构公开二']);
    const observed = turns.find(turn => turn.turnId === 'double-reset')!.messages.map(message => message.text);
    expect(observed).toEqual(['虚构全新二']);
  });


// Insert in Oncall session trace files describe.
  it('round12 reset before checkpoint preserves all earlier versions', async () => {
    const path = prepare();
    const old = Array.from({length: 10}, (_, i) => user(`虚构初始${i}`));
    appendTranscript(old); await record('history-old');
    const changed = old.slice(); changed[3] = user('虚构替代值');
    writeFileSync(transcript, changed.map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await record('history-changed');
    session.protectedResults = true;
    writeFileSync(transcript, old.slice(0,3).map(entry => JSON.stringify(entry)).join('\n') + '\n');
    await record('history-protected');
    session.protectedResults = false; await record('history-checkpoint');
    appendTranscript([user('虚构检查点后新值')]); await record('history-new');
    writeFileSync(transcript, old.map(entry => JSON.stringify(entry)).join('\n') + '\n{"unfinished":');
    await record('history-partial');
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    const repeated = turns.find(turn => turn.turnId === 'history-partial')!.messages.map(message => message.text);
    expect(repeated).toEqual([]);
  });


  it('round12 retention checkpoint closes a previous replay after real cleanup', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 100 }, () => user('好')));
    await record('round12-expired');
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: later });
    const closed = { ...session, status: 'closed' as const, closedAt: later.toISOString() };
    bot.defaultOncall!.traceRetentionDays = 7;
    await expireOncallTraces(bot, [closed], () => closed, later.getTime() + 8 * 86400000);
    expect(prepare()).toBe(path);
    writeFileSync(transcript, JSON.stringify(user('好')) + '\n');
    await record('round12-retention-first');
    appendTranscript(Array.from({ length: 99 }, () => user('好')));
    await record('round12-retention-visible');
    writeFileSync(transcript, Array.from({ length: 3 }, () => JSON.stringify(user('好'))).join('\n') + '\n');
    await record('round12-retention-checkpoint');
    appendTranscript([user('好')]);
    await record('round12-retention-new');
    const events = readEvents(path);
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'round12-retention-new')!.messages.map(message => message.text)).toEqual(['好']);
    expect(events.find(event => event.turnId === 'round12-retention-checkpoint')!.conversationDelta)
      .toMatchObject({ fromOffset: 3, throughOffset: 3, replayThrough: 3, messages: [] });
  });

  it('round11 retains an identical new message after a real transcript shrink', async () => {
    session.chatDisplayName = 'replayThrough';
    const path = prepare();
    appendTranscript(Array.from({ length: 100 }, () => user('好')));
    await record('om_old');
    writeFileSync(transcript, Array.from({ length: 3 }, () => JSON.stringify(user('好'))).join('\n') + '\n');
    await record('om_shrink');
    appendTranscript([user('好')]);
    await record('om_new');
    const events = readEvents(path);
    expect(events[1]?.conversationDelta).toMatchObject({ fromOffset: 0, throughOffset: 3, replayThrough: 3 });
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'om_shrink')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'om_new')!.messages.map(message => message.text)).toEqual(['好']);
    for (const line of readFileSync(join(path, 'events.jsonl'), 'utf8').trim().split('\n')) {
      expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(64 * 1024);
    }
    expect(await readOncallTraces(bot, [session], protection, session.sessionId)).toMatchObject({ row: { sessionId: session.sessionId } });
    const out = join(dir, 'fictional-trace-export.json');
    const result = await runTraceCommand(['export', '--dir', join(dir, 'trace'), '--out', out, '--json'], {
      isBlockedInSession: false, stdout: () => {}, stderr: () => {}, salt: Buffer.alloc(32, 4),
    });
    expect(result).toBe(0);
    const bundle = JSON.parse(readFileSync(out, 'utf8')) as TraceBundleV1;
    expect(bundle.redacted).toBe(true);
    expect(bundle.traces[0]!.events.some(event =>
      (event.conversationDelta as { replayThrough?: number } | undefined)?.replayThrough === 3)).toBe(true);
  });

  it('round11 resumes a multi-record replay after an interrupted write', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 300 }, () => user('好')));
    await record('om_long_old');
    const old = readFileSync(join(path, 'events.jsonl'), 'utf8');
    writeFileSync(transcript, Array.from({ length: 201 }, () => JSON.stringify(user('好'))).join('\n') + '\n');
    await record('om_long_reset');
    const finalMeta = readMeta(path) as OncallTraceMeta & { messageCursor: { transcript: string; offset: number; prefixSha256?: string } };
    const newLines = readFileSync(join(path, 'events.jsonl'), 'utf8').slice(old.length).trim().split('\n');
    expect(newLines.length).toBeGreaterThan(1);
    const first = JSON.parse(newLines[0]!).conversationDelta as {
      fromOffset: number; throughOffset: number; replayThrough: number;
      messages: Array<{ id: string; text?: string; event?: { kind: string; intent?: object } }>;
    };
    expect(first).toMatchObject({ fromOffset: 0, replayThrough: 201 });
    let anchor = 'oncall-trace-prefix-v1';
    for (const message of first.messages) {
      const hash = createHash('sha256').update(JSON.stringify([message.id, message.text, message.event?.kind, message.event?.intent])).digest('hex');
      anchor = createHash('sha256').update(`${anchor}:${hash}`).digest('hex');
    }
    writeFileSync(join(path, 'events.jsonl'), old + newLines[0] + '\n');
    writeFileSync(join(path, 'meta.json'), JSON.stringify({ ...finalMeta,
      messageCursor: { ...finalMeta.messageCursor, offset: first.throughOffset, prefixSha256: anchor } }));
    await record('om_long_reset');
    appendTranscript([user('好')]);
    await record('om_long_new');
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'om_long_reset')!.messages).toHaveLength(0);
    expect(turns.find(turn => turn.turnId === 'om_long_new')!.messages.map(message => message.text)).toEqual(['好']);
  });

  it('round11 budgets the reset marker within each bounded UTF-8 event', async () => {
    const path = prepare();
    const text = '虚'.repeat(400);
    appendTranscript(Array.from({ length: 200 }, () => user(text)));
    await record('om_budget_old');
    const before = readEvents(path).length;
    writeFileSync(transcript, Array.from({ length: 150 }, () => JSON.stringify(user(text))).join('\n') + '\n');
    await record('om_budget_reset');
    const lines = readFileSync(join(path, 'events.jsonl'), 'utf8').trim().split('\n').slice(before);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(64 * 1024);
    const deltas = lines.map(line => JSON.parse(line).conversationDelta as { replayThrough?: number; throughOffset: number });
    expect(deltas[0]!.replayThrough).toBe(150);
    expect(deltas.slice(1).every(delta => delta.replayThrough === undefined)).toBe(true);
    expect(deltas.at(-1)!.throughOffset).toBe(150);
  });

  it('round11 leaves partial resets unmarked and keeps older messages out after the rest is read', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 100 }, () => user('好')));
    await record('om_partial_old');
    const originalTranscript = transcript;
    const workingDir = join(dir, 'partial-project');
    mkdirSync(workingDir);
    transcript = join(homedir(), '.claude', 'projects', workingDir.replace(/[^A-Za-z0-9-]/g, '-'), `${session.cliSessionId}.jsonl`);
    try {
      appendTranscript(Array.from({ length: 50 }, () => user('好')));
      appendFileSync(transcript, '{"unfinished":');
      const moved = { ...session, workingDir };
      await record('om_partial_reset', 1, moved);
      const delta = readEvents(path).at(-1)!.conversationDelta as Record<string, unknown>;
      expect(delta).toMatchObject({ status: 'ok', partial: true, fromOffset: 0, throughOffset: 50 });
      expect(delta).not.toHaveProperty('replayThrough');
      writeFileSync(transcript, Array.from({ length: 100 }, () => JSON.stringify(user('好'))).join('\n') + '\n');
      await record('om_partial_rest', 1, moved);
      appendTranscript([user('新消息')]);
      await record('om_partial_new', 1, moved);
      const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
      expect(turns.find(turn => turn.turnId === 'om_partial_reset')!.messages).toHaveLength(0);
      expect(turns.find(turn => turn.turnId === 'om_partial_rest')!.messages).toHaveLength(0);
      expect(turns.find(turn => turn.turnId === 'om_partial_new')!.messages.map(message => message.text)).toEqual(['新消息']);
    } finally { rmSync(dirname(originalTranscript), { recursive: true, force: true }); }
  });

  it('round11 preserves older messages across interrupted replay and partial reset', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 300 }, () => user('虚构')));
    await record('fiction_old');
    const old = readFileSync(join(path, 'events.jsonl'), 'utf8');
    writeFileSync(transcript, Array.from({ length: 201 }, () => JSON.stringify(user('虚构'))).join('\n') + '\n');
    await record('fiction_marked');
    const finalMeta = readMeta(path) as OncallTraceMeta & { messageCursor: { transcript: string; offset: number; prefixSha256?: string } };
    const firstLine = readFileSync(join(path, 'events.jsonl'), 'utf8').slice(old.length).trim().split('\n')[0]!;
    const first = JSON.parse(firstLine).conversationDelta;
    expect(first.replayThrough).toBe(201);
    expect(first.throughOffset).toBeLessThan(201);
    let anchor = 'oncall-trace-prefix-v1';
    for (const message of first.messages) {
      const hash = createHash('sha256').update(JSON.stringify([message.id, message.text, message.event?.kind, message.event?.intent])).digest('hex');
      anchor = createHash('sha256').update(`${anchor}:${hash}`).digest('hex');
    }
    writeFileSync(join(path, 'events.jsonl'), old + firstLine + '\n');
    writeFileSync(join(path, 'meta.json'), JSON.stringify({ ...finalMeta, messageCursor: { ...finalMeta.messageCursor, offset: first.throughOffset, prefixSha256: anchor } }));
    const originalTranscript = transcript;
    const workingDir = join(dir, 'fiction-project');
    mkdirSync(workingDir);
    transcript = join(homedir(), '.claude', 'projects', workingDir.replace(/[^A-Za-z0-9-]/g, '-'), `${session.cliSessionId}.jsonl`);
    try {
      appendTranscript(Array.from({ length: 50 }, () => user('虚构')));
      appendFileSync(transcript, '{"unfinished":');
      const moved = { ...session, workingDir };
      await record('fiction_partial', 1, moved);
      writeFileSync(transcript, Array.from({ length: 201 }, () => JSON.stringify(user('虚构'))).join('\n') + '\n');
      await record('fiction_complete', 1, moved);
      const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
      expect(turns.find(turn => turn.turnId === 'fiction_complete')!.messages).toHaveLength(0);
    } finally { rmSync(dirname(originalTranscript), { recursive: true, force: true }); }
  });


  it('round11 marks consecutive complete shrinks independently', async () => {
    const path = prepare();
    appendTranscript(Array.from({ length: 10 }, () => user('好')));
    await record('om_two_old');
    writeFileSync(transcript, Array.from({ length: 6 }, () => JSON.stringify(user('好'))).join('\n') + '\n');
    await record('om_two_first');
    writeFileSync(transcript, Array.from({ length: 3 }, () => JSON.stringify(user('好'))).join('\n') + '\n');
    await record('om_two_second');
    appendTranscript([user('好')]);
    await record('om_two_new');
    const events = readEvents(path);
    expect(events.find(event => event.turnId === 'om_two_first')!.conversationDelta).toMatchObject({ replayThrough: 6 });
    expect(events.find(event => event.turnId === 'om_two_second')!.conversationDelta).toMatchObject({ replayThrough: 3 });
    const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
    expect(turns.find(turn => turn.turnId === 'om_two_new')!.messages.map(message => message.text)).toEqual(['好']);
  });

  it('replays a transcript that shrank within the same resolved path', async () => {
    const path = prepare();
    appendTranscript([user('old first'), user('old second'), user('old third')]);
    await record('om_before_rewind');
    writeFileSync(transcript, JSON.stringify(user('after rewind')) + '\n');
    await record('om_after_rewind');
    expect(readEvents(path)[1]).toMatchObject({
      conversationDelta: {
        fromOffset: 0, throughOffset: 1,
        messages: [expect.objectContaining({ text: 'after rewind' })],
      },
    });
  });

  it('replays a same-path replacement whose new projection is longer than the old offset', async () => {
    const path = prepare();
    appendTranscript([user('old zero'), user('old one'), user('old two')]);
    await record('om_before_replace');
    writeFileSync(transcript, ['new zero', 'new one', 'new two', 'new three']
      .map(text => JSON.stringify(user(text))).join('\n') + '\n');
    await record('om_after_replace');
    expect(readEvents(path)[1]).toMatchObject({
      conversationDelta: {
        fromOffset: 0, throughOffset: 4,
        messages: [
          expect.objectContaining({ text: 'new zero' }), expect.objectContaining({ text: 'new one' }),
          expect.objectContaining({ text: 'new two' }), expect.objectContaining({ text: 'new three' }),
        ],
      },
    });
  });

  it('replays when earlier content changes even if the last consumed message is preserved', async () => {
    const path = prepare();
    appendTranscript([user('old zero'), user('stable one')]);
    await record('om_before_preserved_anchor');
    writeFileSync(transcript, ['new zero', 'stable one', 'new two']
      .map(text => JSON.stringify(user(text))).join('\n') + '\n');
    await record('om_after_preserved_anchor');
    expect(readEvents(path)[1]).toMatchObject({
      conversationDelta: {
        fromOffset: 0, throughOffset: 3,
        messages: [
          expect.objectContaining({ text: 'new zero' }), expect.objectContaining({ text: 'stable one' }),
          expect.objectContaining({ text: 'new two' }),
        ],
      },
    });
  });

  it('infers the original root for a legacy directory-only row after a root edit', async () => {
    const path = prepare();
    await record('om_legacy_before');
    const legacy = { ...session, oncallTraceRoot: undefined };
    bot.defaultOncall!.traceDir = join(dir, 'trace-after-legacy');
    mkdirSync(bot.defaultOncall!.traceDir);
    expect(ensureSessionOncallTraceDir({ bot, session: legacy, protection })).toBe(path);
    await record('om_legacy_after', 1, legacy);
    await recordOncallTraceClosed({ bot, session: legacy, reason: 'closed', now: later });
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'turn', 'session_closed']);
    expect(readMeta(path)).toMatchObject({ status: 'closed', turnCount: 2 });
  });

  it('marks unavailable projections and leaves an over-budget transcript cursor untouched', async () => {
    const path = prepare();
    await record('om_unsupported', 1, { ...session, cliId: 'grok' });
    appendTranscript([user('initial request')]);
    await record('om_initial');
    truncateSync(transcript, 33 * 1024 * 1024);
    await record('om_oversized_transcript');
    const [unsupported, , oversized] = readEvents(path);
    expect(unsupported).toMatchObject({ status: 'success', conversationDelta: { status: 'unsupported_cli', messages: [] } });
    expect(oversized).toMatchObject({ status: 'success', toolFilesTruncated: true, conversationDelta: { status: 'ok', partial: true, fromOffset: 1, throughOffset: 1, messages: [] } });
    expect(readMeta(path)).toMatchObject({ messageCursor: { offset: 1 } });
  });

  it('resets the transcript cursor on a project move even if the native ID stays fixed', async () => {
    const path = prepare();
    appendTranscript([user('project A first'), user('project A second'), user('project A third')]);
    await record('om_project_a');
    const originalTranscript = transcript;
    const workingDir = join(dir, 'other-project');
    mkdirSync(workingDir);
    transcript = join(homedir(), '.claude', 'projects', workingDir.replace(/[^A-Za-z0-9-]/g, '-'),
      `${session.cliSessionId}.jsonl`);
    try {
      appendTranscript([user('project B first')]);
      await record('om_project_b', 1, { ...session, workingDir });
      expect(readEvents(path)[1]).toMatchObject({
        conversationDelta: { fromOffset: 0, throughOffset: 1, messages: [expect.objectContaining({ text: 'project B first' })] },
      });
      expect(readMeta(path).workingDir).toBe(workingDir);
    } finally { rmSync(dirname(originalTranscript), { recursive: true, force: true }); }
  });

  it('resets the cursor when the resolver switches transcript files within one cwd', async () => {
    const path = prepare();
    appendTranscript([user('global first'), user('global second')]);
    await record('om_global');
    const originalTranscript = transcript;
    const project = session.workingDir!.replace(/[^A-Za-z0-9-]/g, '-');
    const claudeHome = join(botHomePath(dirname(process.env.SESSION_DATA_DIR!), bot.larkAppId), 'claude');
    transcript = join(claudeHome, 'projects', project, `${session.cliSessionId}.jsonl`);
    try {
      appendTranscript([user('global first'), user('global second'), user('sandbox third'), user('sandbox fourth')]);
      await record('om_sandbox');
      expect(readEvents(path)[1]).toMatchObject({
        conversationDelta: {
          fromOffset: 0, throughOffset: 4, replayThrough: 4,
          messages: [
            expect.objectContaining({ text: 'global first' }), expect.objectContaining({ text: 'global second' }),
            expect.objectContaining({ text: 'sandbox third' }), expect.objectContaining({ text: 'sandbox fourth' }),
          ],
        },
      });
      const turns = parseMemoryTraceTurns(readFileSync(join(path, 'events.jsonl'), 'utf8')).turns;
      expect(turns.find(turn => turn.turnId === 'om_sandbox')!.messages.map(message => message.text))
        .toEqual(['sandbox third', 'sandbox fourth']);
    } finally { rmSync(dirname(originalTranscript), { recursive: true, force: true }); }
  });

  it('labels a conversation delta independently of out-of-order settlement IDs', async () => {
    const path = prepare();
    appendTranscript([user('native A'), user('native B')]);
    await record('om_b');
    await record('om_a');
    const [b, a] = readEvents(path);
    expect(b).not.toHaveProperty('messages');
    expect(b).toMatchObject({ turnId: 'om_b', conversationDelta: {
      fromOffset: 0, throughOffset: 2,
      messages: [expect.objectContaining({ text: 'native A' }), expect.objectContaining({ text: 'native B' })],
    } });
    expect(a).toMatchObject({ turnId: 'om_a', conversationDelta: { fromOffset: 2, throughOffset: 2, messages: [] } });
  });

  it('refreshes the effective model at settlement without a new worker allocation', async () => {
    const path = prepare();
    expect(readMeta(path).model).toBe('model-fixture');
    await record('om_model_changed', 1, { ...session, model: 'model-after-respawn' });
    expect(readMeta(path).model).toBe('model-after-respawn');
  });

  it('clears a stale launch model when an in-worker restart returns to the CLI default', async () => {
    const path = prepare();
    expect(readMeta(path).model).toBe('model-fixture');
    await record('om_model_cleared', 1, { ...session, model: undefined });
    expect(readMeta(path).model).toBeUndefined();
  });

  it('queues reactivation before later settlements when another writer holds the lock', async () => {
    const path = prepare();
    await record('om_before_close');
    await recordOncallTraceClosed({ bot, session, reason: 'closed', now: start });
    const key = createHash('sha256').update(JSON.stringify([bot.larkAppId, session.sessionId])).digest('hex');
    const lease = acquireFileLockSync(join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key));
    let settled: Promise<void>;
    try {
      expect(ensureSessionOncallTraceDir({ bot, session, protection, stillActive: () => true, now: later })).toBe(path);
      settled = record('om_reopened');
      expect(readMeta(path)).toMatchObject({ status: 'closed', turnCount: 1 });
    } finally { lease.release(); }
    await settled;
    expect(readMeta(path)).toMatchObject({ status: 'active', turnCount: 2, closedAt: null });
    expect(readEvents(path).map(event => event.type)).toEqual(['turn', 'session_closed', 'turn']);
  });
});

it('scrubs direct, assigned and encoded URL secrets without removing ordinary terms', () => {
  const text = 'https://host/trace?logid=123&region=cn&%41uTh=secret&pwd=hidden&sig=hidden&credential=hidden&t=tiny&x=%73k-abcdefghijk&y=good#step '
    + 'https://host/trace?event=ready&t=longpass --keyword om_log keypoint: keep LARK_APP_SECRET="two words" '
    + 'xoxb-abcdefghijk AKIA1234567890ABCDEF github_pat_abcdefghijklmnopqrstuv eyJabcdefgh.abcdefghi.signature';
  expect(scrubTraceArtifactText(text)).toBe(
    'https://host/trace?logid=123&region=cn&%41uTh=<redacted>&pwd=<redacted>&sig=<redacted>&credential=<redacted>&t=tiny&x=<redacted>&y=good#step '
    + 'https://host/trace?event=ready&t=<redacted> --keyword om_log keypoint: keep LARK_APP_SECRET="<redacted>" '
    + '<redacted> <redacted> <redacted> <redacted>',
  );
  expect(scrubTraceArtifactText('password="first https://host/path tail" https://user:pass@host/t?ok=yes&amp;token=hide'))
    .toBe('password="<redacted>" https://<redacted>@host/t?ok=yes&amp;token=<redacted>');
  const dense = 'keyword keypoint authorizationish '.repeat(30_000);
  expect(scrubTraceArtifactText(dense)).toBe(dense);
});

it('P2-2/P2-3: newline-spanning auth credentials and common secret keys stay redacted', () => {
  // P2-2: Bearer/Basic credentials may sit on the next line (LF / CRLF).
  expect(scrubTraceArtifactText('Bearer\nabcdefghij')).toBe('<redacted>');
  expect(scrubTraceArtifactText('Bearer\r\nabcdefghij')).toBe('<redacted>');
  expect(scrubTraceArtifactText('Basic\nQWxhZGRpbjpvcGVuIHNlc2FtZQ==')).toBe('<redacted>');
  expect(scrubTraceArtifactText('Authorization: Bearer\nopaque-credential')).toBe('Authorization: <redacted>');
  expect(scrubTraceArtifactText('Authorization: Basic\ndXNlcjpwYXNz')).toBe('Authorization: <redacted>');

  // P2-3: camelCase / snake_case common credential keys must classify as secret,
  // while ordinary words containing "key" as a prefix stay non-secret.
  for (const key of ['accessToken', 'refreshToken', 'sessionToken', 'privateKey', 'private_key', 'aws_secret_access_key']) {
    expect(isTraceSecretKey(key)).toBe(true);
  }
  expect(isTraceSecretKey('keyword')).toBe(false);
  expect(isTraceSecretKey('keypoint')).toBe(false);

  const encoded = encodeTraceArtifact(
    { schemaVersion: 1, turnId: 'om_p2_keys' },
    { input: {
      accessToken: 'opaque-access', refreshToken: 'opaque-refresh', sessionToken: 'opaque-session',
      privateKey: 'opaque-pk', private_key: 'opaque-pk2', aws_secret_access_key: 'opaque-aws', keyword: 'keep-word',
    } },
  );
  const saved = JSON.parse(encoded) as { input: Record<string, string> };
  expect(saved.input).toMatchObject({
    accessToken: '<redacted>', refreshToken: '<redacted>', sessionToken: '<redacted>',
    privateKey: '<redacted>', private_key: '<redacted>', aws_secret_access_key: '<redacted>', keyword: 'keep-word',
  });

  const assigned = scrubTraceArtifactText('accessToken=opaque-access privateKey=opaque-private');
  expect(assigned).not.toContain('opaque-access');
  expect(assigned).not.toContain('opaque-private');

  const url = scrubTraceArtifactText('https://h/t?accessToken=opaque-access&private_key=opaque-pk&logid=keep');
  expect(url).toContain('logid=keep');
  expect(url).not.toContain('opaque-access');
  expect(url).not.toContain('opaque-pk');
});

it('keeps public FG names in trace artifacts and still scrubs credential values', () => {
  const input = {
    featureKey: 'lark.suite.demo.foo',
    feature_key: 'sk-fixture123456',
    apiKey: 'opaque-api-key',
    command: '--feature-key lark.suite.demo.foo --feature-key sk-fixture123456 --token abc123secret',
  };
  const encoded = encodeTraceArtifact({ schemaVersion: 1, turnId: 'om_fg' }, { input });
  expect(JSON.parse(encoded).input).toEqual({
    featureKey: input.featureKey,
    feature_key: '<redacted>',
    apiKey: '<redacted>',
    command: '--feature-key lark.suite.demo.foo --feature-key <redacted> --token <redacted>',
  });
});

it('R4 P2: trace credential/signature/authorization families normalize camelCase and separator whitespace crosses newlines', () => {
  // R3 P2-1: the trace-owned families need the same camel/digit normalization as the shared classifier.
  for (const key of ['userCredential', 'requestSignature', 'proxyAuthorization']) {
    expect(isTraceSecretKey(key)).toBe(true);
  }
  expect(isTraceSecretKey('keyword')).toBe(false);
  expect(isTraceSecretKey('keypoint')).toBe(false);
  expect(isTraceSecretKey('authorizationish')).toBe(false);

  const encoded = encodeTraceArtifact(
    { schemaVersion: 1, turnId: 'om_r4_keys' },
    { input: {
      userCredential: 'opaque-user', requestSignature: 'opaque-sig', proxyAuthorization: 'opaque-auth',
    } },
  );
  const saved = JSON.parse(encoded) as { input: Record<string, string> };
  expect(saved.input).toMatchObject({
    userCredential: '<redacted>', requestSignature: '<redacted>', proxyAuthorization: '<redacted>',
  });

  const assigned = scrubTraceArtifactText('userCredential=opaque-user requestSignature=opaque-sig');
  expect(assigned).not.toContain('opaque-user');
  expect(assigned).not.toContain('opaque-sig');

  const url = scrubTraceArtifactText('https://h/t?proxyAuthorization=opaque-auth&logid=keep');
  expect(url).toContain('logid=keep');
  expect(url).not.toContain('opaque-auth');

  // R3 P2-2: whitespace after an assignment separator may cross LF/CRLF, including a quoted JSON value
  // and a folded Authorization header value.
  expect(scrubTraceArtifactText('"accessToken":\n"opaque-access"')).toBe('"accessToken":\n"<redacted>"');
  expect(scrubTraceArtifactText('Authorization:\r\n opaque-credential')).toBe('Authorization:\r\n <redacted>');
  expect(scrubTraceArtifactText('accessToken=\n"opaque-next"')).toBe('accessToken=\n"<redacted>"');

  // Empty value at end of input must be a no-op (no crash, no over-consumption).
  expect(scrubTraceArtifactText('accessToken=')).toBe('accessToken=');
  expect(scrubTraceArtifactText('userCredential:')).toBe('userCredential:');
});

it('R6 P2: whitespace before the assignment separator may cross LF/CRLF', () => {
  // The assignment key lookahead must accept bounded \s between the key/quote and the separator.
  expect(scrubTraceArtifactText('"accessToken"\n: "opaque-access"')).toBe('"accessToken"\n: "<redacted>"');
  expect(scrubTraceArtifactText('userCredential\r\n= "opaque-user"')).toBe('userCredential\r\n= "<redacted>"');
  // A separator with no value after a line break stays a no-op.
  expect(scrubTraceArtifactText('accessToken\n:')).toBe('accessToken\n:');
  // Dense whitespace-dense ordinary text stays linear and unchanged.
  const dense = 'keyword\n:\nkeypoint\r\n=\n'.repeat(20_000);
  expect(scrubTraceArtifactText(dense)).toBe(dense);
});

it('#4810: scrubs cookie headers, arbitrary-scheme userinfo and PEM private keys', () => {
  expect(scrubTraceArtifactText('Cookie: sessionid=abc123; sid=sid-secret; token=tok'))
    .toBe('Cookie: <redacted>');
  expect(scrubTraceArtifactText('Set-Cookie: session_id=abc; Path=/; HttpOnly'))
    .toBe('Set-Cookie: <redacted>');
  // A quoted JSON-style Cookie key is handled by the balanced generic assignment
  // scrub, which keeps the value quotes (so a later JSON sibling is not swallowed).
  expect(scrubTraceArtifactText('"Cookie": "sessionid=abc; sid=sid-secret"'))
    .toBe('"Cookie": "<redacted>"');
  for (const key of ['cookie', 'set-cookie', 'sessionid', 'session_id', 'sid']) {
    expect(isTraceSecretKey(key)).toBe(true);
  }

  expect(scrubTraceArtifactText('ssh://user:pass-secret@example.com/repo.git'))
    .toBe('ssh://user:<redacted>@example.com/repo.git');
  expect(scrubTraceArtifactText('git://user:token-secret@host/path'))
    .toBe('git://user:<redacted>@host/path');
  expect(scrubTraceArtifactText('ftp://alice:secret@ftp.example/file'))
    .toBe('ftp://alice:<redacted>@ftp.example/file');
  expect(scrubTraceArtifactText('git@github.com:org/repo.git')).toBe('git@github.com:org/repo.git');
  expect(scrubTraceArtifactText('https://user:pass@host/path'))
    .toBe('https://<redacted>@host/path');
  // A port colon after the '@' is not a password separator; username-only URIs
  // (no password segment) are left intact.
  expect(scrubTraceArtifactText('ssh://user@host:22/repo')).toBe('ssh://user@host:22/repo');
  expect(scrubTraceArtifactText('ssh://user:pass@host:22/repo')).toBe('ssh://user:<redacted>@host:22/repo');

  const pem = [
    'before',
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEpAIBAAKCAQEAexamplekey',
    '-----END RSA PRIVATE KEY-----',
    'after',
  ].join('\n');
  expect(scrubTraceArtifactText(pem)).toBe('before\n<redacted>\nafter');

  const openSshPem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----';
  expect(scrubTraceArtifactText(openSshPem)).toBe('<redacted>');
  expect(scrubTraceArtifactText('-----BEGIN EC PRIVATE KEY-----\nMHcCAQEE\n-----END EC PRIVATE KEY-----'))
    .toBe('<redacted>');
  expect(scrubTraceArtifactText('-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMG\n-----END PRIVATE KEY-----'))
    .toBe('<redacted>');
  expect(scrubTraceArtifactText('-----BEGIN PRIVATE KEY-----\nsecret\n-----END NOT A KEY-----\n-----END PRIVATE KEY-----'))
    .toBe('<redacted>');
  // PGP armor carries an extra "BLOCK" label; lowercased markers are still key material.
  expect(scrubTraceArtifactText('-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQdGsecret\n-----END PGP PRIVATE KEY BLOCK-----'))
    .toBe('<redacted>');
  expect(scrubTraceArtifactText('-----begin rsa private key-----\nSECRETMATERIAL\n-----end rsa private key-----'))
    .toBe('<redacted>');

  expect(scrubTraceArtifactText('I like cookies and cookie dough')).toBe('I like cookies and cookie dough');
  expect(scrubTraceArtifactText('cookie recipe: flour and sugar')).toBe('cookie recipe: flour and sugar');
  expect(scrubTraceArtifactText('ordinary text mentions BEGIN but no key block')).toBe('ordinary text mentions BEGIN but no key block');

  const danglingPem = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(200_000)}`;
  expect(scrubTraceArtifactText(danglingPem)).toBe('<redacted>');
});

it('#4810: arbitrary-scheme userinfo scan stays linear on many @-less URLs', () => {
  // The userinfo pass used text.lastIndexOf('@', authorityEnd-1), which scans
  // back to index 0 on every scheme match when the text has no '@'; across many
  // URLs that is O(n^2) (~11s at 800KB on Node). Keep the fixture unchanged
  // (no credentials) and a generous budget that only a quadratic regression trips.
  const hostile = 'git://host/path?x=1 '.repeat(20_000); // ~400KB, no '@'
  const t0 = Date.now();
  const out = scrubTraceArtifactText(hostile);
  const ms = Date.now() - t0;
  expect(out).toBe(hostile);
  expect(ms).toBeLessThan(1500);
});

it('#4810 R1: PEM nesting/mismatch/malformed headers fail closed, Cookie= and escaped JSON are fully scrubbed', () => {
  // Nested BEGIN: the first END belongs to the inner block; the trailing outer
  // segment must not survive. The whole ambiguous region converges to redacted.
  const nested = [
    '-----BEGIN PRIVATE KEY-----',
    'outer1',
    '-----BEGIN PRIVATE KEY-----',
    'inner',
    '-----END PRIVATE KEY-----',
    'outer2',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  expect(scrubTraceArtifactText(nested)).toBe('<redacted>');

  // A different private-key label on END does not close the active BEGIN.
  const mismatched = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'secret1',
    '-----END EC PRIVATE KEY-----',
    'secret2',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  expect(scrubTraceArtifactText(mismatched)).toBe('<redacted>');

  // A recognizable private declaration with a malformed/oversized header is
  // untrustworthy and must redact through EOF rather than be ignored.
  expect(scrubTraceArtifactText('-----BEGIN PRIVATE KEY----\nsecret')).toBe('<redacted>');
  expect(scrubTraceArtifactText(`-----BEGIN ${'A'.repeat(80)} PRIVATE KEY-----\nsecret`)).toBe('<redacted>');
  expect(scrubTraceArtifactText('-----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END EC PRIVATE KEY')).toBe('<redacted>');

  // Equals-form cookie assignments must consume every ';'-separated pair.
  expect(scrubTraceArtifactText('Cookie=foo=secret; bar=hidden')).toBe('Cookie=<redacted>');
  expect(scrubTraceArtifactText('Set-Cookie=foo=secret; Path=/; HttpOnly')).toBe('Set-Cookie=<redacted>');

  // Double-serialized JSON keeps backslashes around the quotes; the value still
  // has to be erased (behavior assertion; escaping of the key is not pinned).
  const escapedJson = String.raw`{\"Cookie\":\"foo=secret; bar=hidden\"}`;
  const escapedOut = scrubTraceArtifactText(escapedJson);
  expect(escapedOut).toContain('Cookie');
  expect(escapedOut).not.toContain('foo=secret');
  expect(escapedOut).not.toContain('bar=hidden');

  // Cookie/session-id/sid compounds normalize into the secret family.
  for (const key of ['requestCookie', 'cookieHeader', 'requestSetCookie', 'requestSessionId', 'requestSid']) {
    expect(isTraceSecretKey(key)).toBe(true);
  }
  expect(scrubTraceArtifactText('requestCookie=session=secret')).toBe('requestCookie=<redacted>');
  expect(scrubTraceArtifactText('requestSessionId=secretval123')).toBe('requestSessionId=<redacted>');
  expect(scrubTraceArtifactText('requestSid=siddsecret')).toBe('requestSid=<redacted>');

  // Precision: ordinary session/id compounds must not be classified as secrets.
  for (const key of ['sessionName', 'sessionCount', 'sessionDuration', 'sessionTitle', 'userId', 'chatId', 'messageId', 'requestId', 'outside', 'resid']) {
    expect(isTraceSecretKey(key)).toBe(false);
  }
});

it('#4810 R2: same-line markers, END trailing token, apostrophe passwords, compound cookies and plural IDs', () => {
  // Same-line nested BEGIN: the whole ambiguous region fails closed.
  const sameLineNested = '-----BEGIN PRIVATE KEY----- -----BEGIN PRIVATE KEY-----\nouter1\n-----END PRIVATE KEY-----\nouter2\n-----END PRIVATE KEY-----';
  for (const secret of ['outer1', 'outer2']) expect(scrubTraceArtifactText(sameLineNested)).not.toContain(secret);

  // A later complete block whose BEGIN shares the previous END line is scrubbed.
  const adjacentBlocks = '-----BEGIN PRIVATE KEY-----\nfirst-secret\n-----END PRIVATE KEY----- -----BEGIN PRIVATE KEY-----\nsecond-secret\n-----END PRIVATE KEY-----';
  const adjacentOut = scrubTraceArtifactText(adjacentBlocks);
  expect(adjacentOut).not.toContain('first-secret');
  expect(adjacentOut).not.toContain('second-secret');

  // A private BEGIN on the same line after a non-private decoy END is still found.
  const decoySameLine = '-----END CERTIFICATE----- -----BEGIN PRIVATE KEY-----\nsecret-after-decoy\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(decoySameLine)).not.toContain('secret-after-decoy');

  // Trailing material directly appended to a private END is malformed -> fail closed.
  const endTrailing = '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----SECRETMATERIAL';
  const endTrailingOut = scrubTraceArtifactText(endTrailing);
  expect(endTrailingOut).not.toContain('secret');
  expect(endTrailingOut).not.toContain('SECRETMATERIAL');

  // Apostrophe is a legal RFC 3986 userinfo character and may be in a password.
  expect(scrubTraceArtifactText("ssh://user:pa'ss@example.com/repo")).toBe("ssh://user:<redacted>@example.com/repo");
  expect(scrubTraceArtifactText("ssh://user:'pass@example.com/repo")).toBe("ssh://user:<redacted>@example.com/repo");

  // Compound cookie keys span every ';'-separated pair (raw and escaped JSON).
  expect(scrubTraceArtifactText('requestCookie=foo=secret; bar=hidden')).toBe('requestCookie=<redacted>');
  expect(scrubTraceArtifactText('setCookie=foo=secret; bar=hidden')).toBe('setCookie=<redacted>');
  expect(scrubTraceArtifactText('--cookie=foo=secret; bar=hidden')).toBe('--cookie=<redacted>');
  const escapedCompound = String.raw`{\"requestCookie\":\"foo=secret; bar=hidden\"}`;
  const escapedCompoundOut = scrubTraceArtifactText(escapedCompound);
  expect(escapedCompoundOut).not.toContain('foo=secret');
  expect(escapedCompoundOut).not.toContain('bar=hidden');
  const escapedFlag = String.raw`{\"--cookie\":\"foo=secret; bar=hidden\"}`;
  expect(scrubTraceArtifactText(escapedFlag)).not.toContain('bar=hidden');

  // Plural session/SID keys classify and their comma lists are fully redacted.
  for (const key of ['sessionIds', 'sessionIDs', 'requestSessionIds', 'sids', 'requestSids']) {
    expect(isTraceSecretKey(key)).toBe(true);
  }
  expect(scrubTraceArtifactText('sessionIds=opaque-a,opaque-b')).toBe('sessionIds=<redacted>');
  expect(scrubTraceArtifactText('sid=opaque-a,opaque-b')).toBe('sid=<redacted>');
  // Precision preserved.
  expect(isTraceSecretKey('resid')).toBe(false);
  expect(isTraceSecretKey('sessionName')).toBe(false);
});

it('#4810 R2: PEM marker and scheme scans stay linear on long separator/token runs', () => {
  // The old `-{3,}*(BEGIN|END)` and unbounded scheme regex were quadratic
  // (~2.3s / ~0.7s at 32KB). The rewritten scanners stay linear with a wide
  // margin; generous budgets only trip a quadratic regression.
  for (const hostile of ['-'.repeat(64_000), 'a'.repeat(64_000)]) {
    const t0 = Date.now();
    const out = scrubTraceArtifactText(hostile);
    const ms = Date.now() - t0;
    expect(out).toBe(hostile);
    expect(ms).toBeLessThan(1500);
  }
  // Many markers on one line must not trigger per-marker line rescans.
  const manySameLine = Array.from({ length: 3000 }, () =>
    '-----BEGIN PRIVATE KEY-----body-----END PRIVATE KEY-----').join(' ');
  const t0 = Date.now();
  const out = scrubTraceArtifactText(manySameLine + ' ZZSECRETZZ');
  expect(Date.now() - t0).toBeLessThan(1500);
  expect(out).not.toContain('ZZSECRETZZ');
});

it('#4810 R3: escaped JSON values, underscore/digit PEM adjacency and plural SID acronyms', () => {
  // Double-serialized JSON: escaped opening/closing value quotes must be paired
  // and the full value redacted while the `\"` delimiters survive.
  expect(scrubTraceArtifactText(String.raw`{\"password\":\"secret-value\"}`))
    .toBe(String.raw`{\"password\":\"<redacted>\"}`);
  expect(scrubTraceArtifactText(String.raw`{\"accessToken\":\"opaque-access\"}`))
    .toBe(String.raw`{\"accessToken\":\"<redacted>\"}`);
  expect(scrubTraceArtifactText(String.raw`{\"api_key\":\"abc123key\"}`))
    .toBe(String.raw`{\"api_key\":\"<redacted>\"}`);

  // Malformed private declarations with `_`/digit adjacency still fail closed.
  expect(scrubTraceArtifactText('-----BEGIN_PRIVATE KEY-----\nsecret-material\n-----END_PRIVATE KEY-----'))
    .toBe('<redacted>');
  expect(scrubTraceArtifactText('-----BEGIN2 PRIVATE KEY-----\nsecret-digit\n-----END2 PRIVATE KEY-----'))
    .toBe('<redacted>');
  // A hyphen directly attached to BEGIN is an intra-label run, not the close.
  expect(scrubTraceArtifactText('-----BEGIN-PRIVATE KEY-----\nsecret-hyphen\n-----END PRIVATE KEY-----'))
    .not.toContain('secret-hyphen');

  // Plural SID acronyms and trailing List suffix classify and redact comma lists.
  for (const key of ['SIDs', 'requestSIDs', 'sessionIDsList', 'requestSIDsList']) {
    expect(isTraceSecretKey(key)).toBe(true);
    expect(scrubTraceArtifactText(`${key}=opaque-a,opaque-b`)).toBe(`${key}=<redacted>`);
  }

  // P3 boundary precision: words merely containing "session" are not session ids.
  for (const key of ['obsessionId', 'nonsessionIds']) {
    expect(isTraceSecretKey(key)).toBe(false);
    expect(scrubTraceArtifactText(`${key}=public-value`)).toBe(`${key}=public-value`);
  }
});

it('#4810 R4: double-serialized values with inner quotes and overlapping dash-keyword stay linear', () => {
  // Real double JSON serialization: an inner quote is escaped one layer deeper
  // (three backslashes + quote) than the value delimiter (one backslash + quote),
  // so the scanner must not stop at the inner quote and leak the tail.
  for (const key of ['password', 'accessToken', 'api_key']) {
    const input = JSON.stringify(JSON.stringify({ [key]: 'SECRETBEFORE"SECRETAFTER' }));
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain('SECRETBEFORE');
    expect(out).not.toContain('SECRETAFTER');
    expect(out).toContain('<redacted>');
  }
  // Backslashes inside the value are handled too.
  const bsInput = JSON.stringify(JSON.stringify({ password: 'BEFORE\\AFTER' }));
  const bsOut = scrubTraceArtifactText(bsInput);
  expect(bsOut).not.toContain('BEFORE');
  expect(bsOut).not.toContain('AFTER');
  // The ordinary single-layer escaped form keeps its exact shape.
  expect(scrubTraceArtifactText(String.raw`{\"password\":\"secret-value\"}`))
    .toBe(String.raw`{\"password\":\"<redacted>\"}`);

  // Overlapping `---BEGIN` runs must be linear (was O(n^2), ~2.4s at 64KB).
  const overlap = '-----BEGIN' + '---BEGIN'.repeat(8000) + ' CERTIFICATE-----';
  const t0 = Date.now();
  const out = scrubTraceArtifactText(overlap);
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(out).toBe(overlap); // non-private certificate-shaped input is preserved
});

it('#4810 R5: lowercase sessionids, compact list keys and leading PEM adjacency', () => {
  // All-lowercase plural compact form is classified in raw text and structured
  // artifacts alike.
  expect(isTraceSecretKey('sessionids')).toBe(true);
  expect(scrubTraceArtifactText('sessionids=opaque-a,opaque-b')).toBe('sessionids=<redacted>');
  const encoded = encodeTraceArtifact(
    { schemaVersion: 1, turnId: 'om_r5' },
    { input: { sessionids: ['opaque-a', 'opaque-b'] } },
  );
  expect(encoded).not.toContain('opaque-a');
  expect(encoded).toContain('<redacted>');

  // Compact keys already classified by the exact regex must also span list items.
  expect(isTraceSecretKey('sessionid')).toBe(true);
  expect(isTraceSecretKey('setcookie')).toBe(true);
  expect(scrubTraceArtifactText('sessionid=one,two')).toBe('sessionid=<redacted>');
  expect(scrubTraceArtifactText('sessionid=abc; tail=KEEPSECRET')).not.toContain('KEEPSECRET');
  expect(scrubTraceArtifactText('setcookie=a=1; bar=HIDDEN')).not.toContain('HIDDEN');

  // Leading adjacency between dashes and keyword still enters the PEM pass.
  expect(scrubTraceArtifactText('-----_BEGIN PRIVATE KEY-----\nSECRET-U\n-----END PRIVATE KEY-----'))
    .not.toContain('SECRET-U');
  expect(scrubTraceArtifactText('-----2BEGIN PRIVATE KEY-----\nSECRET-2\n-----END PRIVATE KEY-----'))
    .not.toContain('SECRET-2');

  // Boundary precision: compact session regex stays anchored (no obsession match).
  expect(isTraceSecretKey('obsessionid')).toBe(false);
  expect(isTraceSecretKey('nonsessionids')).toBe(false);
  expect(scrubTraceArtifactText('obsessionid=public-value')).toBe('obsessionid=public-value');
});

it('#4810 R6: an outside END must not swallow an adjacent private BEGIN', () => {
  // No whitespace between the CERT END run and the glued private BEGIN.
  const noSpace = '-----END CERTIFICATE----------BEGIN PRIVATE KEY-----\n\nSECRET-ADJACENT\n\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(noSpace)).not.toContain('SECRET-ADJACENT');
  // A space before the END run but none between the run and BEGIN.
  const malformed = '-----END CERTIFICATE -----BEGIN PRIVATE KEY-----\n\nSECRET-MALFORMED\n\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(malformed)).not.toContain('SECRET-MALFORMED');
  // Glued keyword suffixes (`2BEGIN`/`_BEGIN`) must not be swallowed either.
  expect(scrubTraceArtifactText('-----END CERT-----2BEGIN PRIVATE KEY-----\nSECRET-2\n-----END PRIVATE KEY-----'))
    .not.toContain('SECRET-2');
  expect(scrubTraceArtifactText('-----END CERT-----_BEGIN PRIVATE KEY-----\nSECRET-U\n-----END PRIVATE KEY-----'))
    .not.toContain('SECRET-U');
  // Legitimate whitespace-separated adjacent markers still redact the private block
  // while keeping the non-private CERT prefix.
  const legit = '-----END CERTIFICATE----- -----BEGIN PRIVATE KEY-----\nSECRET-OK\n-----END PRIVATE KEY-----';
  const legitOut = scrubTraceArtifactText(legit);
  expect(legitOut).not.toContain('SECRET-OK');
  expect(legitOut).toContain('CERTIFICATE');
});

it('#4810 R7: forged glued END cannot close, arbitrary lead glue recognized, compact cookie classified', () => {
  // A glued fake END (`XEND`/`_END`/`2END`/space-glue) is non-canonical and
  // must not close the real block; material after it is still redacted.
  for (const fakeEnd of ['XEND', '_END', '2END', ' END']) {
    const input = `-----BEGIN PRIVATE KEY-----\nSECRET-BEFORE\n-----${fakeEnd} PRIVATE KEY-----\nSECRET-AFTER\n-----END PRIVATE KEY-----`;
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain('SECRET-BEFORE');
    expect(out).not.toContain('SECRET-AFTER');
  }
  // Long alphabetic glue and punctuation glue before BEGIN are still recognized.
  expect(scrubTraceArtifactText('-----ABCDEFGHIJKLMNOPQBEGIN PRIVATE KEY-----\nSECRET-LONG\n-----END PRIVATE KEY-----'))
    .not.toContain('SECRET-LONG');
  expect(scrubTraceArtifactText('-----!BEGIN PRIVATE KEY-----\nSECRET-BANG\n-----END PRIVATE KEY-----'))
    .not.toContain('SECRET-BANG');

  // Compact lowercase cookie forms are sensitive keys (raw + structured).
  for (const key of ['requestcookie', 'httpcookie', 'setcookies', 'setcookie']) {
    expect(isTraceSecretKey(key)).toBe(true);
  }
  expect(scrubTraceArtifactText('requestcookie=abc=1; bar=HIDDEN')).not.toContain('HIDDEN');
  const encoded = encodeTraceArtifact(
    { schemaVersion: 1, turnId: 'om_r7' },
    { input: { requestcookie: 'a=1; b=secret' } },
  );
  expect(encoded).not.toContain('secret');
});

it('#4810 R8: prefix-glued END, one/two-dash declarations and request* compact SID keys', () => {
  // A non-space char directly before the lead dash run makes the END malformed;
  // it must not close the real block and leak material after it.
  for (const prefix of ['X', '_', '2', '!', ' ']) {
    const input = `-----BEGIN PRIVATE KEY-----\nBEFORE\n${prefix}-----END PRIVATE KEY-----\nAFTER-${prefix}\n-----END PRIVATE KEY-----`;
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain('BEFORE');
    expect(out).not.toContain(`AFTER-${prefix}`);
  }
  // One/two-dash explicit PRIVATE KEY declarations still enter fail-closed.
  expect(scrubTraceArtifactText('--BEGIN PRIVATE KEY--\nSECRET-TWO\n--END PRIVATE KEY--')).not.toContain('SECRET-TWO');
  expect(scrubTraceArtifactText('-BEGIN PRIVATE KEY-\nSECRET-ONE\n-END PRIVATE KEY-')).not.toContain('SECRET-ONE');

  // Compact request-prefixed session/SID compounds classify (raw + structured),
  // while the embedded-morpheme negatives stay non-secret.
  for (const key of ['requestsessionid', 'REQUESTSESSIONID', 'requestsessionids', 'requestsid', 'REQUESTSID']) {
    expect(isTraceSecretKey(key)).toBe(true);
  }
  for (const key of ['obsessionid', 'nonsessionids', 'resid']) {
    expect(isTraceSecretKey(key)).toBe(false);
  }
  expect(scrubTraceArtifactText('requestsessionid=OPAQUE-SECRET')).toBe('requestsessionid=<redacted>');
  const enc = encodeTraceArtifact(
    { schemaVersion: 1, turnId: 'om_r8' },
    { input: { requestsessionid: 'OPAQUE-SECRET', requestsid: 'OPAQUE-SID' } },
  );
  expect(enc).not.toContain('OPAQUE-SECRET');
  expect(enc).not.toContain('OPAQUE-SID');
});

it('#4810 R9: a historical long dash run must not hide a later short-dash block', () => {
  // A `---` divider on a previous line must not make the lead lookup return
  // null before considering the immediate `--BEGIN` run.
  const divider = '---\n\n--BEGIN PRIVATE KEY--\n\nSECRET-AFTER-DIVIDER\n\n--END PRIVATE KEY--';
  expect(scrubTraceArtifactText(divider)).not.toContain('SECRET-AFTER-DIVIDER');
  // A prior canonical block followed by a one/two-dash block is also scrubbed.
  const prior = '-----BEGIN PRIVATE KEY-----\nFIRST\n-----END PRIVATE KEY-----\n\n-BEGIN PRIVATE KEY-\nSECOND\n-END PRIVATE KEY-';
  const priorOut = scrubTraceArtifactText(prior);
  expect(priorOut).not.toContain('FIRST');
  expect(priorOut).not.toContain('SECOND');
});

it('#4810 R10: bare nested private declaration, compact/glued labels and boundary-aware SID keys', () => {
  // A dash-less nested BEGIN inside an active block must converge closed; the
  // first ordinary END must not close the outer block early and leave material
  // after it unredacted.
  const bareNested = [
    '-----BEGIN PRIVATE KEY-----',
    'outer',
    'BEGIN PRIVATE KEY-----',
    'inner',
    '-----END PRIVATE KEY-----',
    'LEAK-AFTER',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  const bareNestedOut = scrubTraceArtifactText(bareNested);
  for (const secret of ['outer', 'inner', 'LEAK-AFTER']) {
    expect(bareNestedOut).not.toContain(secret);
  }
  // A dash-less private declaration while idle is a malformed private header.
  const bareIdle = 'prefix\nBEGIN PRIVATE KEY-----\nSECRET-BARE\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(bareIdle)).not.toContain('SECRET-BARE');
  // Separator punctuation between PRIVATE and KEY must still be recognized.
  expect(scrubTraceArtifactText('BEGIN PRIVATE- KEY-----\nX')).not.toContain('X');

  // Compact label without the space is a recognizable private block and is wiped.
  const compact = '-----BEGIN PRIVATEKEY-----\nSECRET-NOSPACE\n-----END PRIVATEKEY-----';
  const compactOut = scrubTraceArtifactText(compact);
  expect(compactOut).not.toContain('SECRET-NOSPACE');
  // A 1-2 dash run inside the label is punctuation, not the closing delimiter;
  // the malformed header fails closed instead of truncating the label to PRIVATE.
  const dashLabel = '-----BEGIN PRIVATE- KEY-----\nSECRET-DASHSP\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(dashLabel)).not.toContain('SECRET-DASHSP');
  const underLabel = '-----BEGIN PRIVATE_KEY-----\nSECRET-US\n-----END PRIVATE_KEY-----';
  expect(scrubTraceArtifactText(underLabel)).not.toContain('SECRET-US');

  // Negative controls: certificates, public keys and ordinary prose survive.
  const cert = '-----BEGIN CERTIFICATE-----\nMIIBfakeCERT\n-----END CERTIFICATE-----\n';
  expect(scrubTraceArtifactText(cert)).toBe(cert);
  const pub = '-----BEGIN PUBLIC KEY-----\nMFkwEwYH\n-----END PUBLIC KEY-----\n';
  expect(scrubTraceArtifactText(pub)).toBe(pub);
  expect(scrubTraceArtifactText('ordinary text mentions BEGIN but no key block'))
    .toBe('ordinary text mentions BEGIN but no key block');

  // Boundary-aware compact SID classification: camelCase already splits these,
  // so the stem's final `s` must not be re-glued into a fake `sid` morpheme.
  // The same holds for the all-lowercase compact forms, where an arbitrary
  // `*sid` suffix would otherwise accept every `<stem>s+id` word.
  for (const key of [
    'hasId', 'hasID', 'thisId', 'statusId', 'possessionId', 'possessionIds',
    'hasid', 'hasids', 'thisid', 'thisids', 'statusid', 'statusids',
    'possessionid', 'possessionids', 'obsessionid', 'nonsessionids', 'resid',
  ]) {
    expect(isTraceSecretKey(key)).toBe(false);
  }
  // The explicitly supported compact session/SID carriers stay classified,
  // including when a separator prefix reaches the compact carrier segment.
  for (const key of [
    'requestsessionid', 'REQUESTSESSIONID', 'requestsessionids', 'requestsid',
    'REQUESTSID', 'requestsids', 'x-requestsid',
  ]) {
    expect(isTraceSecretKey(key)).toBe(true);
  }
  // Raw assignment values for ordinary IDs are preserved verbatim.
  expect(scrubTraceArtifactText('hasId=false next=public')).toBe('hasId=false next=public');
  expect(scrubTraceArtifactText('statusId=public-value')).toBe('statusId=public-value');
  // Structured encoding must not replace these ordinary fields wholesale.
  const enc = encodeTraceArtifact(
    { schemaVersion: 1, turnId: 'om_r10' },
    { input: { hasId: false, statusId: 'public-value', possessionId: 42, requestsid: 'OPAQUE-SID' } },
  );
  const parsed = JSON.parse(enc.replace(/\n$/, '')) as { input: Record<string, unknown> };
  expect(parsed.input.hasId).toBe(false);
  expect(parsed.input.statusId).toBe('public-value');
  expect(parsed.input.possessionId).toBe(42);
  expect(parsed.input.requestsid).toBe('<redacted>');
  expect(enc).not.toContain('OPAQUE-SID');

  // Cross-line lead resolution must stay linear: the old per-keyword slice of
  // the long preceding line was O(n^2) (~2.3s at ~960KB). Generous budget only
  // trips a quadratic regression.
  const crossLine = '---' + 'A'.repeat(480_000) + '\n' + 'BEGIN '.repeat(80_000);
  const t0 = Date.now();
  scrubTraceArtifactText(crossLine);
  expect(Date.now() - t0).toBeLessThan(2000);
});

it('#4810 R11: a private label behind an arbitrarily long bare-BEGIN glue prefix is still nested fail-closed', () => {
  // review 6276249977: the R10 fixed 96-char bare window missed PRIVATE KEY once
  // the glue prefix pushed it past the cap; the bare nested BEGIN was ignored and
  // the first ordinary END closed the outer block early, leaking LEAK-AFTER.
  // The per-line full declaration cache removes the cap.
  for (const pad of [64, 88, 89, 96, 120, 256, 1000, 4000]) {
    const bareLine = `BEGIN ${'A'.repeat(pad)} PRIVATE KEY`;
    const input = [
      '-----BEGIN PRIVATE KEY-----',
      'outer',
      bareLine,
      'inner',
      '-----END PRIVATE KEY-----',
      `LEAK-AFTER-${pad}`,
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain('outer');
    expect(out).not.toContain('inner');
    expect(out).not.toContain(`LEAK-AFTER-${pad}`);
  }
  // Same bypass with compact/glued label forms behind a long prefix.
  for (const label of ['PRIVATEKEY', 'PRIVATE- KEY', 'PRIVATE_KEY']) {
    const input = `-----BEGIN PRIVATE KEY-----\nouter\nBEGIN ${'B'.repeat(200)} ${label}\ninner\n-----END PRIVATE KEY-----\nLEAK-X\n-----END PRIVATE KEY-----`;
    expect(scrubTraceArtifactText(input)).not.toContain('LEAK-X');
  }
  // Ordinary prose on a long line without a private declaration stays intact.
  const prose = `BEGIN ${"z".repeat(4000)} nothing secret here`;
  expect(scrubTraceArtifactText(prose)).toBe(prose);

  // Dense bare keywords on one very long non-private line must stay linear:
  // the declaration test is cached per line, not rescanned per keyword.
  const dense = `BEGIN ${"A".repeat(4000)}\n` + 'BEGIN '.repeat(40_000);
  const t0 = Date.now();
  const out = scrubTraceArtifactText(dense);
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(out).toBe(dense);
});

it('#4810 R12: bare-path keyword boundaries and declaration position avoid prose over-redaction', () => {
  // review 6276375021: the line-level PRIVATEKEY cache plus an unanchored
  // BEGIN match swallowed ordinary sentences whose BEGIN is inside a word
  // (BEGINNING/beginner) or whose PRIVATE KEY mention is prose, not the label.
  const proseNegatives = [
    'BEGINNING notes about a private key\n\nstatus=ok\n',
    'A BEGINNING note about a private key',
    'beginner guide to a private key',
    'the BEGINNING of a private key story',
    'BEGIN NOTE: the private key was rotated',
    'BEGIN the private key migration notes',
    'BEGINNING a private-key review is scheduled',
    'mention BEGINNER and a public key in the same line',
  ];
  for (const text of proseNegatives) {
    expect(scrubTraceArtifactText(text)).toBe(text);
  }
  // Public-key material is never a private declaration for the bare path.
  const pubProse = 'BEGIN PUBLIC KEY notes for the rotation run';
  expect(scrubTraceArtifactText(pubProse)).toBe(pubProse);
  const pubBlock = '-----BEGIN PUBLIC KEY-----\nMFkwEwYH\n-----END PUBLIC KEY-----\n';
  expect(scrubTraceArtifactText(pubBlock)).toBe(pubBlock);

  // True bare private declarations still fail closed, including long label glue
  // and digit/underscore adjacency (only *letter* adjacency is in-word).
  const barePositives = [
    'BEGIN PRIVATE KEY',
    `BEGIN ${'A'.repeat(1000)} PRIVATE KEY`,
    'BEGIN PRIVATEKEY',
    'BEGIN PRIVATE- KEY',
    'BEGIN PRIVATE_KEY',
    'BEGIN2 PRIVATE KEY',
    'BEGIN_PRIVATE KEY',
  ];
  for (const bare of barePositives) {
    const input = [
      '-----BEGIN PRIVATE KEY-----',
      'outer',
      `${bare}-----`,
      'inner',
      '-----END PRIVATE KEY-----',
      'LEAK-AFTER',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain('LEAK-AFTER');
    expect(out).not.toContain('inner');
  }
  // A terminal KEY is required: trailing label words mean prose even when BEGIN
  // is standalone and the label charset matches.
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY migration notes')).toBe('BEGIN PRIVATE KEY migration notes');
});

it('#4810 R13: bare marker with closing dashes plus trailing comment fails closed; KEY suffix is cached per line', () => {
  // review 6276634211 P2-1: `BEGIN PRIVATE KEY----- trailing-comment` is marker
  // form (a closing dash run) with malformed trailing content; it must be treated
  // as a nested malformed declaration and converge closed, not be dismissed as
  // prose and leak material after the first END.
  for (const tail of ['trailing-comment', 'was rotated', 'x']) {
    const input = [
      '-----BEGIN PRIVATE KEY-----',
      'outer',
      `BEGIN PRIVATE KEY----- ${tail}`,
      'inner',
      '-----END PRIVATE KEY-----',
      `LEAK-${tail}`,
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(`LEAK-${tail}`);
    expect(out).not.toContain('inner');
  }
  // A space before the closing run is still marker form.
  const spacedClose = '-----BEGIN PRIVATE KEY-----\no\nBEGIN PRIVATE KEY ----- note\ni\n-----END PRIVATE KEY-----\nLEAK-SPACE\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(spacedClose)).not.toContain('LEAK-SPACE');
  // Dash-less prose with trailing words stays intact (the R12 precision bound).
  for (const text of [
    'BEGIN the private key was rotated',
    'BEGIN PRIVATE KEY migration notes',
    'BEGINNING notes about a private key',
  ]) {
    expect(scrubTraceArtifactText(text)).toBe(text);
  }

  // P2-2: with many bare keywords before a late KEY and a long non-alphanumeric
  // tail whose first letter is far away, the KEY-suffix scan must be computed
  // once per line, not sliced/scanned per keyword (the old inline regex was
  // quadratic on Node: ~3.1s at ~216KB). The trailing X makes the line
  // non-terminal prose, so the fixed result is the input unchanged.
  const quadraticShape = 'BEGIN '.repeat(16_000) + 'PRIVATE KEY' + ' '.repeat(120_000) + 'X';
  const t0 = Date.now();
  const out = scrubTraceArtifactText(quadraticShape);
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(out).toBe(quadraticShape);

  // A long tail AFTER a closing run must not rescale either; marker form wins and
  // the whole nested region converges closed.
  const markerPerf = 'BEGIN '.repeat(40_000) + 'PRIVATE KEY----- ' + 'C'.repeat(240_000);
  const t1 = Date.now();
  const markerOut = scrubTraceArtifactText('-----BEGIN PRIVATE KEY-----\n' + markerPerf + '\n-----END PRIVATE KEY-----');
  expect(Date.now() - t1).toBeLessThan(2000);
  expect(markerOut).not.toContain('C'.repeat(64));
});

it('#4810 R14: letter-glued BEGIN is prose while idle but a nested declaration inside an active block closes', () => {
  // review 6276762045: the word-boundary guard must be state-aware. Outside a
  // block the NO-dash glued phrase `XBEGIN PRIVATE KEY` and `BEGINNING …` are
  // prose and stay intact. A glued marker WITH a closing dash run is marker
  // evidence (see R16) and is not exempted here.
  const idleProse = [
    'XBEGIN PRIVATE KEY',
    'BEGINX PRIVATE KEY',
    'BEGINNING notes about a private key',
    'ABEGIN PRIVATE KEY at end',
  ];
  for (const text of idleProse) {
    expect(scrubTraceArtifactText(text)).toBe(text);
  }
  const activeGlued: Array<[string, string]> = [
    ['XBEGIN PRIVATE KEY', 'LEAK-A'],
    ['BEGINX PRIVATE KEY', 'LEAK-B'],
    ['XBEGIN PRIVATE KEY-----', 'LEAK-C'],
    ['BEGINX PRIVATE KEY----- trailing', 'LEAK-D'],
  ];
  for (const [bare, secret] of activeGlued) {
    const input = [
      '-----BEGIN PRIVATE KEY-----',
      'outer',
      bare,
      'inner',
      '-----END PRIVATE KEY-----',
      secret,
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(secret);
    expect(out).not.toContain('inner');
  }
  // Digit/underscore adjacency is not a letter word: still malformed markers in
  // both states (already covered in R12, pinned here against the state split).
  expect(scrubTraceArtifactText('BEGIN2 PRIVATE KEY')).not.toContain('PRIVATE KEY');
});

it('#4810 R15: a non-eligible first KEY must not preempt a later marker-closed KEY', () => {
  // review 6276929164: binding the first PRIVATEKEY after the keyword leaked when
  // that first KEY was prose (not terminal, no closing dash) but a later KEY had a
  // clear closing run. The cache keeps the precomputed ELIGIBLE sequence and the
  // parser binary-searches it, so the later closed KEY binds.
  const forms = [
    'BEGIN PRIVATE KEY migration PRIVATE KEY----- trailing',
    'BEGIN PRIVATE KEY; PRIVATE KEY-----',
    'BEGIN PRIVATE KEY PRIVATE KEY-----',
  ];
  forms.forEach((bare, i) => {
    const secret = `LEAK-R15-${i}`;
    const input = [
      '-----BEGIN PRIVATE KEY-----',
      'outer',
      bare,
      'inner',
      '-----END PRIVATE KEY-----',
      secret,
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(secret);
    expect(out).not.toContain('inner');
  });
  // Idle dash-less prose with a non-eligible first KEY stays intact.
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY migration notes')).toBe('BEGIN PRIVATE KEY migration notes');

  // Many non-eligible KEYs before one eligible closed KEY stay linear: the parser
  // binary-searches the eligible sequence instead of skipping each occurrence.
  const many = 'BEGIN ' + 'PRIVATE KEY words '.repeat(20_000) + 'PRIVATE KEY-----';
  const t0 = Date.now();
  const out = scrubTraceArtifactText('-----BEGIN PRIVATE KEY-----\n' + many + '\n-----END PRIVATE KEY-----');
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(out).not.toContain('words');
});

it('#4810 R16: marker-form evidence overrides the idle glued exemption; 1-2 dash closes are malformed markers', () => {
  // review 6277087507 P2-1: a letter-glued BEGIN with a closing dash run plus a
  // body and matching END is a complete block, not prose; the idle wordGlued
  // exemption must yield to markerForm evidence.
  const gluedBlocks: Array<[string, string]> = [
    ['XBEGIN PRIVATE KEY-----', 'SECRET-MATERIAL-X'],
    ['BEGINX PRIVATE KEY-----', 'SECRET-MATERIAL-Y'],
  ];
  for (const [head, secret] of gluedBlocks) {
    const input = `${head}\n\n${secret}\n\n-----END PRIVATE KEY-----\n`;
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(secret);
    expect(out).not.toContain('PRIVATE KEY-----');
  }
  // The no-dash glued phrase and word-internal prose remain preserved idle.
  expect(scrubTraceArtifactText('XBEGIN PRIVATE KEY')).toBe('XBEGIN PRIVATE KEY');
  expect(scrubTraceArtifactText('BEGINNING notes about a private key')).toBe('BEGINNING notes about a private key');

  // P2-2: any non-empty closing dash run (1/2/3) followed by trailing text is a
  // malformed marker and must converge closed in an active nested template.
  for (const dashes of [1, 2, 3, 5]) {
    const bare = `BEGIN PRIVATE KEY${'-'.repeat(dashes)} trailing`;
    const secret = `SHORT-D${dashes}`;
    const input = [
      '-----BEGIN PRIVATE KEY-----',
      'outer',
      bare,
      'inner',
      '-----END PRIVATE KEY-----',
      secret,
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(secret);
  }
  // Dash-less trailing prose stays preserved (the precision bound).
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY trailing words')).toBe('BEGIN PRIVATE KEY trailing words');
});

it('#4810 R17: strict END whitespace, active non-private nesting, and idle END confirmation', () => {
  // review 6277482049 P2-1: whitespace-structural differences must not fold a
  // malformed END into a clean label match.
  const malformedEnds = [
    '-----END PRIVATE KEY -----', // space before closing dashes
    '-----END  PRIVATE KEY-----', // double space after keyword
  ];
  malformedEnds.forEach((end, i) => {
    const secret = `LEAK-WS-${i}`;
    const input = `-----BEGIN PRIVATE KEY-----\ninner\n${end}\n${secret}\n`;
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(secret);
    expect(out).not.toContain('inner');
  });

  // P2-2: a bare non-private nested BEGIN inside an active block must close.
  for (const nested of ['BEGIN PUBLIC KEY', 'BEGIN CERTIFICATE']) {
    const secret = `LEAK-NP-${nested.replace(/\s/g, '')}`;
    const input = [
      '-----BEGIN PRIVATE KEY-----', 'outer', nested, 'inner',
      '-----END PRIVATE KEY-----', secret,
    ].join('\n');
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(secret);
    expect(out).not.toContain('inner');
  }
  // Crammed non-private adjacent marker must not bypass the active guard.
  const cram = '-----BEGIN PRIVATE KEY-----\nouter\n-----END CERTIFICATE-----BEGIN PUBLIC KEY-----\ninner\n-----END PRIVATE KEY-----\nLEAK-CRAM';
  expect(scrubTraceArtifactText(cram)).not.toContain('LEAK-CRAM');

  // P2-3: a later canonical matching END confirms a loose idle BEGIN.
  const idleCases = [
    'XBEGIN PRIVATE KEY\n\nLEAK-IDLE-GLUED\n\n-----END PRIVATE KEY-----',
    'BEGIN PRIVATE KEY migration\n\nLEAK-IDLE-TRAILING\n\n-----END PRIVATE KEY-----',
  ];
  for (const input of idleCases) {
    expect(scrubTraceArtifactText(input)).not.toContain('LEAK-IDLE');
  }
  // Without the confirming END the same loose phrases stay prose.
  expect(scrubTraceArtifactText('XBEGIN PRIVATE KEY')).toBe('XBEGIN PRIVATE KEY');
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY migration notes')).toBe('BEGIN PRIVATE KEY migration notes');
  expect(scrubTraceArtifactText('BEGINNING notes about a private key')).toBe('BEGINNING notes about a private key');
});

it('#4810 R18: active glued non-private nesting and earliest idle pending anchor', () => {
  // review 6277768936 P2-1: letter-glued non-private markers with dash form
  // inside an active block must still converge.
  for (const nested of ['XBEGIN PUBLIC KEY-----', 'BEGINX CERTIFICATE-----', 'XBEGIN PUBLIC KEY']) {
    const secret = `LEAK-GLUED-${nested.replace(/[^A-Z]/g, '').slice(0, 8)}`;
    const input = [
      '-----BEGIN PRIVATE KEY-----', 'outer', nested, 'inner',
      '-----END PRIVATE KEY-----', secret,
    ].join('\n');
    expect(scrubTraceArtifactText(input)).not.toContain(secret);
  }
  // Idle glued prose without block evidence stays intact.
  expect(scrubTraceArtifactText('XBEGIN PUBLIC KEY')).toBe('XBEGIN PUBLIC KEY');

  // P2-2a: two loose candidates then one END must redact from the EARLIEST
  // anchor, so the first candidate's secret cannot survive.
  const twoPending = [
    'XBEGIN PRIVATE KEY',
    'FIRST-PENDING-SECRET',
    'BEGIN PRIVATE KEY migration',
    'SECOND-STUFF',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  const twoOut = scrubTraceArtifactText(twoPending);
  expect(twoOut).not.toContain('FIRST-PENDING-SECRET');
  expect(twoOut).not.toContain('SECOND-STUFF');

  // P2-2b: a loose candidate followed by a new canonical block must not drop
  // the earlier anchor when the canonical BEGIN opens.
  const pendingThenBlock = [
    'XBEGIN PRIVATE KEY',
    'OLD-PENDING-SECRET',
    '-----BEGIN PRIVATE KEY-----',
    'NEWBLOCK',
    '-----END PRIVATE KEY-----',
    'AFTER',
  ].join('\n');
  expect(scrubTraceArtifactText(pendingThenBlock)).not.toContain('OLD-PENDING-SECRET');
});

it('#4810 R19: pending ordering, split/CR/PGP markers, and newline-dense memory', () => {
  // review 6278163720 P2-1: an abnormal private marker after a pending anchor
  // must still redact from the earliest anchor (ordering must not depend on the
  // canonical branch).
  const pendingThenNonCanon = [
    'XBEGIN PRIVATE KEY',
    'OLD-PENDING-SECRET',
    'BEGIN PRIVATE KEY-----',
    'X',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  expect(scrubTraceArtifactText(pendingThenNonCanon)).not.toContain('OLD-PENDING-SECRET');
  const pendingThenAdjacent = [
    'XBEGIN PRIVATE KEY',
    'OLD-PENDING-SECRET2',
    '-----END CERTIFICATE-----BEGIN PRIVATE KEY-----',
    'X',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  expect(scrubTraceArtifactText(pendingThenAdjacent)).not.toContain('OLD-PENDING-SECRET2');

  // P2-2a: split header with the label on the next line.
  const split = '-----BEGIN\nPRIVATE KEY-----\nSPLIT-BODY-SECRET\n-----END PRIVATE KEY-----\n';
  expect(scrubTraceArtifactText(split)).not.toContain('SPLIT-BODY-SECRET');

  // P2-2b: CR-only line endings delimit the declaration from its body.
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY\rSECRET-CR-ONLY\r')).not.toContain('SECRET-CR-ONLY');
  // CRLF still works.
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY\r\nSECRET-CRLF\r\n')).not.toContain('SECRET-CRLF');

  // P2-2c: multi-word PGP label whose close run follows BLOCK.
  const pgp = 'BEGIN PGP PRIVATE KEY BLOCK-----\nPGP-BODY-SECRET\n';
  expect(scrubTraceArtifactText(pgp)).not.toContain('PGP-BODY-SECRET');

  // Controls remain prose.
  expect(scrubTraceArtifactText('BEGINNING notes about a private key')).toBe('BEGINNING notes about a private key');
  expect(scrubTraceArtifactText('XBEGIN PRIVATE KEY')).toBe('XBEGIN PRIVATE KEY');
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY migration notes')).toBe('BEGIN PRIVATE KEY migration notes');

  // P2-3: newline-dense input must stay linear and unchanged (sparse per-line
  // caches must not retain an array per line). Generous budget only trips a
  // quadratic/allocation regression.
  const dense = '\n'.repeat(500_000);
  const t0 = Date.now();
  const denseOut = scrubTraceArtifactText(dense);
  expect(Date.now() - t0).toBeLessThan(2000);
  expect(denseOut).toBe(dense);
});

it('#4810 R20: cross-line PARTIAL private labels continue across line boundaries', () => {
  // review 6278500135: continuation must trigger on a partial first-line label,
  // not only an empty one. Prefix x line-break x completion, across LF/CRLF/CR.
  const eols = ['\n', '\r\n', '\r'];
  const templates: Array<[string, string]> = [
    ['-----BEGIN PRIVATE{E}KEY-----{E}SECRET-DASH{E}-----END PRIVATE KEY-----', 'SECRET-DASH'],
    ['-----BEGIN PRIVATE{E}{E}KEY-----{E}SECRET-BLANK{E}-----END PRIVATE KEY-----', 'SECRET-BLANK'],
    ['BEGIN PRIVATE{E}KEY{E}SECRET-BARE', 'SECRET-BARE'],
    ['BEGIN PGP{E}PRIVATE KEY BLOCK-----{E}SECRET-PGP1', 'SECRET-PGP1'],
    ['BEGIN PGP PRIVATE{E}KEY BLOCK-----{E}SECRET-PGP2', 'SECRET-PGP2'],
  ];
  for (const [tmpl, secret] of templates) {
    for (const e of eols) {
      const input = tmpl.split('{E}').join(e);
      expect(scrubTraceArtifactText(input)).not.toContain(secret);
    }
  }
  // Prose controls without a completing KEY stay intact.
  expect(scrubTraceArtifactText('BEGINNING notes about a private key')).toBe('BEGINNING notes about a private key');
  expect(scrubTraceArtifactText('XBEGIN PRIVATE KEY')).toBe('XBEGIN PRIVATE KEY');
  expect(scrubTraceArtifactText('BEGIN PRIVATE NOTE migration')).toBe('BEGIN PRIVATE NOTE migration');
});

it('#4810 R21: same-line converging private BEGIN anchors to earliest pending start', () => {
  // review 6278595705: a glued loose candidate followed on the SAME line by a
  // second eligible bare BEGIN must redact the whole span from the earliest
  // pending anchor, not from the second BEGIN (which left `LEAKME`).
  const sameLine = 'XBEGIN PRIVATE KEY LEAKME BEGIN PRIVATE KEY';
  const out = scrubTraceArtifactText(sameLine);
  expect(out).not.toContain('LEAKME');
  expect(out).not.toContain('PRIVATE KEY');

  // With a closing dash run the earlier key itself is marker-closed and converges.
  expect(scrubTraceArtifactText('XBEGIN PRIVATE KEY LEAKME2 BEGIN PRIVATE KEY-----')).not.toContain('LEAKME2');

  // The dense same-line repeated deferred BEGIN words stay prose (R13/R18 guard).
  const dense = 'BEGIN '.repeat(16_000) + 'PRIVATE KEY' + ' '.repeat(120_000) + 'X';
  const t0 = Date.now();
  expect(scrubTraceArtifactText(dense)).toBe(dense);
  expect(Date.now() - t0).toBeLessThan(2000);

  // A later-line overlap still anchors earliest.
  const laterLine = ['XBEGIN PRIVATE KEY', 'FIRST-SECRET', 'BEGIN PRIVATE KEY-----'].join('\n');
  expect(scrubTraceArtifactText(laterLine)).not.toContain('FIRST-SECRET');
  // Pure prose controls remain.
  expect(scrubTraceArtifactText('XBEGIN PRIVATE KEY')).toBe('XBEGIN PRIVATE KEY');
});

it('#4810 R22: recognized split at EOF truncates; continuation cap exhaustion fails closed', () => {
  // review 6278757022 P2-1: a word-glued cross-line split with no close/END is a
  // truncated private declaration, not pending prose that survives to EOF.
  expect(scrubTraceArtifactText('XBEGIN PRIVATE\nKEY\nSECRET-GLUED-EOF')).not.toContain('SECRET-GLUED-EOF');
  expect(scrubTraceArtifactText('BEGINNING PRIVATE\nKEY\nSECRET-BEGINNING-EOF')).not.toContain('SECRET-BEGINNING-EOF');
  // The single-line glued prose control is still preserved.
  expect(scrubTraceArtifactText('XBEGIN PRIVATE KEY')).toBe('XBEGIN PRIVATE KEY');

  // P2-2: more than the continuation line budget between BEGIN and PRIVATE KEY
  // must fail closed at the recognizable dash-led start.
  const dashCap = '-----BEGIN\n' + 'GLUELINE\n'.repeat(12) + 'PRIVATE KEY-----\nSECRET-DASH-CAP\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(dashCap)).not.toContain('SECRET-DASH-CAP');

  // Long cross-line glue past the lookahead budget after a private prefix must
  // truncate -> fail closed (the bound is exhausted on a private-shaped label).
  const bareLongGlue = 'BEGIN PRIVATE\n' + 'A'.repeat(3000) + '\nKEY\nSECRET-BARE-LONG';
  expect(scrubTraceArtifactText(bareLongGlue)).not.toContain('SECRET-BARE-LONG');

  // Dense non-private BEGIN keywords stay linear and unchanged (no per-keyword
  // whole-line slice / helper storm).
  const dense = 'BEGIN ' + 'A'.repeat(4000) + '\n' + 'BEGIN '.repeat(40_000);
  const t0 = Date.now();
  expect(scrubTraceArtifactText(dense)).toBe(dense);
  expect(Date.now() - t0).toBeLessThan(2000);
});

it('#4810 R23: base64 BEGIN substring is not nested; cross-line trailing prose defers', () => {
  // review 6279045986 P2-1: an unclassified BEGIN inside legal base64 body must
  // not trigger fail-closed-to-EOF; the real END closes and AFTER survives.
  const base64 = '-----BEGIN PRIVATE KEY-----\n\nAAABEGINCCC\n\n-----END PRIVATE KEY-----\n\nAFTER';
  expect(scrubTraceArtifactText(base64)).toBe('<redacted>\n\nAFTER');
  // A glued marker that DOES carry label/dash evidence still converges in active.
  const gluedDecl = '-----BEGIN PRIVATE KEY-----\nouter\nXBEGIN PUBLIC KEY-----\ninner\n-----END PRIVATE KEY-----\nLEAK-GLUE';
  expect(scrubTraceArtifactText(gluedDecl)).not.toContain('LEAK-GLUE');
  // A base64-style glued substring with no label evidence does not.
  const b64 = '-----BEGIN PRIVATE KEY-----\nAAABEGINCCC\n-----END PRIVATE KEY-----\nKEEP';
  expect(scrubTraceArtifactText(b64)).toBe('<redacted>\nKEEP');

  // P2-2: cross-line completion followed by trailing label prose is the split
  // analogue of the single-line deferred case and stays preserved.
  expect(scrubTraceArtifactText('BEGIN PRIVATE\n\nKEY migration notes')).toBe('BEGIN PRIVATE\n\nKEY migration notes');
  // A clean cross-line label (KEY ends the line) still redacts.
  expect(scrubTraceArtifactText('XBEGIN PRIVATE\nKEY\nSECRET-CLEAN-SPLIT')).not.toContain('SECRET-CLEAN-SPLIT');
});

it('#4810 R24: structural index fixes long glue, base64 adjacency, CR canonical and dotted keys', () => {
  // review 6279717424 P2-1: glued label evidence beyond the old 96-char window.
  const beyond = [
    '-----BEGIN PRIVATE KEY-----', 'outer', `XBEGIN ${'A'.repeat(200)} PUBLIC KEY`,
    'inner', '-----END PRIVATE KEY-----', 'LEAK-BEYOND-WINDOW', '-----END PRIVATE KEY-----',
  ].join('\n');
  expect(scrubTraceArtifactText(beyond)).not.toContain('LEAK-BEYOND-WINDOW');

  // P2-2: non-empty ordinary glue on the bare split first line still continues.
  const nonblank = 'BEGIN ' + 'A'.repeat(100) + '\nPRIVATE\nKEY\nSECRET-NONBLANK-SPLIT\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(nonblank)).not.toContain('SECRET-NONBLANK-SPLIT');

  // P2-3: base64 variants with incidental EC / digit adjacency keep AFTER.
  for (const body of ['AAABEGINECCC', '1BEGIN0=', 'AAABEGINCCC']) {
    const o = scrubTraceArtifactText(`-----BEGIN PRIVATE KEY-----\n\n${body}\n\n-----END PRIVATE KEY-----\n\nAFTER`);
    expect(o.endsWith('\nAFTER')).toBe(true);
    expect(o).not.toContain(body);
  }

  // P2-4: non-private PUBLIC split is preserved with trailing public text.
  const pub = '-----BEGIN PUBLIC KEY\nMFkwEwYH\n-----END PUBLIC KEY-----\nAFTER-PUBLIC';
  expect(scrubTraceArtifactText(pub)).toBe(pub);

  // P2-5: CR-only complete canonical PEM closes and keeps post-block text.
  const cr = '-----BEGIN PRIVATE KEY-----\rSECRET-CR\r-----END PRIVATE KEY-----\rAFTER-CR';
  const crOut = scrubTraceArtifactText(cr);
  expect(crOut).not.toContain('SECRET-CR');
  expect(crOut).toContain('AFTER-CR');

  // P2-6: flattened dotted session/SID keys classify; ordinary status.id stays.
  expect(isTraceSecretKey('session.id')).toBe(true);
  expect(isTraceSecretKey('request.sid')).toBe(true);
  expect(isTraceSecretKey('status.id')).toBe(false);
  const enc = encodeTraceArtifact({ schemaVersion: 1, turnId: 'om_r24' }, {
    input: { 'session.id': 'DOT-A', 'request.sid': 'DOT-B', 'status.id': 'KEEP' },
  });
  expect(enc).not.toContain('DOT-A');
  expect(enc).not.toContain('DOT-B');
  expect(enc).toContain('KEEP');

  // P2-7: dense repeated glued BEGIN stays linear and unchanged.
  const repeated = 'XBEGIN '.repeat(16_000);
  const t0 = Date.now();
  expect(scrubTraceArtifactText(repeated)).toBe(repeated);
  expect(Date.now() - t0).toBeLessThan(2000);
  const dense = 'BEGIN '.repeat(16_000) + 'PRIVATE';
  const t1 = Date.now();
  expect(scrubTraceArtifactText(dense)).toBe(dense);
  expect(Date.now() - t1).toBeLessThan(2000);
});

it('#4810 R25: per-candidate split resolution, marker exclusion, truncation contract and multiline escaped quotes', () => {
  // review 6282723377 P2-1: a leading base64/prose BEGIN on the same line must
  // not mask the later real split BEGIN (resolution is per candidate offset).
  const multiBegin = [
    '1BEGIN0= BEGIN \nPRIVATE\nKEY\nSECRET-FIRST-STRICT-B64\n-----END PRIVATE KEY-----',
    'BEGINNING BEGIN \nPRIVATE\nKEY\nSECRET-BEGINNING-FIRST\n-----END PRIVATE KEY-----',
    'AAABEGINCCC BEGIN \nPRIVATE\nKEY\nSECRET-AAA-FIRST\n-----END PRIVATE KEY-----',
    // An earlier same-line PRIVATE KEY phrase must not suppress a later BEGIN's
    // cross-line completion.
    'PRIVATE KEY reference BEGIN PRIVATE\nKEY\nSECRET-SPLIT-REFERENCE\n-----END PRIVATE KEY-----',
  ];
  for (const input of multiBegin) {
    expect(scrubTraceArtifactText(input)).not.toContain('SECRET-');
  }
  // No closing END: these pin the per-candidate resolver itself (the orphan-END
  // backstop is absent), so a first-BEGIN-only cache would leak.
  expect(scrubTraceArtifactText('1BEGIN0= BEGIN \nPRIVATE\nKEY\nSECRET-1A-NOEND')).not.toContain('SECRET-1A-NOEND');
  expect(scrubTraceArtifactText('PRIVATE KEY reference BEGIN PRIVATE\nKEY\nSECRET-1B-NOEND')).not.toContain('SECRET-1B-NOEND');

  // P2-2: a cross-line BEGIN scan must not borrow the real END's PRIVATE KEY to
  // complete its label. `/BEGIN/A` is valid 8-char base64; the clean block must
  // close at its real END and keep the post-block tail.
  const slashB64 = '-----BEGIN PRIVATE KEY-----\n/BEGIN/A\n-----END PRIVATE KEY-----\nAFTER-SLASH-BASE64';
  expect(scrubTraceArtifactText(slashB64)).toBe('<redacted>\nAFTER-SLASH-BASE64');
  // Positive control: the same shape with a non-slash base64 token is unchanged
  // in the precision expectation (tail kept).
  const slashControl = '-----BEGIN PRIVATE KEY-----\n/AAAAA/A\n-----END PRIVATE KEY-----\nAFTER-CTRL';
  expect(scrubTraceArtifactText(slashControl)).toBe('<redacted>\nAFTER-CTRL');

  // P2-3: compact PUBLICKEY and a single-dash unknown declaration inside an
  // active block converge closed; the secret after the first END cannot survive.
  for (const nested of ['XBEGIN PUBLICKEY', 'XBEGIN UNKNOWN-']) {
    const input = [
      '-----BEGIN PRIVATE KEY-----', 'outer', nested, 'inner',
      '-----END PRIVATE KEY-----', 'LEAK-COMPACT', '-----END PRIVATE KEY-----',
    ].join('\n');
    expect(scrubTraceArtifactText(input)).not.toContain('LEAK-COMPACT');
  }
  // Isolated forms with NO second/orphan END: the nested structural marker must
  // itself converge (these pin the compact-label / short-dash fallback without
  // the orphan-END rule rescuing the post-close secret).
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nouter\nXBEGIN PUBLICKEY\ninner\n-----END PRIVATE KEY-----\nLEAK-PUBKEY-SOLO',
  )).not.toContain('LEAK-PUBKEY-SOLO');
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nouter\nXBEGIN UNKNOWN-\ninner\n-----END PRIVATE KEY-----\nLEAK-DASH-SOLO',
  )).not.toContain('LEAK-DASH-SOLO');
  // Base64 negative controls with no dash/label still keep AFTER.
  for (const body of ['AAABEGINCCC', '1BEGIN0=', 'AAABEGINECCC']) {
    const out = scrubTraceArtifactText(`-----BEGIN PRIVATE KEY-----\n\n${body}\n\n-----END PRIVATE KEY-----\n\nAFTER`);
    expect(out.endsWith('\nAFTER')).toBe(true);
  }

  // P2-4: a letter-glued BEGIN whose NEXT line is an explicit PRIVATE/PUBLIC KEY
  // continuation converges inside an active block (without borrowing an END).
  const gluedSplit = [
    '-----BEGIN PRIVATE KEY-----', 'outer', 'XBEGIN', 'PRIVATE KEY', 'inner',
    '-----END PRIVATE KEY-----', 'LEAK-X-GLUED-PRIVATE-SPLIT', '-----END PRIVATE KEY-----',
  ].join('\n');
  expect(scrubTraceArtifactText(gluedSplit)).not.toContain('LEAK-X-GLUED-PRIVATE-SPLIT');
  const b64Split = [
    '-----BEGIN PRIVATE KEY-----', 'outer', 'AAABEGINCCC', 'PRIVATE KEY', 'inner',
    '-----END PRIVATE KEY-----', 'LEAK-B64-SPLIT', '-----END PRIVATE KEY-----',
  ].join('\n');
  expect(scrubTraceArtifactText(b64Split)).not.toContain('LEAK-B64-SPLIT');
  const publicNext = [
    '-----BEGIN PRIVATE KEY-----', 'outer', 'XBEGIN', 'PUBLIC KEY', 'inner',
    '-----END PRIVATE KEY-----', 'LEAK-PUB-NEXT', '-----END PRIVATE KEY-----',
  ].join('\n');
  expect(scrubTraceArtifactText(publicNext)).not.toContain('LEAK-PUB-NEXT');
  // Solo active forms with no second END pin the candidate-adjacent continuation
  // recognition itself (the orphan-END rule cannot rescue these).
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nouter\nXBEGIN\nPRIVATE KEY\ninner\n-----END PRIVATE KEY-----\nLEAK-4-SOLO',
  )).not.toContain('LEAK-4-SOLO');
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nouter\nAAABEGINCCC\nPRIVATE KEY\ninner\n-----END PRIVATE KEY-----\nLEAK-4B64-SOLO',
  )).not.toContain('LEAK-4B64-SOLO');

  // P2-5: truncated private prefixes at EOF fail closed (dash-led and bare).
  expect(scrubTraceArtifactText('-----BEGIN PRIVATE\nSECRET-PARTIAL-DASH')).not.toContain('SECRET-PARTIAL-DASH');
  expect(scrubTraceArtifactText('BEGIN PRIVATE\nSECRET-PARTIAL-BARE')).not.toContain('SECRET-PARTIAL-BARE');
  // An orphan private END at trace start redacts the preceding suspected
  // material but keeps the tail after the marker.
  expect(scrubTraceArtifactText('SECRET-KEY-MATERIAL\n-----END PRIVATE KEY-----\nAFTER'))
    .toBe('<redacted>\nAFTER');
  // Ordinary non-private orphan ENDs are precision controls and stay verbatim.
  for (const end of ['-----END CERTIFICATE-----', '-----END PUBLIC KEY-----']) {
    const input = `ORDINARY-PREFIX\n${end}\nAFTER-KEEP`;
    expect(scrubTraceArtifactText(input)).toBe(input);
  }

  // P2-6: an escaped quoted password spanning a literal CR/LF/CRLF is erased to
  // the matching closing delimiter, including the post-newline half.
  const eols = ['\n', '\r\n', '\r'];
  for (const eol of eols) {
    const input = String.raw`{\"password\":\"BEFORE` + eol + String.raw`AFTER-SECRET\"`;
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain('AFTER-SECRET');
    expect(out).not.toContain('BEFORE');
  }

  // P2-7: a truncated but definite PUBLIC split must be preserved verbatim
  // (no deep PRIVATE label is present), rather than erased to EOF.
  const publicTrunc = '-----BEGIN PUBLIC\n' + 'ordinary\n'.repeat(9) + 'PUBLIC-TAIL';
  expect(scrubTraceArtifactText(publicTrunc)).toBe(publicTrunc);
  // The same budget shape with an unresolved empty/unknown dash-led label still
  // fails closed (a deep PRIVATE KEY could hide past the window).
  const dashCap = '-----BEGIN\n' + 'GLUELINE\n'.repeat(12) + 'PRIVATE KEY-----\nSECRET-DASH-CAP-R25\n-----END PRIVATE KEY-----';
  expect(scrubTraceArtifactText(dashCap)).not.toContain('SECRET-DASH-CAP-R25');

  // Perf: per-candidate resolution over a dense multi-BEGIN line stays linear
  // and leaves the no-label storm unchanged.
  const denseMulti = ('1BEGIN0= BEGIN ').repeat(8_000);
  const t0 = Date.now();
  expect(scrubTraceArtifactText(denseMulti)).toBe(denseMulti);
  expect(Date.now() - t0).toBeLessThan(2000);
});

it('#4810 R26: boundary-aware labels, barriers, structured values and quote layers', () => {
  // review 6283609406 P2-1: compact PRIVATEKEY inside strict base64 is not a label.
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nAAABEGINCCCPRIVATEKEYAAA\n-----END PRIVATE KEY-----\nAFTER-COMPACT-B64',
  )).toBe('<redacted>\nAFTER-COMPACT-B64');

  // P2-2A: a following base64 line must not complete the slash-BEGIN label.
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\n/BEGIN/A\nPRIVATEKEYAA\n-----END PRIVATE KEY-----\nAFTER-CROSSLABEL-B64',
  )).toBe('<redacted>\nAFTER-CROSSLABEL-B64');
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nAAABEGINCCC\nPRIVATEKEYAA\n-----END PRIVATE KEY-----\nAFTER2',
  )).toBe('<redacted>\nAFTER2');

  // P2-2B: the embedded base64 candidate must not anchor past the real BEGIN;
  // the common token `1BEGIN0=` stays intact.
  const multiPrefix = '1BEGIN0= BEGIN \nPRIVATE\nKEY\nSECRET-MULTI-PREFIX-NOEND';
  const multiOut = scrubTraceArtifactText(multiPrefix);
  expect(multiOut).not.toContain('SECRET-MULTI-PREFIX-NOEND');
  expect(multiOut.startsWith('1BEGIN0=')).toBe(true);

  // P2-3: a standalone bare BEGIN line inside an active block closes even with
  // no second END (length-5 `BEGIN` is not valid base64).
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nBEGIN\ninner\n-----END PRIVATE KEY-----\nLEAK-BARE-BEGIN',
  )).not.toContain('LEAK-BARE-BEGIN');
  // Glued base64 controls still keep the post-block tail.
  for (const body of ['/BEGIN/A', 'AAABEGINCCC', 'BEGINNING', '/BEGIN/CERT/']) {
    const out = scrubTraceArtifactText(`-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\nAFTER-KEEP`);
    expect(out.endsWith('\nAFTER-KEEP')).toBe(true);
  }

  // P2-4: PUBLICFOO/PUBLICLY/CERTAIN are unknown labels; a deep PRIVATE KEY past
  // the continuation budget must still fail closed (no orphan END).
  for (const word of ['PUBLICFOO', 'PUBLICLY', 'CERTAIN']) {
    const input = `-----BEGIN ${word}\n${'GLUELINE\n'.repeat(12)}PRIVATE KEY-----\nSECRET-DEEP-${word}`;
    expect(scrubTraceArtifactText(input)).not.toContain(`SECRET-DEEP-${word}`);
  }
  // The genuine bounded PUBLIC truncation control is preserved verbatim.
  const publicTrunc = '-----BEGIN PUBLIC\n' + 'ordinary\n'.repeat(9) + 'PUBLIC-TAIL-R26';
  expect(scrubTraceArtifactText(publicTrunc)).toBe(publicTrunc);

  // Supplementary 6283802294 #8: escaped Cookie with a literal multi-line value.
  const cookieMulti = String.raw`{\"Cookie\":\"foo=FIRST` + '\n' + String.raw`bar=SECOND-R26\"`;
  expect(scrubTraceArtifactText(cookieMulti)).not.toContain('SECOND-R26');
  expect(scrubTraceArtifactText(cookieMulti)).toContain('Cookie');

  // #9: keyed multi-line sessionIds array (unindented and indented) is consumed
  // to its matching close.
  for (const arr of [
    'sessionIds=[\nopaque-a-r26,\nopaque-b-r26\n]',
    'sessionIds = [\n  opaque-a-r26,\n  opaque-b-r26,\n]',
  ]) {
    const out = scrubTraceArtifactText(arr);
    expect(out).not.toContain('opaque-a-r26');
    expect(out).not.toContain('opaque-b-r26');
  }

  // #10: raw dotted assignment uses the full path classifier.
  expect(scrubTraceArtifactText('session.id=OPAQUE-DOT')).toBe('session.id=<redacted>');
  expect(scrubTraceArtifactText('request.sid=OPAQUE-SID')).not.toContain('OPAQUE-SID');
  expect(scrubTraceArtifactText('status.id=KEEP-ID')).toBe('status.id=KEEP-ID');

  // #11: malformed orphan private END fails closed to EOF; canonical keeps tail.
  const malformedOrphan = 'KEY-BEFORE\n-----END PRIVATE KEY----- trailing\nKEY-AFTER-R26';
  const malformedOut = scrubTraceArtifactText(malformedOrphan);
  expect(malformedOut).not.toContain('KEY-AFTER-R26');
  expect(malformedOut).not.toContain('KEY-BEFORE');
  const canonicalOrphan = 'SECRET-MID\n-----END PRIVATE KEY-----\nKEY-AFTER-CANON';
  const canonicalOut = scrubTraceArtifactText(canonicalOrphan);
  expect(canonicalOut).not.toContain('SECRET-MID');
  expect(canonicalOut).toContain('KEY-AFTER-CANON');

  // #12: exactly two JSON.stringify layers with a trailing content backslash.
  const bsSecret = JSON.stringify(JSON.stringify({ password: 'SECRET-BS\\' })) + '\nPUBLIC-AFTER-R26';
  const bsOut = scrubTraceArtifactText(bsSecret);
  expect(bsOut).not.toContain('SECRET-BS');
  expect(bsOut).toContain('PUBLIC-AFTER-R26');
  // No-trailing-backslash control keeps the same shape and the tail.
  const plainSecret = JSON.stringify(JSON.stringify({ password: 'SECRET-PLAIN' })) + '\nPUBLIC-AFTER-R26B';
  const plainOut = scrubTraceArtifactText(plainSecret);
  expect(plainOut).not.toContain('SECRET-PLAIN');
  expect(plainOut).toContain('PUBLIC-AFTER-R26B');

  // Perf #5: many candidates sharing one huge continuation line stay linear and
  // leave the non-eligible storm unchanged.
  const perfInput = 'BEGIN '.repeat(100) + '\n' + ('PRIVATEKEY' + ' '.repeat(8000)).repeat(100) + 'A';
  const t0 = Date.now();
  expect(scrubTraceArtifactText(perfInput)).toBe(perfInput);
  expect(Date.now() - t0).toBeLessThan(2000);
});

it('#4810 R27: glue-prefixed real phrases, punctuated base64 sole tokens, all secret structured values', () => {
  // review 6284434771 P2-1: / + = glue before a genuine separated PRIVATE/PUBLIC
  // KEY phrase must still converge inside an active block (the required
  // separator rules out compact base64).
  for (const [glue, label, secret] of [
    ['/', 'PRIVATE', 'LEAK-SLASH-PRIVATE'],
    ['+', 'PRIVATE', 'LEAK-PLUS-PRIVATE'],
    ['=', 'PRIVATE', 'LEAK-EQ-PRIVATE'],
    ['/', 'PUBLIC', 'LEAK-SLASH-PUBLIC'],
  ] as const) {
    const input = [
      '-----BEGIN PRIVATE KEY-----', 'outer',
      `XBEGIN ${glue}${label} KEY`, 'inner',
      '-----END PRIVATE KEY-----', secret,
    ].join('\n');
    expect(scrubTraceArtifactText(input)).not.toContain(secret);
  }
  // Underscore / plain-space controls still converge.
  for (const line of ['XBEGIN _PRIVATE KEY', 'XBEGIN PRIVATE KEY']) {
    const input = `-----BEGIN PRIVATE KEY-----\nouter\n${line}\ninner\n-----END PRIVATE KEY-----\nLEAK-CTRL`;
    expect(scrubTraceArtifactText(input)).not.toContain('LEAK-CTRL');
  }

  // P2-2: punctuated strict-base64 sole BEGIN tokens are not bare BEGIN lines;
  // the real END closes the outer block and AFTER survives.
  for (const body of ['/BEGIN//', '+BEGIN++']) {
    const out = scrubTraceArtifactText(
      `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\nAFTER-SOLE-B64`,
    );
    expect(out).toBe('<redacted>\nAFTER-SOLE-B64');
  }
  // A genuine bare BEGIN still converges (length 5, not valid base64).
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nBEGIN\ninner\n-----END PRIVATE KEY-----\nLEAK-BARE-R27',
  )).not.toContain('LEAK-BARE-R27');

  // P2-3: every classified secret key consumes a multi-line object/array body,
  // not only list-valued keys.
  expect(scrubTraceArtifactText('password={\nfoo=SECRET-PW-OBJ\n}')).not.toContain('SECRET-PW-OBJ');
  expect(scrubTraceArtifactText('password=[\nSECRET-PW-ARR\n]')).not.toContain('SECRET-PW-ARR');
  expect(scrubTraceArtifactText('apiKey={\nfoo=SECRET-API-OBJ\n}')).not.toContain('SECRET-API-OBJ');
  // Ordinary non-secret structured keys stay verbatim.
  expect(scrubTraceArtifactText('note={\nfoo=KEEP-NOTE-R27\n}')).toBe('note={\nfoo=KEEP-NOTE-R27\n}');

  // P2-4: unquoted structured Cookie value balances across lines.
  const cookieObj = 'Cookie={\nfoo=SECRET-COOKIE-OBJ\n}';
  expect(scrubTraceArtifactText(cookieObj)).not.toContain('SECRET-COOKIE-OBJ');
});

it('#4810 R28: later private event behind PUBLIC trunc, precise list grammar, dotted flags and index infix', () => {
  // review 6284680791 P2-1: a bounded PUBLIC/CERT truncation with a deep
  // PRIVATE KEY event later must fail closed; the ordinary PUBLIC trunc without
  // a private event is preserved.
  for (const head of ['PUBLIC', 'PUBLIC KEY', 'CERTIFICATE']) {
    const input = `-----BEGIN ${head}\n${'GLUELINE\n'.repeat(12)}PRIVATE KEY-----\nSECRET-DEEP-${head.replace(/ /g, '')}`;
    expect(scrubTraceArtifactText(input)).not.toContain(`SECRET-DEEP-${head.replace(/ /g, '')}`);
  }
  const publicOrdinary = '-----BEGIN PUBLIC\n' + 'ordinary\n'.repeat(9) + 'PUBLIC-TAIL-R28';
  expect(scrubTraceArtifactText(publicOrdinary)).toBe(publicOrdinary);

  // P2-2A: quoted list items all erased.
  expect(scrubTraceArtifactText('sessionIds="opaque-a", "opaque-b"')).not.toContain('opaque-b');
  expect(scrubTraceArtifactText('requestCookie="foo=secret"; bar=HIDDEN')).not.toContain('HIDDEN');
  // P2-2B: trailing comma/semicolon continues onto a non-indented next line.
  expect(scrubTraceArtifactText('sessionIds=opaque-a,\nopaque-b')).not.toContain('opaque-b');
  expect(scrubTraceArtifactText('requestCookie=foo=secret;\nbar=HIDDEN')).not.toContain('HIDDEN');
  // P2-2C: a scalar with no list delimiter stops at whitespace; public fields survive.
  expect(scrubTraceArtifactText('sessionId=abc user=alice status=ok'))
    .toBe('sessionId=<redacted> user=alice status=ok');
  expect(scrubTraceArtifactText('sessionIds=one,two next=public'))
    .toBe('sessionIds=<redacted> next=public');
  // P2-2D: lone CR is a line boundary, not EOF.
  expect(scrubTraceArtifactText('Cookie: a=b\rstatus=ok')).toBe('Cookie: <redacted>\rstatus=ok');
  expect(scrubTraceArtifactText('sessionId=abc\rstatus=ok')).toBe('sessionId=<redacted>\rstatus=ok');

  // P2-3: dotted CLI flags classify the full path; ordinary dotted flags stay.
  expect(scrubTraceArtifactText('--session.id=OPAQUE-FLAG')).toBe('--session.id=<redacted>');
  expect(scrubTraceArtifactText('--session.id OPAQUE-FLAG2')).not.toContain('OPAQUE-FLAG2');
  expect(scrubTraceArtifactText('--request.sid OPAQUE-SID-FLAG')).not.toContain('OPAQUE-SID-FLAG');
  expect(scrubTraceArtifactText('--status.id=KEEP-FLAG')).toContain('KEEP-FLAG');

  // P2-4: bounded numeric index infix inside session keys.
  expect(isTraceSecretKey('session2Id')).toBe(true);
  expect(scrubTraceArtifactText('session2Id=SECRET-NUM-INFIX')).toBe('session2Id=<redacted>');
  expect(isTraceSecretKey('status2Id')).toBe(false);
  expect(isTraceSecretKey('possession2Id')).toBe(false);

  // P2-5: cross-line bridge must not accept base64 `KEY=` padding.
  const b64Bridge = '-----BEGIN PRIVATE KEY-----\nAAABEGINCCCAA\nPRIVATE\nKEY=\n-----END PRIVATE KEY-----\nAFTER-KEY-BRIDGE';
  expect(scrubTraceArtifactText(b64Bridge)).toContain('AFTER-KEY-BRIDGE');
  // A real KEY----- cross-line close still converges.
  expect(scrubTraceArtifactText('BEGIN PRIVATE\nKEY-----\nSECRET-KEYDASH')).not.toContain('SECRET-KEYDASH');

  // P2-6: strong complete phrase wins over strict partial at the same start.
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY/\nSECRET-IDLE-SLASH')).not.toContain('SECRET-IDLE-SLASH');
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY+\nSECRET-IDLE-PLUS')).not.toContain('SECRET-IDLE-PLUS');
  expect(scrubTraceArtifactText('BEGIN PRIVATE KEY-\nSECRET-IDLE-DASH')).not.toContain('SECRET-IDLE-DASH');
});

it('#4810 R29: structured comments/templates, PGP BLOCK label, JSON cookie siblings and single-layer trailing backslash', () => {
  // review 6284866686 P2-7: braces inside comments/templates are not closes.
  expect(scrubTraceArtifactText('password={\n// }\nSECRET-COMMENT\n}')).not.toContain('SECRET-COMMENT');
  expect(scrubTraceArtifactText('password={\n/* } */\nSECRET-BLOCKCOMMENT\n}')).not.toContain('SECRET-BLOCKCOMMENT');
  expect(scrubTraceArtifactText('password={\nconst x = `}`;\nSECRET-TEMPLATE\n}')).not.toContain('SECRET-TEMPLATE');
  expect(scrubTraceArtifactText('note={\n// }\nKEEP-NOTE-R29\n}')).toContain('KEEP-NOTE-R29');

  // P2-8: bare terminal PGP PRIVATE KEY BLOCK (no dash/END) is a private label.
  expect(scrubTraceArtifactText('BEGIN PGP PRIVATE KEY BLOCK\nPGP-SECRET-R29')).not.toContain('PGP-SECRET-R29');
  expect(scrubTraceArtifactText('BEGIN PGP PRIVATE KEY BLOCK\r\nPGP-CRLF-R29')).not.toContain('PGP-CRLF-R29');
  expect(scrubTraceArtifactText('BEGIN PGP PRIVATE KEY BLOCK-----\nPGP-DASH-R29')).not.toContain('PGP-DASH-R29');
  expect(scrubTraceArtifactText('BEGIN RSA PRIVATE KEY\nRSA-SECRET-R29')).not.toContain('RSA-SECRET-R29');

  // P2-9: a plain JSON Cookie key is scrubbed without eating JSON siblings.
  const cookieJson = JSON.stringify({ Cookie: 'SECRET-COOKIE-R29', after: 'PUBLIC-R29' });
  const cookieOut = scrubTraceArtifactText(cookieJson);
  expect(cookieOut).not.toContain('SECRET-COOKIE-R29');
  expect(cookieOut).toContain('PUBLIC-R29');
  expect(cookieOut).toContain('after');
  // JSON scalar siblings of a session key survive too.
  expect(scrubTraceArtifactText('{"sessionId":null,"after":"PUBLIC-SIB"}')).toContain('PUBLIC-SIB');
  expect(scrubTraceArtifactText('{"sid":false,"after":"PUBLIC-SIB2"}')).toContain('PUBLIC-SIB2');

  // P2-10: exactly one JSON.stringify with a trailing value backslash still
  // closes at the real quote and keeps the following public line.
  const bsSingle = JSON.stringify({ Cookie: 'SECRET-BS-R29\\' }) + '\nPUBLICLINE-R29';
  const bsOut = scrubTraceArtifactText(bsSingle);
  expect(bsOut).not.toContain('SECRET-BS-R29');
  expect(bsOut).toContain('PUBLICLINE-R29');
});

it('#4810 R30: bounded later-private barrier, KEY /+ cross, regex literal, double-stringify cookie and cross-line PGP', () => {
  // review 6285141466 P2-1: a later INDEPENDENT canonical private block must
  // not pollute the preceding PUBLIC truncation; its own secret is redacted
  // but PUBLIC-TAIL and AFTER-LATER-BLOCK survive.
  const independent = '-----BEGIN PUBLIC\n' + 'ordinary\n'.repeat(9) + 'PUBLIC-TAIL\n'
    + '-----BEGIN PRIVATE KEY-----\nSECRET-LATER-BLOCK\n-----END PRIVATE KEY-----\nAFTER-LATER-BLOCK';
  const indOut = scrubTraceArtifactText(independent);
  expect(indOut).toContain('PUBLIC-TAIL');
  expect(indOut).toContain('AFTER-LATER-BLOCK');
  expect(indOut).not.toContain('SECRET-LATER-BLOCK');
  // The deep PRIVATE KEY inside the same truncated region still fails closed.
  const deep = `-----BEGIN PUBLIC\n${'GLUELINE\n'.repeat(12)}PRIVATE KEY-----\nSECRET-DEEP-R30`;
  expect(scrubTraceArtifactText(deep)).not.toContain('SECRET-DEEP-R30');

  // P2-2: cross-line KEY/ KEY+ converge; only KEY= (base64 padding) is exempt.
  expect(scrubTraceArtifactText('BEGIN PRIVATE\nKEY/\nSECRET-CROSS-SLASH')).not.toContain('SECRET-CROSS-SLASH');
  expect(scrubTraceArtifactText('BEGIN PRIVATE\nKEY+\nSECRET-CROSS-PLUS')).not.toContain('SECRET-CROSS-PLUS');
  expect(scrubTraceArtifactText(
    '-----BEGIN PRIVATE KEY-----\nAAABEGINCCCAA\nPRIVATE\nKEY=\n-----END PRIVATE KEY-----\nAFTER-EQ-R30',
  )).toContain('AFTER-EQ-R30');

  // P2-3: regex literal braces are not structural closes.
  expect(scrubTraceArtifactText('password={\nconst r=/}/;\nSECRET-REGEX-R30\n}')).not.toContain('SECRET-REGEX-R30');
  expect(scrubTraceArtifactText('note={\nconst r=/}/;\nKEEP-REGEX-R30\n}')).toContain('KEEP-REGEX-R30');

  // P2-4: double-stringified escaped Cookie keeps siblings.
  const dblCookie = JSON.stringify(JSON.stringify({ Cookie: 'SECRET-DC-R30', after: 'PUBLIC-DC-R30' }));
  const dcOut = scrubTraceArtifactText(dblCookie);
  expect(dcOut).not.toContain('SECRET-DC-R30');
  expect(dcOut).toContain('PUBLIC-DC-R30');
  expect(dcOut).toContain('after');

  // P2-5: cross-line PGP BLOCK is part of the label (LF and CR-only).
  expect(scrubTraceArtifactText('BEGIN PGP PRIVATE\nKEY BLOCK\nPGP-CROSS-R30')).not.toContain('PGP-CROSS-R30');
  expect(scrubTraceArtifactText('BEGIN PGP PRIVATE\rKEY BLOCK\rPGP-CROSS-CR-R30')).not.toContain('PGP-CROSS-CR-R30');
  expect(scrubTraceArtifactText('BEGIN PGP PRIVATE\nKEY BLOCK-----\nPGP-DASH-R30')).not.toContain('PGP-DASH-R30');
});

it('#4810 R31: numeric JSON closers preserved, escaped numeric siblings, dotted ordinary words', () => {
  // review 6285392151 P2-1: a numeric scalar keeps the JSON closing brace.
  for (const t of ['{"sessionId":123}', '{"Cookie":123}', '{"sessionIds":123}']) {
    const out = scrubTraceArtifactText(t);
    expect(out.endsWith('}')).toBe(true);
    expect(out).not.toContain('123');
  }

  // P2-2: double-stringified escaped numeric siblings keep after/PUBLIC.
  for (const key of ['sessionId', 'Cookie', 'sessionIds']) {
    const t = JSON.stringify(JSON.stringify({ [key]: 123, after: 'PUBLIC-R31' }));
    const out = scrubTraceArtifactText(t);
    expect(out).toContain('PUBLIC-R31');
    expect(out).toContain('after');
    expect(out).not.toContain('123');
  }

  // P3: a dotted ordinary word inherits the ordinary-word exemption.
  expect(isTraceSecretKey('monkey')).toBe(false);
  expect(isTraceSecretKey('zoo.monkey')).toBe(false);
  expect(scrubTraceArtifactText('monkey=banana')).toBe('monkey=banana');
  expect(scrubTraceArtifactText('zoo.monkey=banana')).toBe('zoo.monkey=banana');
  // Dotted secret paths remain classified.
  expect(isTraceSecretKey('session.id')).toBe(true);
  expect(isTraceSecretKey('request.sid')).toBe(true);
  expect(scrubTraceArtifactText('session.id=SECRET-DOT')).toBe('session.id=<redacted>');
});

it('#4810 R32: structural closers only in JSON context; raw opaque closers consumed', () => {
  // review 6285605828: the R31 unconditional `}])` stop truncated raw tokens.
  // Quoted JSON numeric scalars keep the closing brace...
  for (const t of ['{"sessionId":123}', '{"Cookie":123}', '{"sessionIds":123}']) {
    const out = scrubTraceArtifactText(t);
    expect(out.endsWith('}')).toBe(true);
    expect(out).not.toContain('123');
  }
  // ...but in a raw `key=value` token those chars are opaque and the secret
  // after the closer must still be erased, with the following field kept.
  expect(scrubTraceArtifactText('sessionId=abc)SECRET-PAREN user=alice'))
    .toBe('sessionId=<redacted> user=alice');
  expect(scrubTraceArtifactText('sessionId=abc]SECRET-BRACKET user=alice'))
    .toBe('sessionId=<redacted> user=alice');
  expect(scrubTraceArtifactText('sessionId=abc}SECRET-BRACE user=alice'))
    .toBe('sessionId=<redacted> user=alice');
  expect(scrubTraceArtifactText('sessionIds=abc)SECRET-LIST')).not.toContain('SECRET-LIST');
  expect(scrubTraceArtifactText('Cookie=abc}SECRET-COOKIE')).not.toContain('SECRET-COOKIE');
});

it('#4810 R33: cross-line cookie value, prose END, in-string cookie, siblings, dash keys and JSON.parse', () => {
  // review 6286194877 P2-1: cookie value on the next line must be scrubbed.
  expect(scrubTraceArtifactText('Cookie:\nSESSION-SECRET')).not.toContain('SESSION-SECRET');
  expect(scrubTraceArtifactText('Cookie:\r\nSESSION-SECRET-CRLF')).not.toContain('SESSION-SECRET-CRLF');

  // P2-2: END inside prose words is not an orphan marker.
  for (const t of [
    'we recommend private key rotation',
    'my friend private key rotation notes',
    'amend private key notes',
  ]) {
    expect(scrubTraceArtifactText(t)).toBe(t);
  }

  // P2-3: Cookie text inside a JSON string/array preserves quotes/siblings.
  const obj = '{"header":"Cookie: a=b","after":"PUBLIC-R33"}';
  const objOut = scrubTraceArtifactText(obj);
  expect(objOut).toContain('"after":"PUBLIC-R33"');
  expect(objOut.endsWith('}')).toBe(true);
  const arrOut = scrubTraceArtifactText('["Cookie: a=b", "PUBLIC-R33"]');
  expect(arrOut).toContain('"PUBLIC-R33"');
  expect(arrOut.endsWith(']')).toBe(true);

  // P2-4: unquoted comma sibling and ampersand fields preserved.
  expect(scrubTraceArtifactText('sessionId="secret",after="PUBLIC-R33"')).toContain('after="PUBLIC-R33"');
  expect(scrubTraceArtifactText('sessionId=abc&user=alice')).toBe('sessionId=<redacted>&user=alice');
  expect(scrubTraceArtifactText('Cookie=foo=bar&user=alice')).toBe('Cookie=<redacted>&user=alice');

  // P2-5A: dash-prefixed quoted JSON keys keep the closing brace.
  for (const t of ['{"--sessionId":123}', '{"-sessionId":123}', '{"--cookie":123}']) {
    const out = scrubTraceArtifactText(t);
    expect(() => JSON.parse(out)).not.toThrow();
  }
  // P2-5B: JSON scalar redaction is a balanced quoted placeholder (parseable).
  for (const k of ['sessionId', 'Cookie', 'sessionIds']) {
    for (const v of ['123', 'true', 'false', 'null']) {
      const out = scrubTraceArtifactText(`{"${k}":${v},"after":"P"}`);
      expect(() => JSON.parse(out)).not.toThrow();
    }
  }
  // Double-stringified inner JSON is also parseable after one outer parse.
  const dbl = JSON.stringify(JSON.stringify({ sessionId: 123 }));
  const dblOut = scrubTraceArtifactText(dbl);
  expect(() => JSON.parse(JSON.parse(dblOut))).not.toThrow();
});

it('#4810 R34: comma list items with =value stay sealed; ampersand only splits key= siblings', () => {
  // review 6286491395 P2-1: an arbitrary `,identifier=` must not release the
  // following list item for list-valued keys (raw unquoted `=` context).
  expect(scrubTraceArtifactText('sessionIds=one,two=SECRET-R34')).not.toContain('SECRET-R34');
  expect(scrubTraceArtifactText('sessionIds="one",two=SECRET-R34B')).not.toContain('SECRET-R34B');
  expect(scrubTraceArtifactText('sessionIds=one,opaque=SECRET-R34C')).not.toContain('SECRET-R34C');
  expect(scrubTraceArtifactText('requestCookie=foo=secret,bar=HIDDEN-R34')).not.toContain('HIDDEN-R34');
  // A quoted-value sibling after a comma still survives (raw assignment context).
  expect(scrubTraceArtifactText('sessionId="secret",after="PUBLIC-R34"')).toContain('after="PUBLIC-R34"');
  // JSON colon quoted-value sibling is preserved and parseable.
  const jsonOut = scrubTraceArtifactText('{"sessionId":"S","after":"P-R34"}');
  expect(jsonOut).toContain('"after":"P-R34"');
  expect(() => JSON.parse(jsonOut)).not.toThrow();

  // P2-2: `&` without a key= sibling is an opaque token char and must not cut
  // the secret; a real `&user=alice` sibling is preserved.
  expect(scrubTraceArtifactText('sessionId=abc&SECRET-R34-PLAIN')).not.toContain('SECRET-R34-PLAIN');
  expect(scrubTraceArtifactText('Cookie=abc&SECRET-R34-COOKIE')).not.toContain('SECRET-R34-COOKIE');
  expect(scrubTraceArtifactText('sessionId=abc&user=alice')).toBe('sessionId=<redacted>&user=alice');
  expect(scrubTraceArtifactText('Cookie=foo=bar&user=alice')).toBe('Cookie=<redacted>&user=alice');
});

it('#4810 R35: list-key comma assignment items stay sealed when quoted; scalar siblings survive', () => {
  // review 6286755333 P2: `two="SECRET"` and scalar sibling `after="PUBLIC"`
  // are raw-syntax identical. The decision must bind the CURRENT key's
  // list/scalar semantics rather than the presence of quotes alone.
  // Exact Kimi counter-examples (quoted second assignment item).
  expect(scrubTraceArtifactText('sessionIds=one,two="SECRET-QUOTED-ITEM"'))
    .toBe('sessionIds=<redacted>');
  expect(scrubTraceArtifactText('sessionIds="one",two="SECRET-QUOTED-SECOND"'))
    .not.toContain('SECRET-QUOTED-SECOND');
  expect(scrubTraceArtifactText('sessionIds=one,opaque="SECRET-QUOTED-PADDING"'))
    .toBe('sessionIds=<redacted>');
  expect(scrubTraceArtifactText('requestCookie=foo=secret,bar="HIDDEN-QUOTED-COOKIE"'))
    .toBe('requestCookie=<redacted>');

  // Bidirectional matrix: list carriers consume assignment-shaped items whether
  // the value is quoted or unquoted and whether the FIRST item is quoted.
  const listKeys = ['sessionIds', 'sessionIDs', 'sids', 'sessionids', 'requestSessionIds'];
  for (const key of listKeys) {
    expect(scrubTraceArtifactText(`${key}=one,two="SECRET-Q-${key}"`)).not.toContain(`SECRET-Q-${key}`);
    expect(scrubTraceArtifactText(`${key}="one",two="SECRET-Q2-${key}"`)).not.toContain(`SECRET-Q2-${key}`);
    expect(scrubTraceArtifactText(`${key}=one,two=SECRET-U-${key}`)).not.toContain(`SECRET-U-${key}`);
    expect(scrubTraceArtifactText(`${key}="one",two=SECRET-U2-${key}`)).not.toContain(`SECRET-U2-${key}`);
    expect(scrubTraceArtifactText(`${key}=one,opaque="SECRET-OP-${key}"`)).not.toContain(`SECRET-OP-${key}`);
  }

  // Cookie headers (colon / equals / quoted first item / mixed ; and ,).
  expect(scrubTraceArtifactText('Cookie: foo=secret,bar="HIDDEN-HDR-Q"')).not.toContain('HIDDEN-HDR-Q');
  expect(scrubTraceArtifactText('Cookie=foo=secret,bar="HIDDEN-EQ-Q"')).not.toContain('HIDDEN-EQ-Q');
  expect(scrubTraceArtifactText('Cookie: "foo=secret",bar="HIDDEN-FQ"')).not.toContain('HIDDEN-FQ');
  expect(scrubTraceArtifactText('Set-Cookie: foo=secret,bar="HIDDEN-SC"')).not.toContain('HIDDEN-SC');
  expect(scrubTraceArtifactText('cookie: a=1; b=2, c="HIDDEN-MIX"')).not.toContain('HIDDEN-MIX');

  // Scalar carriers still release the quoted common sibling (the discriminator
  // must not over-merge singular sessionId/sid).
  expect(scrubTraceArtifactText('sessionId="secret",after="PUBLIC-R35"'))
    .toBe('sessionId="<redacted>",after="PUBLIC-R35"');
  expect(scrubTraceArtifactText('sid="secret",after="PUBLIC-R35B"')).toContain('after="PUBLIC-R35B"');
  expect(scrubTraceArtifactText('sessionid="secret",after="PUBLIC-R35C"')).toContain('after="PUBLIC-R35C"');

  // Bare comma items on a singular compact carrier are still a list and seal.
  expect(scrubTraceArtifactText('sessionid=one,two,SECRET-BARE-R35'))
    .toBe('sessionid=<redacted>');
  // A whitespace-separated public field after the list survives.
  expect(scrubTraceArtifactText('sessionIds=one,two next=public-r35'))
    .toBe('sessionIds=<redacted> next=public-r35');

  // JSON structural colon siblings keep the existing path and parse.
  for (const t of ['{"sessionIds":"S","after":"P-R35"}', '{"sessionId":"S","after":"P-R35"}']) {
    const out = scrubTraceArtifactText(t);
    expect(out).toContain('"after":"P-R35"');
    expect(() => JSON.parse(out)).not.toThrow();
  }

  // A generic non-credential `ids` key is not classified as secret at all.
  expect(scrubTraceArtifactText('ids=one,two=PUBLIC-IDS-R35')).toBe('ids=one,two=PUBLIC-IDS-R35');
});

it('#4810 R36: base64 fake PEM barriers, serialized-string Cookie/PEM layers, non-list opaque suffix', () => {
  // review 6286911314 P2-2: a BEGIN/END keyword glued inside a base64 token
  // (`AAABEGINCCC`/`AAABENDCCC`) is not a structural barrier and must not hide
  // a later provable PRIVATE KEY fragment. Both exact counter-examples converge.
  const fakeBegin = '-----BEGIN PUBLIC\nAAABEGINCCC\n' + 'ordinary\n'.repeat(12)
    + 'PRIVATE KEY-----\nSECRET-DEEP-BARRIER-R36';
  const fakeEnd = '-----BEGIN PUBLIC\nAAABENDCCC\n' + 'ordinary\n'.repeat(12)
    + 'PRIVATE KEY-----\nSECRET-DEEP-END-BARRIER-R36';
  expect(scrubTraceArtifactText(fakeBegin)).toBe('<redacted>');
  expect(scrubTraceArtifactText(fakeEnd)).toBe('<redacted>');
  // The same region without the fake keyword is the documented fail-closed control.
  const noFake = '-----BEGIN PUBLIC\n' + 'ordinary\n'.repeat(12)
    + 'PRIVATE KEY-----\nSECRET-NOBAR-R36';
  expect(scrubTraceArtifactText(noFake)).toBe('<redacted>');
  // A well-formed PUBLIC + independent PRIVATE block keeps the public tail.
  const wellFormed = '-----BEGIN PUBLIC KEY-----\nPUBBODY-R36\n-----END PUBLIC KEY-----\n'
    + '-----BEGIN PRIVATE KEY-----\nPRIV-R36\n-----END PRIVATE KEY-----\nTAIL-OK-R36';
  const wf = scrubTraceArtifactText(wellFormed);
  expect(wf).toContain('PUBBODY-R36');
  expect(wf).toContain('TAIL-OK-R36');
  expect(wf).not.toContain('PRIV-R36');

  // P2-3: a double-serialized Cookie inside a JSON string must stop at the
  // matching escaping-layer close and preserve the sibling + structure.
  const cookieDbl = JSON.stringify(JSON.stringify({ header: 'Cookie: a=SECRET-COOKIE-DBL-R36', after: 'PUBLIC-DBL-R36' }));
  const cookieDblOut = scrubTraceArtifactText(cookieDbl);
  expect(cookieDblOut).not.toContain('SECRET-COOKIE-DBL-R36');
  expect(cookieDblOut).toContain('PUBLIC-DBL-R36');
  const cookieOuter = JSON.parse(cookieDblOut) as string;
  expect(() => JSON.parse(cookieOuter)).not.toThrow();
  expect(JSON.parse(cookieOuter)).toMatchObject({ after: 'PUBLIC-DBL-R36' });
  // Single-layer object + array controls.
  const cookieOne = JSON.stringify({ header: 'Cookie: a=SECRET-COOKIE-ONE-R36', after: 'PUBLIC-ONE-R36' });
  const cookieOneOut = scrubTraceArtifactText(cookieOne);
  expect(cookieOneOut).not.toContain('SECRET-COOKIE-ONE-R36');
  expect(cookieOneOut).toContain('PUBLIC-ONE-R36');
  expect(() => JSON.parse(cookieOneOut)).not.toThrow();
  const cookieArr = JSON.stringify(['Cookie: a=SECRET-COOKIE-ARR-R36', 'PUBLIC-ARR-R36']);
  const cookieArrOut = scrubTraceArtifactText(cookieArr);
  expect(cookieArrOut).not.toContain('SECRET-COOKIE-ARR-R36');
  expect(cookieArrOut).toContain('PUBLIC-ARR-R36');

  // P2-4: a PEM block whose newlines are JSON-escaped (`\n` / `\\n`) must be
  // neutralized as a whole string value without swallowing the sibling.
  const pemOne = JSON.stringify({ pem: '-----BEGIN PRIVATE KEY-----\nSECRET-PEM-ONE-R36\n-----END PRIVATE KEY-----', after: 'PUBLIC-PEM-ONE-R36' });
  const pemOneOut = scrubTraceArtifactText(pemOne);
  expect(pemOneOut).not.toContain('SECRET-PEM-ONE-R36');
  expect(pemOneOut).toContain('PUBLIC-PEM-ONE-R36');
  expect(() => JSON.parse(pemOneOut)).not.toThrow();
  const pemDbl = JSON.stringify(JSON.stringify({ pem: '-----BEGIN PRIVATE KEY-----\nSECRET-PEM-DBL-R36\n-----END PRIVATE KEY-----', after: 'PUBLIC-PEM-DBL-R36' }));
  const pemDblOut = scrubTraceArtifactText(pemDbl);
  expect(pemDblOut).not.toContain('SECRET-PEM-DBL-R36');
  expect(pemDblOut).toContain('PUBLIC-PEM-DBL-R36');
  const pemOuter = JSON.parse(pemDblOut) as string;
  const pemInner = JSON.parse(pemOuter) as { after: string };
  expect(pemInner.after).toBe('PUBLIC-PEM-DBL-R36');
  // Real-newline PEM is unaffected by the escaped pre-pass and still keeps tail.
  const realPem = '-----BEGIN PRIVATE KEY-----\nREAL-PEM-R36\n-----END PRIVATE KEY-----\nAFTER-REAL-R36';
  const realPemOut = scrubTraceArtifactText(realPem);
  expect(realPemOut).not.toContain('REAL-PEM-R36');
  expect(realPemOut).toContain('AFTER-REAL-R36');

  // P2-5: non-list sensitive assignments apply the same sibling-vs-opaque boundary.
  expect(scrubTraceArtifactText('password=abc&SECRET-AMP-R36')).toBe('password=<redacted>');
  expect(scrubTraceArtifactText('password=abc}SECRET-CLOSER-R36')).toBe('password=<redacted>');
  expect(scrubTraceArtifactText('password=abc]SECRET-BRACKET-R36')).toBe('password=<redacted>');
  expect(scrubTraceArtifactText('password=abc)SECRET-PAREN-R36')).toBe('password=<redacted>');
  expect(scrubTraceArtifactText('password=abc,SECRET-COMMA-R36')).toBe('password=<redacted>');
  expect(scrubTraceArtifactText('apiKey=abc&SECRET-API-AMP-R36')).toBe('apiKey=<redacted>');
  // A confidently quoted raw sibling after a comma is preserved; a real `&key=`
  // sibling is preserved too.
  expect(scrubTraceArtifactText('password=abc,after="PUBLIC-COMMA-R36"')).toContain('after="PUBLIC-COMMA-R36"');
  expect(scrubTraceArtifactText('password=abc&user=alice')).toBe('password=<redacted>&user=alice');
  const jsonScalar = scrubTraceArtifactText('{"password":abc}');
  expect(() => JSON.parse(jsonScalar)).not.toThrow();
  expect(jsonScalar).toBe('{"password":"<redacted>"}');
});

it('#4810 R37: escaped-PEM close must validate label/nesting and be case-insensitive', () => {
  // review 6287322055 P2: the escaped-PEM pre-pass must not settle on the first
  // case-sensitive `-----END`. A mismatched PUBLIC/CERT END or an inner END in a
  // nested block leaves the outer private region unresolved -> fail closed so
  // the tail cannot be released; a lowercase matching END is a proven close
  // and keeps the JSON sibling.

  // A: PRIVATE BEGIN closed by a non-private END — everything after it is part
  // of the unresolved private region and must be sealed.
  const mismatchPublic = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nR37-INNER-SECRET\n-----END PUBLIC KEY-----\nR37-LEAK-AFTER-PUBLIC',
    after: 'R37-PUBLIC',
  });
  const outPub = scrubTraceArtifactText(mismatchPublic);
  expect(outPub).not.toContain('R37-INNER-SECRET');
  expect(outPub).not.toContain('R37-LEAK-AFTER-PUBLIC');

  const mismatchCert = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nR37-CERT-INNER\n-----END CERTIFICATE-----\nR37-LEAK-AFTER-CERT',
  });
  const outCert = scrubTraceArtifactText(mismatchCert);
  expect(outCert).not.toContain('R37-CERT-INNER');
  expect(outCert).not.toContain('R37-LEAK-AFTER-CERT');

  // B: nested BEGIN/END — the first END closes only the inner block; the
  // truncated outer tail is still inside the unresolved outer block.
  const nested = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nR37-OUTER\n-----BEGIN PRIVATE KEY-----\nR37-INNER\n-----END PRIVATE KEY-----\nR37-LEAK-OUTER',
    after: 'R37-NESTED-PUBLIC',
  });
  const outNested = scrubTraceArtifactText(nested);
  expect(outNested).not.toContain('R37-OUTER');
  expect(outNested).not.toContain('R37-INNER');
  expect(outNested).not.toContain('R37-LEAK-OUTER');

  // A fully nested block that DOES get an outer matching END is provably closed
  // and the sibling survives + parses.
  const nestedClosed = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nR37-NO-OUTER\n-----BEGIN PRIVATE KEY-----\nR37-NO-INNER\n-----END PRIVATE KEY-----\nR37-NO-OUTER2\n-----END PRIVATE KEY-----',
    after: 'R37-NESTED-CLOSED-PUBLIC',
  });
  const outNestedClosed = scrubTraceArtifactText(nestedClosed);
  expect(outNestedClosed).not.toContain('R37-NO-');
  expect(outNestedClosed).toContain('R37-NESTED-CLOSED-PUBLIC');
  expect(() => JSON.parse(outNestedClosed)).not.toThrow();

  // C: lowercase matching END (and BEGIN) is accepted as a proven close and the
  // public sibling + JSON structure survive, single and double serialization.
  const lower = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nR37-LOWER-SECRET\n-----end private key-----',
    after: 'R37-LOWER-PUBLIC',
  });
  const outLower = scrubTraceArtifactText(lower);
  expect(outLower).not.toContain('R37-LOWER-SECRET');
  expect(outLower).toContain('R37-LOWER-PUBLIC');
  expect(() => JSON.parse(outLower)).not.toThrow();

  const lowerBoth = JSON.stringify({
    pem: '-----begin private key-----\nR37-LOWBOTH-SECRET\n-----end private key-----',
    after: 'R37-LOWBOTH-PUBLIC',
  });
  const outLowerBoth = scrubTraceArtifactText(lowerBoth);
  expect(outLowerBoth).not.toContain('R37-LOWBOTH-SECRET');
  expect(outLowerBoth).toContain('R37-LOWBOTH-PUBLIC');

  const lowerDbl = JSON.stringify(JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nR37-LOWER-DBL-SECRET\n-----end private key-----',
    after: 'R37-LOWER-DBL-PUBLIC',
  }));
  const outLowerDbl = scrubTraceArtifactText(lowerDbl);
  expect(outLowerDbl).not.toContain('R37-LOWER-DBL-SECRET');
  expect(outLowerDbl).toContain('R37-LOWER-DBL-PUBLIC');
  const parsedOuter = JSON.parse(outLowerDbl) as string;
  expect(() => JSON.parse(parsedOuter)).not.toThrow();

  // Regression control: the canonical uppercase matching block still settles.
  const upper = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nR37-UPPER-SECRET\n-----END PRIVATE KEY-----',
    after: 'R37-UPPER-PUBLIC',
  });
  const outUpper = scrubTraceArtifactText(upper);
  expect(outUpper).not.toContain('R37-UPPER-SECRET');
  expect(outUpper).toContain('R37-UPPER-PUBLIC');
});

it('#4810 R38: escaped-PEM END must exactly match the normalized BEGIN label stack', () => {
  // review 6287557178 P2: a depth-0 END that merely contains PRIVATE/PGP is not
  // a safe close. Cross-family mismatches and the NOTPRIVATE substring must
  // fail closed so the tail secret is never released; exact family matches
  // settle and preserve the public sibling.
  const mismatches: Array<[string, string, string]> = [
    ['PRIVATE KEY', 'RSA PRIVATE KEY', 'R38-RSA'],
    ['RSA PRIVATE KEY', 'EC PRIVATE KEY', 'R38-EC'],
    ['EC PRIVATE KEY', 'PRIVATE KEY', 'R38-GENERIC'],
    ['PGP PRIVATE KEY BLOCK', 'PRIVATE KEY', 'R38-PGP'],
    ['PRIVATE KEY', 'NOTPRIVATE KEY', 'R38-NOTPRIVATE'],
  ];
  for (const [beginLabel, endLabel, tag] of mismatches) {
    const input = JSON.stringify({
      pem: `-----BEGIN ${beginLabel}-----\n${tag}-SECRET\n-----END ${endLabel}-----\n${tag}-LEAK`,
      after: `${tag}-PUBLIC`,
    });
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(`${tag}-SECRET`);
    expect(out).not.toContain(`${tag}-LEAK`);
  }

  // Exact normalized-label matches settle precisely and keep the sibling.
  const exact: Array<[string, string]> = [
    ['RSA PRIVATE KEY', 'R38-RSA-MATCH'],
    ['EC PRIVATE KEY', 'R38-EC-MATCH'],
    ['PGP PRIVATE KEY BLOCK', 'R38-PGP-MATCH'],
    ['PRIVATE KEY', 'R38-GENERIC-MATCH'],
  ];
  for (const [label, tag] of exact) {
    const input = JSON.stringify({
      pem: `-----BEGIN ${label}-----\n${tag}-SECRET\n-----END ${label}-----`,
      after: `${tag}-PUBLIC`,
    });
    const out = scrubTraceArtifactText(input);
    expect(out).not.toContain(`${tag}-SECRET`);
    expect(out).toContain(`${tag}-PUBLIC`);
    expect(() => JSON.parse(out)).not.toThrow();
  }

  // A nested block whose END matches its own BEGIN while the outer label differs
  // still resolves only when the outer END matches the outer label.
  const nestedCross = JSON.stringify({
    pem: '-----BEGIN RSA PRIVATE KEY-----\nR38-OUT\n-----BEGIN EC PRIVATE KEY-----\nR38-IN\n-----END EC PRIVATE KEY-----\nR38-OUT2\n-----END RSA PRIVATE KEY-----',
    after: 'R38-NESTED-CROSS-PUBLIC',
  });
  const outNestedCross = scrubTraceArtifactText(nestedCross);
  expect(outNestedCross).not.toContain('R38-OUT');
  expect(outNestedCross).not.toContain('R38-IN');
  expect(outNestedCross).toContain('R38-NESTED-CROSS-PUBLIC');
  expect(() => JSON.parse(outNestedCross)).not.toThrow();
});

it('#4810 R39: IdList carriers, return-keyword regex, and escaped PGP PUBLIC', () => {
  // review 6287726902 P2-1: `sessionIdList` / `requestSidList` are sensitive
  // list carriers; a quoted assignment-shaped second item is a list member, not
  // a scalar sibling.
  expect(scrubTraceArtifactText('sessionIdList=one,two="SECRET-ID-LIST-R39"'))
    .not.toContain('SECRET-ID-LIST-R39');
  expect(scrubTraceArtifactText('requestSidList=one,two="SECRET-SID-LIST-R39"'))
    .not.toContain('SECRET-SID-LIST-R39');
  expect(scrubTraceArtifactText('sessionIdList="one",two="SECRET-ID-LIST2-R39"'))
    .not.toContain('SECRET-ID-LIST2-R39');
  expect(scrubTraceArtifactText('sessionIdList=one,two=SECRET-ID-UQ-R39'))
    .not.toContain('SECRET-ID-UQ-R39');
  // Singular scalar sessionId still releases the quoted common sibling.
  expect(scrubTraceArtifactText('sessionId="secret",after="PUBLIC-R39"'))
    .toContain('after="PUBLIC-R39"');
  // A bare non-credential `idList` is not classified as a secret key.
  expect(scrubTraceArtifactText('idList=one,two=PUBLIC-IDLIST-R39'))
    .toBe('idList=one,two=PUBLIC-IDLIST-R39');

  // P2-2: `/}/` after `return` is a regex literal, so its `}` must not close
  // the object early; the secret field and the independent PUBLIC line are
  // handled correctly.
  const fnObj = 'password={f: function(){ return /}/; }, foo: "SECRET-FOO-R39"}\nPUBLIC-LINE-R39';
  const outFn = scrubTraceArtifactText(fnObj);
  expect(outFn).not.toContain('SECRET-FOO-R39');
  expect(outFn).toContain('PUBLIC-LINE-R39');
  // Arrow function already worked; keep it as a control.
  const arrowObj = 'password={f: ()=> /}/, foo:"SECRET-ARROW-R39"}\nPUBLIC-ARROW-R39';
  const outArrow = scrubTraceArtifactText(arrowObj);
  expect(outArrow).not.toContain('SECRET-ARROW-R39');
  expect(outArrow).toContain('PUBLIC-ARROW-R39');
  // Genuine division (including a member-access `obj.in / 2`) still balances
  // and keeps the trailing public line.
  const divObj = 'password={v: obj.in / 2, z:"SECRET-DIV-R39"}\nPUBLIC-DIV-R39';
  const outDiv = scrubTraceArtifactText(divObj);
  expect(outDiv).not.toContain('SECRET-DIV-R39');
  expect(outDiv).toContain('PUBLIC-DIV-R39');
  // Other regex-introducing keywords.
  for (const kw of ['throw', 'typeof', 'case', 'yield', 'await']) {
    const t = `password={f: function(){ ${kw} /}/; }, z:"SECRET-KW-R39"}\nPUB-KW-R39`;
    const o = scrubTraceArtifactText(t);
    expect(o).not.toContain('SECRET-KW-R39');
    expect(o).toContain('PUB-KW-R39');
  }

  // P2-3: escaped PGP PUBLIC KEY BLOCK is public material and must survive in
  // single and double JSON serialization; PGP PRIVATE is still scrubbed.
  const pgpPublic = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nPUBLICKEYMATERIAL-R39\n-----END PGP PUBLIC KEY BLOCK-----';
  const pubOne = JSON.stringify({ pem: pgpPublic, after: 'PUBLIC-PGP-R39' });
  const outPubOne = scrubTraceArtifactText(pubOne);
  expect(outPubOne).toContain('PUBLICKEYMATERIAL-R39');
  expect(outPubOne).toContain('PUBLIC-PGP-R39');
  expect(() => JSON.parse(outPubOne)).not.toThrow();
  const pubDbl = JSON.stringify(JSON.stringify({ pem: pgpPublic, after: 'P2-R39' }));
  const outPubDbl = scrubTraceArtifactText(pubDbl);
  expect(outPubDbl).toContain('PUBLICKEYMATERIAL-R39');
  const pubOuter = JSON.parse(outPubDbl) as string;
  expect(() => JSON.parse(pubOuter)).not.toThrow();
  const pgpPrivate = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nPGPSECRET-R39\n-----END PGP PRIVATE KEY BLOCK-----';
  const privOne = JSON.stringify({ pem: pgpPrivate, after: 'P-PRIV-R39' });
  expect(scrubTraceArtifactText(privOne)).not.toContain('PGPSECRET-R39');
});

it('#4810 R40: regex-keyword context survives block/line comments', () => {
  // review 6287949430: `return` then a comment then `/}/` must still be parsed as
  // a regex so the brace inside it does not close the object early and swallow
  // the independent PUBLIC line.
  const blockComment = 'password={f: function(){ return /*c*/ /}/; }, foo: "SEC-BC-R40"}\nPUBLIC-BC-R40';
  const outBlock = scrubTraceArtifactText(blockComment);
  expect(outBlock).not.toContain('SEC-BC-R40');
  expect(outBlock).toContain('PUBLIC-BC-R40');

  const lineComment = 'password={f: function(){ return //c\n\n/}/; }, foo: "SEC-LC-R40"}\nPUBLIC-LC-R40';
  const outLine = scrubTraceArtifactText(lineComment);
  expect(outLine).not.toContain('SEC-LC-R40');
  expect(outLine).toContain('PUBLIC-LC-R40');

  // Multiple / nested comments between keyword and regex.
  const multi = 'password={f: ()=>{ return /*a*/ /*b*/ /}/; }, z:"SEC-MC-R40"}\nPUBLIC-MC-R40';
  const outMulti = scrubTraceArtifactText(multi);
  expect(outMulti).not.toContain('SEC-MC-R40');
  expect(outMulti).toContain('PUBLIC-MC-R40');

  // A variable token after the keyword still makes the slash division even with
  // a comment in between; structure and the trailing line survive.
  const divAfterIdent = 'password={v: return?0: a /* c */ / b, z:"SEC-DI-R40"}\nPUBLIC-DI-R40';
  const outDiv = scrubTraceArtifactText(divAfterIdent);
  expect(outDiv).not.toContain('SEC-DI-R40');
  expect(outDiv).toContain('PUBLIC-DI-R40');

  // Member access across a comment stays division.
  const member = 'password={v: obj.in /*x*/ / 2, z:"SEC-MA-R40"}\nPUBLIC-MA-R40';
  const outMember = scrubTraceArtifactText(member);
  expect(outMember).not.toContain('SEC-MA-R40');
  expect(outMember).toContain('PUBLIC-MA-R40');

  // A string containing `//` earlier on the same line must not be mistaken for a
  // line comment that drops the `return` keyword context.
  const stringSlash = 'password={u:"http://x", f:function(){ return /}/; }, z:"SEC-SS-R40"}\nPUBLIC-SS-R40';
  const outString = scrubTraceArtifactText(stringSlash);
  expect(outString).not.toContain('SEC-SS-R40');
  expect(outString).toContain('PUBLIC-SS-R40');

  // No-comment control still works.
  const plain = 'password={f:function(){ return /}/; }, z:"SEC-PL-R40"}\nPUBLIC-PL-R40';
  const outPlain = scrubTraceArtifactText(plain);
  expect(outPlain).not.toContain('SEC-PL-R40');
  expect(outPlain).toContain('PUBLIC-PL-R40');
});

it('#4810 R41: spaced JSON keys, malformed escaped END, control-paren regex, fake PEM barriers', () => {
  // review 6288148355 P1: a quoted JSON key with spaces/punctuation is a real
  // sibling key, not a list item; output must stay parseable and its secret scrubbed.
  const spacedKey = '{"sessionId":123,"api key":"SECRET-JSON-SIBLING-R41"}';
  const outSpaced = scrubTraceArtifactText(spacedKey);
  expect(outSpaced).not.toContain('SECRET-JSON-SIBLING-R41');
  expect(() => JSON.parse(outSpaced)).not.toThrow();
  // Escaped (double-serialized) spaced key also works.
  const spacedDbl = JSON.stringify(JSON.stringify({ sessionId: 123, 'api key': 'SECRET-DBL-R41' }));
  const outSpacedDbl = scrubTraceArtifactText(spacedDbl);
  expect(outSpacedDbl).not.toContain('SECRET-DBL-R41');
  expect(() => JSON.parse(JSON.parse(outSpacedDbl))).not.toThrow();

  // P2: an escaped END with trailing glued token or an extra dash is not a
  // proven close; the tail must be sealed (fail closed), while a canonical END
  // still settles and preserves the sibling.
  const endTail = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nSECRET-ET-R41\n-----END PRIVATE KEY-----SECRET-TAIL-R41',
    after: 'PUBLIC-ET-R41',
  });
  expect(scrubTraceArtifactText(endTail)).not.toContain('SECRET-TAIL-R41');
  const endExtraDash = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nSECRET-ED-R41\n-----END PRIVATE KEY------\nLEAK-EXTRA-DASH-R41',
  });
  expect(scrubTraceArtifactText(endExtraDash)).not.toContain('LEAK-EXTRA-DASH-R41');
  const endOk = JSON.stringify({
    pem: '-----BEGIN PRIVATE KEY-----\nSECRET-EO-R41\n-----END PRIVATE KEY-----',
    after: 'PUBLIC-EO-R41',
  });
  const outEndOk = scrubTraceArtifactText(endOk);
  expect(outEndOk).not.toContain('SECRET-EO-R41');
  expect(outEndOk).toContain('PUBLIC-EO-R41');

  // P3: regex statement after a control-statement paren closes correctly; a
  // call/grouping paren still means division.
  const controlRe = 'password={f:function(){if(ok) /}X/.test(x);},z:"SECRET-CR-R41"}\nPUBLIC-CR-R41';
  const outControl = scrubTraceArtifactText(controlRe);
  expect(outControl).not.toContain('SECRET-CR-R41');
  expect(outControl).toContain('PUBLIC-CR-R41');
  for (const kw of ['while', 'for', 'switch']) {
    const t = `password={f:function(){${kw}(ok) /}X/.test(x);},z:"SECRET-${kw}-R41"}\nPUB-${kw}-R41`;
    const o = scrubTraceArtifactText(t);
    expect(o).not.toContain(`SECRET-${kw}-R41`);
    expect(o).toContain(`PUB-${kw}-R41`);
  }
  const callDiv = 'password={v: foo() / 2, z:"SECRET-CD-R41"}\nPUBLIC-CD-R41';
  const outCall = scrubTraceArtifactText(callDiv);
  expect(outCall).not.toContain('SECRET-CD-R41');
  expect(outCall).toContain('PUBLIC-CD-R41');

  // P4: alnum-glued base64 keyword substrings on a bare declaration line must
  // not forge a barrier over the real PRIVATE KEY event.
  for (const [line, tag] of [
    ['BEGIN AAABENDCCC PRIVATE KEY', 'END'],
    ['BEGIN AAABEGINCCC PRIVATE KEY', 'BEGIN'],
  ] as const) {
    const t = `${line}\nSECRET-BARE-${tag}-R41`;
    expect(scrubTraceArtifactText(t)).not.toContain(`SECRET-BARE-${tag}-R41`);
  }
  // The ordinary-glue control still converges.
  expect(scrubTraceArtifactText('BEGIN ORDINARY PRIVATE KEY\nSECRET-ORD-R41')).toBe('<redacted>');

  // P5: an unrelated `---` run glued to a base64-looking END token is not a
  // marker line and must not hide the deeper PRIVATE KEY event.
  const fakeDash = '-----BEGIN PUBLIC\n' + 'ordinary\n'.repeat(9)
    + 'AAABENDCCC---\nPRIVATE KEY-----\nSECRET-DEEP-DASHED-R41';
  expect(scrubTraceArtifactText(fakeDash)).not.toContain('SECRET-DEEP-DASHED-R41');
  const noFake = '-----BEGIN PUBLIC\n' + 'ordinary\n'.repeat(9)
    + 'PRIVATE KEY-----\nSECRET-NOFAKE-R41';
  expect(scrubTraceArtifactText(noFake)).not.toContain('SECRET-NOFAKE-R41');
});

it('#4810 R42: escaped JSON keys, END tails, BEGIN glue/nesting, prose barriers, serialized breaks, regex edges', () => {
  // reviews 6288402862 + 6288448435.
  // 1: quoted JSON key with escaped quote / apostrophe.
  const escQ = JSON.stringify({ sessionId: 123, 'api"key': 'SECRET-ESCQ-R42' });
  const outEscQ = scrubTraceArtifactText(escQ);
  expect(outEscQ).not.toContain('SECRET-ESCQ-R42');
  expect(() => JSON.parse(outEscQ)).not.toThrow();
  const apos = JSON.stringify({ sessionId: 123, "api'key": 'SECRET-APOS-R42' });
  const outApos = scrubTraceArtifactText(apos);
  expect(outApos).not.toContain('SECRET-APOS-R42');
  expect(() => JSON.parse(outApos)).not.toThrow();

  // 2: punctuation / spaced END tails are malformed -> fail closed.
  for (const tail of ['!LEAK-BANG-R42', '_LEAK-UND-R42', ' LEAK-SPC-R42', '.LEAK-DOT-R42']) {
    const t = JSON.stringify({ pem: `-----BEGIN PRIVATE KEY-----\nSEC-R42\n-----END PRIVATE KEY-----${tail}` });
    expect(scrubTraceArtifactText(t)).not.toContain(tail.trim());
  }
  // Canonical END still precise.
  const endOk = JSON.stringify({ pem: '-----BEGIN PRIVATE KEY-----\nSEC-OK-R42\n-----END PRIVATE KEY-----', after: 'PUB-END-R42' });
  expect(scrubTraceArtifactText(endOk)).toContain('PUB-END-R42');

  // 3: BEGIN prefix glue + bare nested BEGIN.
  const prefix = JSON.stringify({ pem: 'X-----BEGIN PRIVATE KEY-----\nIN-R42\n-----END PRIVATE KEY-----\nLEAK-PREFIX-R42' });
  expect(scrubTraceArtifactText(prefix)).not.toContain('LEAK-PREFIX-R42');
  const bareNested = JSON.stringify({ pem: '-----BEGIN PRIVATE KEY-----\nOUTER-R42\nBEGIN PRIVATE KEY\nINNER-R42\n-----END PRIVATE KEY-----\nLEAK-BARE-R42' });
  expect(scrubTraceArtifactText(bareNested)).not.toContain('LEAK-BARE-R42');

  // 4: remaining fake barriers.
  const fakeDash = '-----BEGIN PUBLIC\nAAABEGIN---CCC\n' + 'ordinary\n'.repeat(12) + 'PRIVATE KEY-----\nLEAK-FAKE-DASH-R42';
  expect(scrubTraceArtifactText(fakeDash)).not.toContain('LEAK-FAKE-DASH-R42');
  for (const prose of ['recommend', 'friend']) {
    const t = `BEGIN\n${prose}\nPRIVATE KEY\nLEAK-PROSE-R42`;
    expect(scrubTraceArtifactText(t)).not.toContain('LEAK-PROSE-R42');
  }

  // 5: serialized line-break escapes act as assignment boundaries.
  const nlAssign = JSON.stringify({ text: 'first line\nsessionId=LEAK-SESSION-R42' });
  expect(scrubTraceArtifactText(nlAssign)).not.toContain('LEAK-SESSION-R42');
  const crlfAuth = JSON.stringify({ text: 'first\r\nauthorization=LEAK-AUTH-R42' });
  expect(scrubTraceArtifactText(crlfAuth)).not.toContain('LEAK-AUTH-R42');
  const cookieLine = JSON.stringify({ headers: '\nCookie: a=SECRET-COOKIE-R42', after: 'KEEP-R42' });
  const outCookie = scrubTraceArtifactText(cookieLine);
  expect(outCookie).not.toContain('SECRET-COOKIE-R42');
  expect(outCookie).toContain('KEEP-R42');
  expect(() => JSON.parse(outCookie)).not.toThrow();
  const crlfHeaders = JSON.stringify({ headers: 'Accept: x\r\nCookie: a=SECRET-CRLF-R42\r\nX: KEEP-HEADER-R42' });
  const outCrlf = scrubTraceArtifactText(crlfHeaders);
  expect(outCrlf).not.toContain('SECRET-CRLF-R42');
  expect(outCrlf).toContain('KEEP-HEADER-R42');
  expect(() => JSON.parse(outCrlf)).not.toThrow();

  // 6: extends regex + property-control call stays division.
  const ext = 'password={f: class extends /}/ {}, z:"LEAK-EXT-R42"}\nPUBLIC-EXT-R42';
  const outExt = scrubTraceArtifactText(ext);
  expect(outExt).not.toContain('LEAK-EXT-R42');
  expect(outExt).toContain('PUBLIC-EXT-R42');
  const propIf = 'password={v:obj.if(x) / 2,z:"SECRET-IFCALL-R42"}\nPUBLIC-IFCALL-R42';
  const outIf = scrubTraceArtifactText(propIf);
  expect(outIf).not.toContain('SECRET-IFCALL-R42');
  expect(outIf).toContain('PUBLIC-IFCALL-R42');
});

it('#4810 R43: double-layer weird keys kept, END structural chars are content, strict BEGIN prefix', () => {
  // review 6288829241.
  // 1: double-serialized escaped quote / apostrophe sibling keys survive (field
  // retained, outer+inner JSON parse).
  const dblEscQ = JSON.stringify(JSON.stringify({ sessionId: 123, 'api"key': 'SECRET-DQ-R43' }));
  const outDq = scrubTraceArtifactText(dblEscQ);
  expect(outDq).not.toContain('SECRET-DQ-R43');
  expect(outDq).toContain('api');
  expect(() => { const outer = JSON.parse(outDq) as string; JSON.parse(outer); }).not.toThrow();

  const dblApos = JSON.stringify(JSON.stringify({ sessionId: 123, "api'key": 'SECRET-DA-R43' }));
  const outDa = scrubTraceArtifactText(dblApos);
  expect(outDa).not.toContain('SECRET-DA-R43');
  expect(outDa).toContain('api');
  expect(() => { const outer = JSON.parse(outDa) as string; JSON.parse(outer); }).not.toThrow();

  // 2: `, } ]` directly after the END run are still string content, not outer
  // structural punctuation; the tail secret must be sealed.
  for (const [tail, tag] of [[',LEAK-C-R43', 'C'], ['}LEAK-B-R43', 'B'], [']LEAK-K-R43', 'K']] as const) {
    const t = JSON.stringify({ pem: `-----BEGIN PRIVATE KEY-----\nS-R43\n-----END PRIVATE KEY-----${tail}` });
    expect(scrubTraceArtifactText(t)).not.toContain(`LEAK-${tag}-R43`);
  }
  // Canonical END + real closing quote still preserves the sibling.
  const canon = JSON.stringify({ pem: '-----BEGIN PRIVATE KEY-----\nS-R43\n-----END PRIVATE KEY-----', after: 'PUB-R43' });
  expect(scrubTraceArtifactText(canon)).toContain('PUB-R43');

  // 3: space / dot / slash immediately before the lead dash run are not a
  // canonical line/string start -> fail closed.
  for (const [pre, tag] of [[' ', 'SP'], ['X.', 'DT'], ['/', 'SL']] as const) {
    const t = JSON.stringify({ pem: `${pre}-----BEGIN PRIVATE KEY-----\nIN-R43\n-----END PRIVATE KEY-----\nLEAK-${tag}-R43` });
    expect(scrubTraceArtifactText(t)).not.toContain(`LEAK-${tag}-R43`);
  }
  // Canonical start (right after the opening quote) settles and keeps sibling.
  const canonBegin = JSON.stringify({ pem: '-----BEGIN PRIVATE KEY-----\nIN-R43\n-----END PRIVATE KEY-----', after: 'PUBB-R43' });
  expect(scrubTraceArtifactText(canonBegin)).toContain('PUBB-R43');
});

it('#4810 R44: escaped backslash/quote content after END is not the string close', () => {
  // review 6289041249: in single-layer JSON these escaped sequences are string
  // CONTENT before the real closing quote; the tail secret must be sealed.
  const cases: Array<[string, string]> = [
    ['-----BEGIN PRIVATE KEY-----\nSECRET-A\n-----END PRIVATE KEY-----\\LEAK-BACKSLASH-R44', 'LEAK-BACKSLASH-R44'],
    ["-----BEGIN PRIVATE KEY-----\nSECRET-B\n-----END PRIVATE KEY-----\\'LEAK-APOSTROPHE-R44", 'LEAK-APOSTROPHE-R44'],
    ['-----BEGIN PRIVATE KEY-----\nSECRET-C\n-----END PRIVATE KEY-----\\"LEAK-QUOTE-R44', 'LEAK-QUOTE-R44'],
  ];
  for (const [pem, leak] of cases) {
    const t = JSON.stringify({ pem, after: 'PUB-R44' });
    const out = scrubTraceArtifactText(t);
    expect(out).not.toContain(leak);
  }
  // A genuine close (optionally after a trailing escaped newline) still settles
  // precisely and keeps the sibling.
  const ok = JSON.stringify({ pem: '-----BEGIN PRIVATE KEY-----\nS-R44\n-----END PRIVATE KEY-----', after: 'PUBOK-R44' });
  const outOk = scrubTraceArtifactText(ok);
  expect(outOk).toContain('PUBOK-R44');
  expect(outOk).not.toContain('S-R44');
  const okNl = JSON.stringify({ pem: '-----BEGIN PRIVATE KEY-----\nS-R44\n-----END PRIVATE KEY-----\n', after: 'PUB-NL-R44' });
  expect(scrubTraceArtifactText(okNl)).toContain('PUB-NL-R44');
});

it('#4810 R45: long JSON gap, cookie literal break run, double newline cookie, quoted-literal division', () => {
  // review 6289133555.
  // 1: a long run of JSON whitespace before the next key must not exceed the
  // comma lookahead and release the sibling secret.
  const longGap = '{"sessionIds":123,' + ' '.repeat(170) + '"password":"SECRET-LONG-R45"}';
  const outLong = scrubTraceArtifactText(longGap);
  expect(outLong).not.toContain('SECRET-LONG-R45');
  expect(() => JSON.parse(outLong)).not.toThrow();
  expect(scrubTraceArtifactText('{"sessionIds":123, "password":"SECRET-SHORT-R45"}'))
    .not.toContain('SECRET-SHORT-R45');

  // 2: a literal backslash-n inside a cookie value (doubled run after JSON
  // encoding) is content, not a serialized line end; single + double layer.
  const litSingle = JSON.stringify({ headers: '\nCookie: a=SECRET\\nSTILL-R45', after: 'PUB-LIT-R45' });
  expect(scrubTraceArtifactText(litSingle)).not.toContain('STILL-R45');
  const litDouble = JSON.stringify(JSON.stringify({ headers: '\nCookie: a=SECRET\\nSTILL-DBL-R45', after: 'P2' }));
  expect(scrubTraceArtifactText(litDouble)).not.toContain('STILL-DBL-R45');

  // 3: double-serialized leading-newline Cookie pairs the correct layer quote
  // and preserves the after sibling + outer/inner JSON.
  const dblNl = JSON.stringify(JSON.stringify({ headers: '\nCookie: a=SECRET-DNL-R45', after: 'PUBLIC-DNL-R45' }));
  const outDblNl = scrubTraceArtifactText(dblNl);
  expect(outDblNl).not.toContain('SECRET-DNL-R45');
  expect(outDblNl).toContain('PUBLIC-DNL-R45');
  expect(() => { const o = JSON.parse(outDblNl) as string; JSON.parse(o); }).not.toThrow();
  const singleNl = JSON.stringify({ headers: '\nCookie: a=SECRET-SNL-R45', after: 'PUBLIC-SNL-R45' });
  expect(scrubTraceArtifactText(singleNl)).toContain('PUBLIC-SNL-R45');

  // 4: division after a completed quoted/template literal is not a regex.
  const quotedDiv = 'password={v:"x" / 2,z:"SECRET-QD-R45"}\nPUBLIC-QD-R45';
  const outQd = scrubTraceArtifactText(quotedDiv);
  expect(outQd).not.toContain('SECRET-QD-R45');
  expect(outQd).toContain('PUBLIC-QD-R45');
  const templDiv = 'password={v:`x` / 2,z:"SECRET-TD-R45"}\nPUBLIC-TD-R45';
  const outTd = scrubTraceArtifactText(templDiv);
  expect(outTd).not.toContain('SECRET-TD-R45');
  expect(outTd).toContain('PUBLIC-TD-R45');
  expect(scrubTraceArtifactText('password={v:2 / 2,z:"SEC-NUM-R45"}\nPUBLIC-NUM-R45'))
    .toContain('PUBLIC-NUM-R45');
});

it('#4810 R46: close-after-END guard, prefixed-header cookie opener, keyword literal division', () => {
  // review 6289421583.
  // 1: a body quote BEFORE the END must not pair as the enclosing close.
  const beforeEnd = 'prefix="PUBLIC";\\n-----BEGIN PRIVATE KEY-----\\nSECRET-BEFORE-END " still\\n-----END PRIVATE KEY-----\\nLEAK-CLOSE-BEFORE-R46';
  expect(scrubTraceArtifactText(JSON.stringify({ pem: beforeEnd }))).not.toContain('LEAK-CLOSE-BEFORE-R46');

  // 2: a Cookie preceded by other headers must keep the following header name,
  // single and double serialization.
  const headers = 'X-Test: PUBLIC-BEFORE\nCookie: a=SECRET-PREFIXED-R46\nX-After: PUBLIC-AFTER-R46';
  const outH = scrubTraceArtifactText(JSON.stringify({ headers, after: 'SIB-R46' }));
  expect(outH).not.toContain('SECRET-PREFIXED-R46');
  expect(outH).toContain('X-After: PUBLIC-AFTER-R46');
  const outHd = scrubTraceArtifactText(JSON.stringify(JSON.stringify({ headers, after: 'SIB2' })));
  expect(outHd).not.toContain('SECRET-PREFIXED-R46');
  expect(outHd).toContain('X-After');
  expect(outHd).toContain('PUBLIC-AFTER-R46');
  expect(() => { const o = JSON.parse(outHd) as string; JSON.parse(o); }).not.toThrow();

  // 3: keyword followed by a closed string/template then division stays division.
  for (const lit of ['"x"', '`x`']) {
    const t = `password={v:typeof ${lit} / 2,z:"SEC-KD-R46"}\nPUBLIC-KD-R46`;
    const o = scrubTraceArtifactText(t);
    expect(o).not.toContain('SEC-KD-R46');
    expect(o).toContain('PUBLIC-KD-R46');
  }
  // The regex-after-keyword control still works.
  const re = 'password={f:function(){ return /}/; },z:"SEC-RE-R46"}\nPUBLIC-RE-R46';
  const outRe = scrubTraceArtifactText(re);
  expect(outRe).not.toContain('SEC-RE-R46');
  expect(outRe).toContain('PUBLIC-RE-R46');
});

it('#4810 R47: many repeated serialized cookies stay correct and linear', () => {
  // review 6289603842: the per-Cookie backward opener scan was quadratic.
  // Correctness for a long repeated header block (the index-based lookup keeps
  // this fast); every cookie secret must be removed and the tail preserved.
  const count = 400;
  const block = ('X-Test: PUBLIC-BEFORE\\nCookie: a=SECRET-REP-R47\\n').repeat(count);
  const input = JSON.stringify({ headers: block + 'X-After: PUBLIC-AFTER-R47' });
  const t0 = Date.now();
  const out = scrubTraceArtifactText(input);
  const elapsed = Date.now() - t0;
  expect(out).not.toContain('SECRET-REP-R47');
  expect(out).toContain('PUBLIC-AFTER-R47');
  expect(out.match(/<redacted>/g)?.length).toBeGreaterThanOrEqual(count);
  // Generous ceiling; the old quadratic implementation took >1s at 2k cookies.
  expect(elapsed).toBeLessThan(2000);
});

it('scrubs inherited trace paths and forwards the assigned path to tmux and Codex tool shells', () => {
  const env: NodeJS.ProcessEnv = {
    BOTMUX_ONCALL_TRACE_DIR: '/stale/path',
    [ONCALL_BYTEDCLI_TRACE_BIN_ENV]: '/stale/oncall-trace-bin',
    PATH: '/stale/oncall-trace-bin:/usr/bin',
  };
  scrubSessionTurnMarkerEnv(env);
  expect(env.BOTMUX_ONCALL_TRACE_DIR).toBeUndefined();
  expect(env[ONCALL_BYTEDCLI_TRACE_BIN_ENV]).toBeUndefined();
  expect(env.PATH).toBe('/usr/bin');
  applyOncallTraceDirEnv(env, '/my trace/path');
  applyOncallBytedcliTraceBinEnv(env, '/my trace/bin');
  expect(buildBotmuxEnvAssignments(env)).toContain('BOTMUX_ONCALL_TRACE_DIR=/my trace/path');
  expect(buildBotmuxEnvAssignments(env)).toContain(`${ONCALL_BYTEDCLI_TRACE_BIN_ENV}=/my trace/bin`);
  const codex = createCliAdapterSync('codex');
  const args = codex.buildArgs({ sessionId: 'test-session', resume: false, shellSubprocessEnv: env });
  expect(args).toContain('shell_environment_policy.set.BOTMUX_ONCALL_TRACE_DIR="/my trace/path"');
  expect(args).toContain(`shell_environment_policy.set.${ONCALL_BYTEDCLI_TRACE_BIN_ENV}="/my trace/bin"`);
  applyOncallTraceDirEnv(env, undefined);
  applyOncallBytedcliTraceBinEnv(env, undefined);
  expect(buildBotmuxEnvAssignments(env)).not.toContain('BOTMUX_ONCALL_TRACE_DIR=/my trace/path');
  expect(buildBotmuxEnvAssignments(env)).not.toContain(`${ONCALL_BYTEDCLI_TRACE_BIN_ENV}=/my trace/bin`);
  expect(codex.buildArgs({ sessionId: 'test-session', resume: false, shellSubprocessEnv: env }))
    .not.toContain('shell_environment_policy.set.BOTMUX_ONCALL_TRACE_DIR="/my trace/path"');
  expect(codex.buildArgs({ sessionId: 'test-session', resume: false, shellSubprocessEnv: env }))
    .not.toContain(`shell_environment_policy.set.${ONCALL_BYTEDCLI_TRACE_BIN_ENV}="/my trace/bin"`);
});
