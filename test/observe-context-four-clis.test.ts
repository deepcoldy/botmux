/**
 * Real end-to-end verification for native context observation across
 * `minimax`, `kimi`, `pi`, and `traex`:
 *   real on-disk artifacts (SQLite / config.toml + wire.jsonl / Pi JSONL +
 *   models.json / TraeX rollout JSONL)
 *     -> getSessionUsageWithContext
 *     -> buildContextUsage / composeRowFromActive
 *     -> normalizeSessionRow
 *     -> `botmux observe --session <id>` over real loopback HMAC IPC.
 *
 * Nothing between the filesystem and the CLI stdout is mocked.
 */
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../src/config.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import {
  __resetSessionUsageCachesForTest,
  getSessionUsageWithContext,
} from '../src/core/cost-calculator.js';
import { composeRowFromActive } from '../src/core/dashboard-rows.js';
import { buildContextUsage } from '../src/core/session-context-usage.js';
import type { DaemonSession } from '../src/core/types.js';
import { cliAuthBind, verifyHmac } from '../src/dashboard/auth.js';
import {
  readMinimaxUsageWithObservation,
  resetMinimaxUsageCacheForTest,
} from '../src/services/minimax-usage.js';
import {
  piPersistentTranscriptDir,
  piSessionDirName,
} from '../src/services/pi-transcript.js';
import { normalizeSessionRow } from '../src/services/session-observe.js';
import { openDatabaseSyncNow } from '../src/services/sqlite-compat.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';
import { makeKimiSession, wire } from './helpers/kimi-wire-fixture.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const T0 = Date.parse('2026-10-21T08:00:00.000Z');
const iso = (sec: number) => new Date(T0 + sec * 1000).toISOString();
const SECRET = 'observe-four-clis-secret';

let root: string;
let prevDataDir: string;
let prevEnv: Record<string, string | undefined>;
let server: Server | undefined;

function restoreEnvVar(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeDaemonSession(opts: {
  cliId: 'minimax' | 'kimi' | 'pi' | 'traex';
  sessionId: string;
  cliSessionId?: string;
  workingDir: string;
  larkAppId?: string;
}): DaemonSession {
  const larkAppId = opts.larkAppId ?? 'cli_observe_four';
  return {
    session: {
      sessionId: opts.sessionId,
      cliSessionId: opts.cliSessionId,
      cliId: opts.cliId,
      larkAppId,
      chatId: 'oc_observe_four',
      rootMessageId: 'om_observe_four',
      title: `observe-${opts.cliId}`,
      status: 'active',
      createdAt: new Date(T0).toISOString(),
      workingDir: opts.workingDir,
    },
    worker: { killed: false },
    workerReady: true,
    lastScreenStatus: 'idle',
    workerPort: null,
    workerToken: null,
    larkAppId,
    chatId: 'oc_observe_four',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: T0,
    cliVersion: 'test',
    lastMessageAt: T0,
    hasHistory: false,
    workingDir: opts.workingDir,
  } as unknown as DaemonSession;
}

function persistUsageSession(opts: {
  cliId: 'pi' | 'kimi' | 'traex';
  cliSessionId?: string;
  workingDir: string;
  larkAppId: string;
  adopted?: boolean;
  scratch?: boolean;
}) {
  const session = createSession('oc_observe_four_native', 'om_observe_four_native', 'native usage', 'group', 'thread');
  Object.assign(session, {
    larkAppId: opts.larkAppId,
    cliId: opts.cliId,
    cliSessionId: opts.cliSessionId,
    workingDir: opts.workingDir,
    ...(opts.scratch ? { sandbox: 'scratch' as const } : {}),
    ...(opts.adopted ? {
      adoptedFrom: {
        source: 'tmux' as const,
        tmuxTarget: 'observe-four:1.0',
        originalCliPid: 4242,
        sessionId: opts.cliSessionId,
        cliId: opts.cliId,
        cwd: opts.workingDir,
      },
    } : {}),
  });
  updateSession(session);
  return session;
}

function createMinimaxFixture(minimaxRoot: string, nativeSid: string, rows: Array<{
  usedTokens: number;
  windowTokens: number;
  createdAtMs: number | null;
  sessionId?: string;
}>): string {
  mkdirSync(join(minimaxRoot, 'v2', 'sqlite'), { recursive: true });
  const dbPath = join(minimaxRoot, 'v2', 'sqlite', 'runtime-state.sqlite');
  const db = openDatabaseSyncNow(dbPath)!;
  try {
    db.exec(`
      CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, history_relative_dir TEXT);
      CREATE TABLE local_runtime_token_usage (
        id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, model TEXT, ts INTEGER,
        input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER
      );
      CREATE TABLE local_runtime_message_rows (
        id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, created_at_ms INTEGER, data_json TEXT
      );
    `);
    const history = '2026/10/21/08-00-00-000-session_observe_test';
    const sessionDir = join(minimaxRoot, 'v2', 'sessions', history);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'manifest.json'), JSON.stringify({ sessionId: nativeSid }));
    writeFileSync(join(sessionDir, 'llm-call.json'), JSON.stringify({ model: 'MiniMax-M3', thinkingLevel: 'high' }));

    db.prepare('INSERT INTO local_runtime_sessions VALUES (?, ?)').run(nativeSid, history);
    db.prepare(
      `INSERT INTO local_runtime_token_usage
        (session_id, turn_id, model, ts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(nativeSid, 'turn-1', 'MiniMax-M3', T0 + 10_000, 1200, 300, 4000, 500);

    const insertRow = db.prepare(
      'INSERT INTO local_runtime_message_rows (session_id, role, created_at_ms, data_json) VALUES (?, ?, ?, ?)',
    );
    for (const row of rows) {
      insertRow.run(
        row.sessionId ?? nativeSid,
        'assistant',
        row.createdAtMs,
        JSON.stringify({
          context_usage: {
            usedTokens: row.usedTokens,
            contextWindowTokens: row.windowTokens,
          },
        }),
      );
    }
  } finally {
    db.close();
  }
  return dbPath;
}

function writePiModelsCatalog(profile: string, providers: Record<string, unknown>): void {
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'models.json'), JSON.stringify({ providers }));
}

function createPiUsageFixture(
  nativeDir: string,
  cliSessionId: string,
  workDir: string,
  input: { provider?: string; model: string; usedTokens: number; measuredAtMs: number },
): void {
  mkdirSync(nativeDir, { recursive: true });
  writeFileSync(join(nativeDir, `2026-10-21T08-00-00_${cliSessionId}.jsonl`), [
    JSON.stringify({ type: 'session', id: cliSessionId, cwd: workDir, timestamp: iso(0) }),
    JSON.stringify({
      type: 'message',
      timestamp: new Date(input.measuredAtMs).toISOString(),
      message: {
        id: `pi-observe-${cliSessionId}`,
        role: 'assistant',
        ...(input.provider ? { provider: input.provider } : {}),
        model: input.model,
        usage: { input: input.usedTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: input.usedTokens },
      },
    }),
    '',
  ].join('\n'));
}

async function runCliSnippet(source: string, env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawnTsEvalWithRepoImports(source, {
    cwd: process.cwd(),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', chunk => { stdout += chunk; });
  child.stderr!.on('data', chunk => { stderr += chunk; });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  return { status, stdout, stderr };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'botmux-observe-four-clis-'));
  prevDataDir = config.session.dataDir;
  config.session.dataDir = join(root, 'botmux-data');
  mkdirSync(config.session.dataDir, { recursive: true });
  initSessionStore('cli_observe_four', { owner: true });
  prevEnv = {
    MINIMAX_DATA_DIR: process.env.MINIMAX_DATA_DIR,
    KIMI_CODE_HOME: process.env.KIMI_CODE_HOME,
    TRAE_HOME: process.env.TRAE_HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  };
  __resetSessionUsageCachesForTest();
  resetMinimaxUsageCacheForTest();
  __testOnly_resetBotRegistry();
});

afterEach(async () => {
  if (server) {
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
  }
  initSessionStore('observe-four-clis-cleanup');
  config.session.dataDir = prevDataDir;
  restoreEnvVar('MINIMAX_DATA_DIR', prevEnv.MINIMAX_DATA_DIR);
  restoreEnvVar('KIMI_CODE_HOME', prevEnv.KIMI_CODE_HOME);
  restoreEnvVar('TRAE_HOME', prevEnv.TRAE_HOME);
  restoreEnvVar('PI_CODING_AGENT_DIR', prevEnv.PI_CODING_AGENT_DIR);
  __resetSessionUsageCachesForTest();
  resetMinimaxUsageCacheForTest();
  __testOnly_resetBotRegistry();
  rmSync(root, { recursive: true, force: true });
});

describe('botmux observe native context for minimax, kimi, pi, and traex', () => {
  it('MiniMax: reads real SQLite local_runtime_message_rows context and created_at_ms end-to-end', () => {
    const minimaxRoot = join(root, 'minimax');
    process.env.MINIMAX_DATA_DIR = minimaxRoot;
    const nativeSid = 'mvs_observe_e2e_1';
    const dbPath = createMinimaxFixture(minimaxRoot, nativeSid, [
      { usedTokens: 180_000, windowTokens: 512_000, createdAtMs: T0 + 10_000 },
      { usedTokens: 42_500, windowTokens: 512_000, createdAtMs: T0 + 25_000 },
      { usedTokens: 499_000, windowTokens: 512_000, createdAtMs: T0 + 99_000, sessionId: 'mvs_other_session' },
    ]);

    const direct = readMinimaxUsageWithObservation(dbPath, nativeSid, true);
    expect(direct.latestContextAtMs).toBe(T0 + 25_000);
    expect(direct.snapshot?.context).toEqual({
      usedTokens: 42_500,
      windowTokens: 512_000,
      percentUsed: 8,
    });

    const query = {
      cliId: 'minimax' as const,
      sessionId: 'botmux-minimax-1',
      cliSessionId: nativeSid,
      cwd: root,
      fresh: true,
    };
    const usage = getSessionUsageWithContext(query);
    expect(usage.snapshot.context).toEqual({
      usedTokens: 42_500,
      windowTokens: 512_000,
      percentUsed: 8,
    });
    expect(usage.contextObservation).toEqual({
      measuredAtMs: T0 + 25_000,
      compactions: null,
      source: 'minimax-sqlite',
    });

    const expectedContext = {
      usedTokens: 42_500,
      windowTokens: 512_000,
      compactions: null,
      measuredAt: T0 + 25_000,
      source: 'minimax-sqlite',
    };
    expect(buildContextUsage(usage)).toEqual(expectedContext);

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'minimax',
      sessionId: 'botmux-minimax-1',
      cliSessionId: nativeSid,
      workingDir: root,
    }), { fresh: true });
    const observed = normalizeSessionRow(
      row as unknown as Parameters<typeof normalizeSessionRow>[0],
      { observedAt: T0 + 60_000 },
    );
    expect(observed.context).toEqual(expectedContext);
  });

  it('MiniMax: rounds percentUsed cleanly, falls back to SQLite mtime when created_at_ms is null, and omits zero usedTokens', () => {
    const minimaxRoot = join(root, 'minimax-edge');
    process.env.MINIMAX_DATA_DIR = minimaxRoot;
    const nativeSid = 'mvs_observe_edge_1';
    const dbPath = createMinimaxFixture(minimaxRoot, nativeSid, [
      // 49_152 / 200_000 = 24.576% -> rounds to 25
      { usedTokens: 49_152, windowTokens: 200_000, createdAtMs: null },
    ]);

    const expectedMtime = Math.round(statSync(dbPath).mtimeMs);
    const usage = getSessionUsageWithContext({
      cliId: 'minimax',
      sessionId: 'botmux-minimax-edge',
      cliSessionId: nativeSid,
      fresh: true,
    });
    expect(usage.snapshot.context).toEqual({
      usedTokens: 49_152,
      windowTokens: 200_000,
      percentUsed: 25,
    });
    expect(usage.contextObservation).toEqual({
      measuredAtMs: expectedMtime,
      compactions: null,
      source: 'minimax-sqlite',
    });

    // Zero usedTokens must not emit a bogus context observation.
    const zeroRoot = join(root, 'minimax-zero');
    process.env.MINIMAX_DATA_DIR = zeroRoot;
    createMinimaxFixture(zeroRoot, 'mvs_zero', [
      { usedTokens: 0, windowTokens: 512_000, createdAtMs: T0 + 30_000 },
    ]);
    resetMinimaxUsageCacheForTest();
    const zeroUsage = getSessionUsageWithContext({
      cliId: 'minimax',
      sessionId: 'botmux-minimax-zero',
      cliSessionId: 'mvs_zero',
      fresh: true,
    });
    expect(zeroUsage.contextObservation).toBeUndefined();
    expect(buildContextUsage(zeroUsage)).toBeUndefined();
  });

  it('MiniMax: clamps a used-above-window measurement to 100% instead of reporting overfull', () => {
    // A stale row can carry usedTokens larger than the current window after a
    // model/window switch. The native gauge must never emit > 100%.
    const clampRoot = join(root, 'minimax-clamp');
    process.env.MINIMAX_DATA_DIR = clampRoot;
    const nativeSid = 'mvs_observe_clamp_1';
    createMinimaxFixture(clampRoot, nativeSid, [
      { usedTokens: 600_000, windowTokens: 512_000, createdAtMs: T0 + 12_000 },
    ]);
    resetMinimaxUsageCacheForTest();
    const direct = readMinimaxUsageWithObservation(
      join(clampRoot, 'v2', 'sqlite', 'runtime-state.sqlite'), nativeSid, true,
    );
    expect(direct.snapshot?.context?.percentUsed).toBe(100);
    const usage = getSessionUsageWithContext({
      cliId: 'minimax',
      sessionId: 'botmux-minimax-clamp',
      cliSessionId: nativeSid,
      fresh: true,
    });
    expect(usage.snapshot.context?.percentUsed).toBe(100);
    expect(usage.contextObservation).toBeDefined();
  });

  it('MiniMax: mtime fallback includes the WAL sidecar when the main DB mtime is stale', () => {
    // Real WAL scenario: a fresh context row with NULL created_at_ms is still in
    // the -wal file while the main database file keeps an old checkpoint mtime.
    // The mtime upper bound must not report the stale main-file time.
    const walRoot = join(root, 'minimax-wal');
    process.env.MINIMAX_DATA_DIR = walRoot;
    const nativeSid = 'mvs_observe_wal_1';
    const dbPath = join(walRoot, 'v2', 'sqlite', 'runtime-state.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    const oldMs = Date.parse('2026-01-01T00:00:00.000Z');
    const writer = openDatabaseSyncNow(dbPath)!;
    try {
      writer.exec('PRAGMA journal_mode=WAL');
      writer.exec(`
        CREATE TABLE local_runtime_sessions (session_id TEXT PRIMARY KEY, history_relative_dir TEXT);
        CREATE TABLE local_runtime_token_usage (
          id INTEGER PRIMARY KEY, session_id TEXT, turn_id TEXT, model TEXT, ts INTEGER,
          input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER
        );
        CREATE TABLE local_runtime_message_rows (
          id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, created_at_ms INTEGER, data_json TEXT
        );
      `);
      writer.prepare('INSERT INTO local_runtime_sessions VALUES (?, ?)').run(nativeSid, '2026/10/21/wal');
      writer.prepare(
        'INSERT INTO local_runtime_message_rows (session_id, role, created_at_ms, data_json) VALUES (?, ?, ?, ?)',
      ).run(
        nativeSid,
        'assistant',
        null,
        JSON.stringify({ context_usage: { usedTokens: 42_500, contextWindowTokens: 512_000 } }),
      );
      // Pin only the main file to an old time; the committed row lives in -wal.
      utimesSync(dbPath, new Date(oldMs), new Date(oldMs));
      const walMtime = statSync(`${dbPath}-wal`).mtimeMs;
      expect(walMtime).toBeGreaterThan(oldMs + 86_400_000);

      resetMinimaxUsageCacheForTest();
      const usage = getSessionUsageWithContext({
        cliId: 'minimax',
        sessionId: 'botmux-minimax-wal',
        cliSessionId: nativeSid,
        fresh: true,
      });
      expect(usage.snapshot.context).toMatchObject({ usedTokens: 42_500, windowTokens: 512_000 });
      const measuredAtMs = usage.contextObservation?.measuredAtMs;
      expect(typeof measuredAtMs).toBe('number');
      expect(measuredAtMs).not.toBe(oldMs);
      expect(measuredAtMs!).toBeGreaterThan(oldMs + 86_400_000);
      // The reported upper bound must cover the WAL file that holds the row.
      expect(measuredAtMs!).toBeGreaterThanOrEqual(Math.round(walMtime) - 2);
    } finally {
      writer.close();
    }
  });

  it('Kimi: reads real config.toml max_context_size and wire.jsonl context end-to-end, and handles missing window gracefully', () => {
    const kimiHome = join(root, 'kimi-home');
    mkdirSync(kimiHome, { recursive: true });
    process.env.KIMI_CODE_HOME = kimiHome;
    writeFileSync(
      join(kimiHome, 'config.toml'),
      '[models."kimi-code/k3.1-pro-highspeed"]\nmax_context_size = 1048576\n',
    );

    const sessionId = randomUUID();
    const prompt = `<session_id>${sessionId}</session_id>\ncheck context`;
    const measuredAt = T0 + 40_000;
    makeKimiSession(kimiHome, {
      id: 'session_kimi_observe',
      workDir: root,
      lastPrompt: prompt,
      records: [
        wire.metadata(),
        wire.turnStarted(0),
        wire.prompt(0, prompt),
        wire.llmRequest('kimi-code/k3.1-pro-highspeed', 'high'),
        wire.usage(1_500, 200, 120_000, 0),
        // 123_456 / 1_048_576 = 11.77368% -> rounds to 12
        { type: 'token_counting.measured', agentId: 'main', length: 6, tokens: 123_456, time: measuredAt },
        wire.agentTurnEnded(0, 'done'),
      ],
    });

    const usage = getSessionUsageWithContext({
      cliId: 'kimi',
      sessionId,
      cwd: root,
      fresh: true,
    });
    expect(usage.snapshot.context).toEqual({
      usedTokens: 123_456,
      windowTokens: 1_048_576,
      percentUsed: 12,
    });
    expect(usage.contextObservation).toEqual({
      measuredAtMs: measuredAt,
      compactions: null,
      source: 'kimi-wire',
    });

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'kimi',
      sessionId,
      workingDir: root,
    }), { fresh: true });
    const observed = normalizeSessionRow(
      row as unknown as Parameters<typeof normalizeSessionRow>[0],
      { observedAt: T0 + 60_000 },
    );
    expect(observed.context).toEqual({
      usedTokens: 123_456,
      windowTokens: 1_048_576,
      compactions: null,
      measuredAt,
      source: 'kimi-wire',
    });

    // Missing model window in config.toml: windowTokens degrades to null cleanly.
    const noWindowSid = randomUUID();
    const noWindowPrompt = `<session_id>${noWindowSid}</session_id>\nunknown model`;
    const noWindowAt = T0 + 45_000;
    makeKimiSession(kimiHome, {
      id: 'session_kimi_no_window',
      workDir: root,
      lastPrompt: noWindowPrompt,
      records: [
        wire.prompt(0, noWindowPrompt),
        wire.llmRequest('kimi-code/unconfigured-model'),
        wire.usage(500, 40, 2_000, 0),
        { type: 'token_counting.measured', agentId: 'main', length: 2, tokens: 2_540, time: noWindowAt },
      ],
    });
    __resetSessionUsageCachesForTest();
    const noWindowUsage = getSessionUsageWithContext({
      cliId: 'kimi',
      sessionId: noWindowSid,
      cwd: root,
      fresh: true,
    });
    expect(noWindowUsage.snapshot.context).toEqual({ usedTokens: 2_540 });
    expect(buildContextUsage(noWindowUsage)).toEqual({
      usedTokens: 2_540,
      windowTokens: null,
      compactions: null,
      measuredAt: noWindowAt,
      source: 'kimi-wire',
    });
  });

  it('Kimi: keeps the model identity captured with each measurement across a later model switch', () => {
    const kimiHome = join(root, 'kimi-model-home');
    mkdirSync(kimiHome, { recursive: true });
    process.env.KIMI_CODE_HOME = kimiHome;
    writeFileSync(join(kimiHome, 'config.toml'), [
      '[models."model-a"]', 'max_context_size = 1000', '',
      '[models."model-b"]', 'max_context_size = 2000', '',
    ].join('\n'));
    const sessionId = randomUUID();
    const prompt = `<session_id>${sessionId}</session_id>\nmodel switch`;
    const measuredAt = T0 + 46_000;
    makeKimiSession(kimiHome, {
      id: 'session_model_switch',
      workDir: root,
      lastPrompt: prompt,
      records: [
        wire.prompt(0, prompt),
        wire.llmRequest('model-a'),
        { type: 'token_counting.measured', agentId: 'main', tokens: 100, time: measuredAt },
        // The new request has no measurement yet. It must not lend its window
        // to the preceding model-a measurement.
        wire.llmRequest('model-b'),
      ],
    });

    const usage = getSessionUsageWithContext({ cliId: 'kimi', sessionId, cwd: root, fresh: true });
    expect(usage.snapshot.context).toEqual({ usedTokens: 100, windowTokens: 1_000, percentUsed: 10 });
    expect(usage.contextObservation).toEqual({ measuredAtMs: measuredAt, compactions: null, source: 'kimi-wire' });
  });

  it('Kimi: resolves a per-bot relative KIMI_CODE_HOME from the session cwd through Dashboard rows', () => {
    const workDir = join(root, 'kimi-relative-work');
    const kimiHome = join(workDir, 'kimi-home');
    mkdirSync(kimiHome, { recursive: true });
    delete process.env.KIMI_CODE_HOME;
    writeFileSync(join(kimiHome, 'config.toml'), '[models."model-a"]\nmax_context_size = 1000\n');
    const sessionId = 'kimi-relative-home';
    const prompt = `<session_id>${sessionId}</session_id>\nrelative home`;
    const measuredAt = T0 + 47_000;
    makeKimiSession(kimiHome, {
      id: 'session_relative',
      workDir,
      lastPrompt: prompt,
      records: [
        wire.prompt(0, prompt),
        wire.llmRequest('model-a'),
        { type: 'token_counting.measured', agentId: 'main', tokens: 100, time: measuredAt },
      ],
    });
    const larkAppId = 'cli_kimi_relative_home';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'kimi', allowedUsers: [],
      env: { KIMI_CODE_HOME: 'kimi-home' },
    });
    const query = { cliId: 'kimi' as const, sessionId, cwd: workDir, larkAppId, fresh: true };
    const usage = getSessionUsageWithContext(query);
    expect(usage.snapshot.context).toEqual({ usedTokens: 100, windowTokens: 1_000, percentUsed: 10 });
    expect(usage.contextObservation).toEqual({ measuredAtMs: measuredAt, compactions: null, source: 'kimi-wire' });

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'kimi', sessionId, workingDir: workDir, larkAppId,
    }), { fresh: true });
    expect(row.contextUsage).toEqual({
      usedTokens: 100,
      windowTokens: 1_000,
      compactions: null,
      measuredAt,
      source: 'kimi-wire',
    });
  });

  it('Pi: reads real Pi session JSONL timestamps (top-level ISO & nested message epoch) and models.json window end-to-end', async () => {
    const workDir = join(root, 'pi-repo');
    const piSessionDir = join(root, 'pi-sessions');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(piSessionDir, { recursive: true });

    const sessionId = randomUUID();
    const cliSessionId = randomUUID();
    piPersistentTranscriptDir(config.session.dataDir, sessionId, piSessionDir, false);
    const transcriptPath = join(piSessionDir, `2026-10-21T08-00-00_${cliSessionId}.jsonl`);
    writeFileSync(transcriptPath, [
      JSON.stringify({ type: 'session', id: cliSessionId, cwd: workDir, timestamp: iso(0) }),
      JSON.stringify({
        type: 'message',
        timestamp: iso(55),
        message: {
          id: 'pi-msg-1',
          role: 'assistant',
          provider: 'test-gateway',
          model: 'unlisted-pi-model',
          usage: { input: 12_000, output: 420, cacheRead: 6_000, cacheWrite: 0, totalTokens: 18_420 },
        },
      }),
      '',
    ].join('\n'));

    const usage = getSessionUsageWithContext({
      cliId: 'pi',
      sessionId,
      cliSessionId,
      cwd: workDir,
      fresh: true,
    });
    expect(usage.snapshot.context).toEqual({ usedTokens: 18_420 });
    expect(usage.contextObservation).toEqual({
      measuredAtMs: T0 + 55_000,
      compactions: null,
      source: 'pi-jsonl',
    });

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'pi',
      sessionId,
      cliSessionId,
      workingDir: workDir,
    }), { fresh: true });
    const observed = normalizeSessionRow(
      row as unknown as Parameters<typeof normalizeSessionRow>[0],
      { observedAt: T0 + 60_000 },
    );
    expect(observed.context).toEqual({
      usedTokens: 18_420,
      windowTokens: null,
      compactions: null,
      measuredAt: T0 + 55_000,
      source: 'pi-jsonl',
    });

    // Nested message.timestamp (epoch ms) when entry.timestamp is absent, plus real ~/.pi/agent/models.json window!
    const fakeHome = join(root, 'pi-home');
    const piAgentDir = join(fakeHome, '.pi', 'agent');
    const nativeDir = join(piAgentDir, 'sessions', piSessionDirName(workDir));
    mkdirSync(nativeDir, { recursive: true });
    writeFileSync(join(piAgentDir, 'models.json'), JSON.stringify({
      providers: {
        'team-gateway': {
          models: [{ id: 'pi-window-model', contextWindow: 200_000 }],
        },
      },
    }));
    const nestedSid = randomUUID();
    const nestedCliSid = randomUUID();
    const nestedTs = T0 + 58_000;
    writeFileSync(join(nativeDir, `2026-10-21T08-00-58_${nestedCliSid}.jsonl`), [
      JSON.stringify({ type: 'session', id: nestedCliSid, cwd: workDir, timestamp: iso(0) }),
      JSON.stringify({
        type: 'message',
        message: {
          id: 'pi-msg-window',
          role: 'assistant',
          provider: 'team-gateway',
          model: 'pi-window-model',
          timestamp: nestedTs,
          // 51_000 / 200_000 = 25.5% -> rounds to 26
          usage: { input: 50_000, output: 1_000, cacheRead: 0, cacheWrite: 0, totalTokens: 51_000 },
        },
      }),
      '',
    ].join('\n'));

    const piSubprocess = await runCliSnippet(
      `import { getSessionUsageWithContext } from './src/core/cost-calculator.js';
       import { buildContextUsage } from './src/core/session-context-usage.js';
       const res = getSessionUsageWithContext({
         cliId: 'pi',
         sessionId: ${JSON.stringify(nestedSid)},
         cliSessionId: ${JSON.stringify(nestedCliSid)},
         cwd: ${JSON.stringify(workDir)},
         fresh: true,
       });
       process.stdout.write(JSON.stringify({ res, ctx: buildContextUsage(res) }));`,
      { ...process.env, HOME: fakeHome, SESSION_DATA_DIR: config.session.dataDir },
    );
    expect(piSubprocess.status, piSubprocess.stderr).toBe(0);
    const parsed = JSON.parse(piSubprocess.stdout);
    expect(parsed.res.snapshot.context).toEqual({
      usedTokens: 51_000,
      windowTokens: 200_000,
      percentUsed: 26,
    });
    expect(parsed.res.contextObservation).toEqual({
      measuredAtMs: nestedTs,
      compactions: null,
      source: 'pi-jsonl',
    });
    expect(parsed.ctx).toEqual({
      usedTokens: 51_000,
      windowTokens: 200_000,
      compactions: null,
      measuredAt: nestedTs,
      source: 'pi-jsonl',
    });
  });

  it('Pi: reads the session profile models.json instead of a conflicting daemon-global catalog', async () => {
    const workDir = join(root, 'pi-profile-work');
    const nativeDir = join(root, 'pi-profile-native');
    const globalHome = join(root, 'pi-profile-global-home');
    const globalProfile = join(globalHome, '.pi', 'agent');
    const sessionProfile = join(root, 'pi-session-profile');
    mkdirSync(workDir, { recursive: true });
    writePiModelsCatalog(globalProfile, { team: { models: [{ id: 'shared', contextWindow: 999_999 }] } });
    writePiModelsCatalog(sessionProfile, { team: { models: [{ id: 'shared', contextWindow: 200_000 }] } });
    const sessionId = randomUUID();
    const cliSessionId = randomUUID();
    const measuredAtMs = T0 + 56_000;
    createPiUsageFixture(nativeDir, cliSessionId, workDir, {
      provider: 'team', model: 'shared', usedTokens: 51_000, measuredAtMs,
    });
    piPersistentTranscriptDir(config.session.dataDir, sessionId, nativeDir, false);

    const child = await runCliSnippet(
      `import { getSessionUsageWithContext } from './src/core/cost-calculator.js';
       const res = getSessionUsageWithContext({
         cliId: 'pi', sessionId: ${JSON.stringify(sessionId)}, cliSessionId: ${JSON.stringify(cliSessionId)},
         cwd: ${JSON.stringify(workDir)}, fresh: true,
       });
       process.stdout.write(JSON.stringify(res));`,
      {
        ...process.env,
        HOME: globalHome,
        PI_CODING_AGENT_DIR: sessionProfile,
        SESSION_DATA_DIR: config.session.dataDir,
      },
    );
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result.snapshot.context).toEqual({ usedTokens: 51_000, windowTokens: 200_000, percentUsed: 26 });
    expect(result.contextObservation).toEqual({ measuredAtMs, compactions: null, source: 'pi-jsonl' });
  });

  it('Pi: withholds the window when only another provider declares the same bare model id', async () => {
    const workDir = join(root, 'pi-provider-work');
    const nativeDir = join(root, 'pi-provider-native');
    const globalHome = join(root, 'pi-provider-global-home');
    const globalProfile = join(globalHome, '.pi', 'agent');
    const sessionProfile = join(root, 'pi-provider-session-profile');
    mkdirSync(workDir, { recursive: true });
    const catalog = { other: { models: [{ id: 'shared', contextWindow: 1_000 }] } };
    writePiModelsCatalog(globalProfile, catalog);
    writePiModelsCatalog(sessionProfile, catalog);
    const sessionId = randomUUID();
    const cliSessionId = randomUUID();
    const measuredAtMs = T0 + 57_000;
    createPiUsageFixture(nativeDir, cliSessionId, workDir, {
      provider: 'team', model: 'shared', usedTokens: 100, measuredAtMs,
    });
    piPersistentTranscriptDir(config.session.dataDir, sessionId, nativeDir, false);

    const child = await runCliSnippet(
      `import { getSessionUsageWithContext } from './src/core/cost-calculator.js';
       const res = getSessionUsageWithContext({
         cliId: 'pi', sessionId: ${JSON.stringify(sessionId)}, cliSessionId: ${JSON.stringify(cliSessionId)},
         cwd: ${JSON.stringify(workDir)}, fresh: true,
       });
       process.stdout.write(JSON.stringify(res));`,
      {
        ...process.env,
        HOME: globalHome,
        PI_CODING_AGENT_DIR: sessionProfile,
        SESSION_DATA_DIR: config.session.dataDir,
      },
    );
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result.snapshot.context).toEqual({ usedTokens: 100 });
    expect(result.contextObservation).toEqual({ measuredAtMs, compactions: null, source: 'pi-jsonl' });
  });

  it('TraeX: reads real rollout JSONL with model_context_window and handles missing window gracefully', () => {
    const traeHome = join(root, 'trae-home');
    const dateDir = join(traeHome, 'cli', 'sessions', '2026', '10', '21');
    mkdirSync(dateDir, { recursive: true });
    process.env.TRAE_HOME = traeHome;

    const cliSessionId = randomUUID();
    const rolloutPath = join(dateDir, `rollout-2026-10-21T08-00-00-${cliSessionId}.jsonl`);
    writeFileSync(rolloutPath, [
      JSON.stringify({
        timestamp: iso(10),
        type: 'turn_context',
        payload: { turn_id: 'turn-1', model: 'trae-pro-1', model_provider: 'trae' },
      }),
      JSON.stringify({
        timestamp: iso(70),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 180_000, cached_input_tokens: 90_000, output_tokens: 2_400 },
            // 77_700 / 256_000 = 30.35156% -> rounds to 30
            last_token_usage: { total_tokens: 77_700, input_tokens: 77_100, output_tokens: 600 },
            model_context_window: 256_000,
          },
        },
      }),
      '',
    ].join('\n'));

    const usage = getSessionUsageWithContext({
      cliId: 'traex',
      sessionId: 'botmux-traex-1',
      cliSessionId,
      cwd: root,
      fresh: true,
    });
    expect(usage.snapshot.context).toEqual({
      usedTokens: 77_700,
      windowTokens: 256_000,
      percentUsed: 30,
    });
    expect(usage.contextObservation).toEqual({
      measuredAtMs: T0 + 70_000,
      compactions: null,
      source: 'traex-jsonl',
    });

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'traex',
      sessionId: 'botmux-traex-1',
      cliSessionId,
      workingDir: root,
    }), { fresh: true });
    const observed = normalizeSessionRow(
      row as unknown as Parameters<typeof normalizeSessionRow>[0],
      { observedAt: T0 + 90_000 },
    );
    expect(observed.context).toEqual({
      usedTokens: 77_700,
      windowTokens: 256_000,
      compactions: null,
      measuredAt: T0 + 70_000,
      source: 'traex-jsonl',
    });

    // Missing model_context_window: windowTokens degrades to null cleanly.
    const noWindowSid = randomUUID();
    const noWindowPath = join(dateDir, `rollout-2026-10-21T08-01-00-${noWindowSid}.jsonl`);
    writeFileSync(noWindowPath, [
      JSON.stringify({
        timestamp: iso(75),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 20_000, output_tokens: 500 },
            last_token_usage: { total_tokens: 12_345, input_tokens: 12_000, output_tokens: 345 },
          },
        },
      }),
      '',
    ].join('\n'));
    const noWindowUsage = getSessionUsageWithContext({
      cliId: 'traex',
      sessionId: 'botmux-traex-no-window',
      cliSessionId: noWindowSid,
      cwd: root,
      fresh: true,
    });
    expect(noWindowUsage.snapshot.context).toEqual({ usedTokens: 12_345 });
    expect(buildContextUsage(noWindowUsage)).toEqual({
      usedTokens: 12_345,
      windowTokens: null,
      compactions: null,
      measuredAt: T0 + 75_000,
      source: 'traex-jsonl',
    });
  });

  it('TraeX: resolves a per-bot child TRAE_HOME through Dashboard row usage queries', () => {
    const daemonHome = join(root, 'trae-daemon-home');
    const childHome = join(root, 'trae-child-home');
    const dateDir = join(childHome, 'cli', 'sessions', '2026', '10', '21');
    mkdirSync(dateDir, { recursive: true });
    process.env.TRAE_HOME = daemonHome;
    const cliSessionId = randomUUID();
    writeFileSync(join(dateDir, `rollout-2026-10-21T08-00-00-${cliSessionId}.jsonl`), [
      JSON.stringify({
        timestamp: iso(76),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 1_000, output_tokens: 100 },
            last_token_usage: { total_tokens: 500, input_tokens: 400, output_tokens: 100 },
            model_context_window: 5_000,
          },
        },
      }),
      '',
    ].join('\n'));
    const larkAppId = 'cli_traex_child_home';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: childHome },
    });

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'traex', sessionId: 'traex-child-home', cliSessionId, workingDir: root, larkAppId,
    }), { fresh: true });
    expect(row.tokenUsage).toMatchObject({ in: 1_000, out: 100 });
    expect(row.contextUsage).toEqual({
      usedTokens: 500,
      windowTokens: 5_000,
      compactions: null,
      measuredAt: T0 + 76_000,
      source: 'traex-jsonl',
    });
  });

  it('Pi: adopted sessions do not inherit the bot profile of an unrelated process', () => {
    const workDir = join(root, 'pi-adopted-work');
    const defaultProfile = join(root, 'pi-adopted-default-profile');
    const botProfile = join(root, 'pi-adopted-bot-profile');
    mkdirSync(workDir, { recursive: true });
    writePiModelsCatalog(defaultProfile, { team: { models: [{ id: 'shared', contextWindow: 200_000 }] } });
    writePiModelsCatalog(botProfile, { team: { models: [{ id: 'shared', contextWindow: 999_999 }] } });
    process.env.PI_CODING_AGENT_DIR = defaultProfile;
    const larkAppId = 'cli_pi_adopted_profile';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'pi', allowedUsers: [],
      env: { PI_CODING_AGENT_DIR: botProfile },
    });
    const cliSessionId = randomUUID();
    const stored = persistUsageSession({ cliId: 'pi', cliSessionId, workingDir: workDir, larkAppId, adopted: true });
    const nativeDir = join(root, 'pi-adopted-native');
    const measuredAtMs = T0 + 73_000;
    createPiUsageFixture(nativeDir, cliSessionId, workDir, {
      provider: 'team', model: 'shared', usedTokens: 51_000, measuredAtMs,
    });
    piPersistentTranscriptDir(config.session.dataDir, stored.sessionId, nativeDir, false);

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'pi', sessionId: stored.sessionId, cliSessionId, workingDir: workDir, larkAppId,
    }), { fresh: true });
    expect(row.contextUsage).toEqual({
      usedTokens: 51_000, windowTokens: 200_000, compactions: null, measuredAt: measuredAtMs, source: 'pi-jsonl',
    });
  });

  it('TraeX: adopted sessions do not inherit the bot TRAE_HOME of an unrelated process', () => {
    const defaultHome = join(root, 'trae-adopted-default-home');
    const botHome = join(root, 'trae-adopted-bot-home');
    const dateDir = join(defaultHome, 'cli', 'sessions', '2026', '10', '21');
    mkdirSync(dateDir, { recursive: true });
    process.env.TRAE_HOME = defaultHome;
    const cliSessionId = randomUUID();
    writeFileSync(join(dateDir, `rollout-2026-10-21T08-00-00-${cliSessionId}.jsonl`), `${JSON.stringify({
      timestamp: iso(74), type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: 1_000, output_tokens: 100 },
        last_token_usage: { total_tokens: 500, input_tokens: 400, output_tokens: 100 },
        model_context_window: 5_000,
      } },
    })}\n`);
    const larkAppId = 'cli_traex_adopted_home';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: botHome },
    });
    const stored = persistUsageSession({
      cliId: 'traex', cliSessionId, workingDir: root, larkAppId, adopted: true,
    });

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'traex', sessionId: stored.sessionId, cliSessionId, workingDir: root, larkAppId,
    }), { fresh: true });
    expect(row.contextUsage).toEqual({
      usedTokens: 500, windowTokens: 5_000, compactions: null, measuredAt: T0 + 74_000, source: 'traex-jsonl',
    });
  });

  it('Pi: scratch sessions read models.json from the same clone as the transcript', () => {
    const hostHome = join(realpathSync(root), 'pi-scratch-host-home');
    const cloneHome = join(realpathSync(root), 'pi-scratch-clone-home');
    const hostProfile = join(hostHome, 'pi-profile');
    const cloneProfile = join(cloneHome, 'pi-profile');
    writePiModelsCatalog(hostProfile, { team: { models: [{ id: 'shared', contextWindow: 999_999 }] } });
    writePiModelsCatalog(cloneProfile, { team: { models: [{ id: 'shared', contextWindow: 200_000 }] } });
    process.env.PI_CODING_AGENT_DIR = hostProfile;
    const workDir = join(root, 'pi-scratch-work');
    mkdirSync(workDir, { recursive: true });
    const larkAppId = 'cli_pi_scratch_profile';
    const cliSessionId = randomUUID();
    const stored = persistUsageSession({
      cliId: 'pi', cliSessionId, workingDir: workDir, larkAppId, scratch: true,
    });
    const measuredAtMs = T0 + 75_000;
    createPiUsageFixture(join(hostHome, 'pi-native'), cliSessionId, workDir, {
      provider: 'team', model: 'shared', usedTokens: 51_000, measuredAtMs,
    });
    createPiUsageFixture(join(cloneHome, 'pi-native'), cliSessionId, workDir, {
      provider: 'team', model: 'shared', usedTokens: 51_000, measuredAtMs,
    });
    piPersistentTranscriptDir(config.session.dataDir, stored.sessionId, join(hostHome, 'pi-native'), false);
    const sandboxDir = join(config.session.dataDir, 'sandboxes', stored.sessionId);
    mkdirSync(sandboxDir, { recursive: true });
    writeFileSync(join(sandboxDir, 'scratch.json'), JSON.stringify({ mappings: [{ from: hostHome, to: cloneHome }] }));

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'pi', sessionId: stored.sessionId, cliSessionId, workingDir: workDir, larkAppId,
    }), { fresh: true });
    expect(row.contextUsage).toEqual({
      usedTokens: 51_000, windowTokens: 200_000, compactions: null, measuredAt: measuredAtMs, source: 'pi-jsonl',
    });
  });

  it('Kimi: scratch sessions read config.toml from the same clone as the wire log', () => {
    const hostHome = join(realpathSync(root), 'kimi-scratch-host-home');
    const cloneHome = join(realpathSync(root), 'kimi-scratch-clone-home');
    const hostKimiHome = join(hostHome, 'kimi-home');
    const cloneKimiHome = join(cloneHome, 'kimi-home');
    mkdirSync(hostKimiHome, { recursive: true });
    mkdirSync(cloneKimiHome, { recursive: true });
    writeFileSync(join(hostKimiHome, 'config.toml'), '[models."model-a"]\nmax_context_size = 999999\n');
    writeFileSync(join(cloneKimiHome, 'config.toml'), '[models."model-a"]\nmax_context_size = 1000\n');
    process.env.KIMI_CODE_HOME = hostKimiHome;
    const workDir = join(root, 'kimi-scratch-work');
    mkdirSync(workDir, { recursive: true });
    const larkAppId = 'cli_kimi_scratch_home';
    const stored = persistUsageSession({ cliId: 'kimi', workingDir: workDir, larkAppId, scratch: true });
    const prompt = `<session_id>${stored.sessionId}</session_id>\nscratch home`;
    const measuredAt = T0 + 76_000;
    for (const home of [hostKimiHome, cloneKimiHome]) {
      makeKimiSession(home, {
        id: 'session_scratch_kimi', workDir, lastPrompt: prompt,
        records: [
          wire.prompt(0, prompt),
          wire.llmRequest('model-a'),
          { type: 'token_counting.measured', agentId: 'main', tokens: 100, time: measuredAt },
        ],
      });
    }
    const sandboxDir = join(config.session.dataDir, 'sandboxes', stored.sessionId);
    mkdirSync(sandboxDir, { recursive: true });
    writeFileSync(join(sandboxDir, 'scratch.json'), JSON.stringify({ mappings: [{ from: hostHome, to: cloneHome }] }));

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'kimi', sessionId: stored.sessionId, workingDir: workDir, larkAppId,
    }), { fresh: true });
    expect(row.contextUsage).toEqual({
      usedTokens: 100, windowTokens: 1_000, compactions: null, measuredAt, source: 'kimi-wire',
    });
  });

  it('TraeX: resolves a relative per-bot TRAE_HOME against the session cwd', () => {
    const workDir = join(root, 'trae-relative-work');
    const childHome = join(workDir, '.trae');
    const dateDir = join(childHome, 'cli', 'sessions', '2026', '10', '21');
    mkdirSync(dateDir, { recursive: true });
    process.env.TRAE_HOME = join(root, 'trae-relative-daemon-home');
    const cliSessionId = randomUUID();
    writeFileSync(join(dateDir, `rollout-2026-10-21T08-00-00-${cliSessionId}.jsonl`), `${JSON.stringify({
      timestamp: iso(77), type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: 1_000, output_tokens: 100 },
        last_token_usage: { total_tokens: 500, input_tokens: 400, output_tokens: 100 },
        model_context_window: 5_000,
      } },
    })}\n`);
    const larkAppId = 'cli_traex_relative_home';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: '.trae' },
    });

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'traex', sessionId: 'traex-relative-home', cliSessionId, workingDir: workDir, larkAppId,
    }), { fresh: true });
    expect(row.contextUsage).toEqual({
      usedTokens: 500, windowTokens: 5_000, compactions: null, measuredAt: T0 + 77_000, source: 'traex-jsonl',
    });
  });

  it('TraeX: resolves a missing native id from the child home state database', () => {
    const childHome = join(root, 'trae-no-id-child-home');
    const cliDir = join(childHome, 'cli');
    const dateDir = join(cliDir, 'sessions', '2026', '10', '21');
    mkdirSync(dateDir, { recursive: true });
    process.env.TRAE_HOME = join(root, 'trae-no-id-daemon-home');
    const sessionId = 'traex-no-native-id';
    const nativeSid = randomUUID();
    const db = openDatabaseSyncNow(join(cliDir, 'state_5.sqlite'))!;
    try {
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, first_user_message TEXT, preview TEXT, created_at INTEGER)');
      db.prepare('INSERT INTO threads (id, first_user_message, preview, created_at) VALUES (?, ?, ?, ?)')
        .run(nativeSid, '', `<session_id>${sessionId}</session_id>\nopening prompt`, 1);
    } finally {
      db.close();
    }
    writeFileSync(join(dateDir, `rollout-2026-10-21T08-00-00-${nativeSid}.jsonl`), `${JSON.stringify({
      timestamp: iso(78), type: 'event_msg', payload: { type: 'token_count', info: {
        total_token_usage: { input_tokens: 1_000, output_tokens: 100 },
        last_token_usage: { total_tokens: 500, input_tokens: 400, output_tokens: 100 },
        model_context_window: 5_000,
      } },
    })}\n`);
    const larkAppId = 'cli_traex_no_native_id';
    registerBot({
      larkAppId, larkAppSecret: '', apiOnly: true, cliId: 'traex', allowedUsers: [],
      env: { TRAE_HOME: childHome },
    });

    const row = composeRowFromActive(makeDaemonSession({
      cliId: 'traex', sessionId, workingDir: root, larkAppId,
    }), { fresh: true });
    expect(row.contextUsage).toEqual({
      usedTokens: 500, windowTokens: 5_000, compactions: null, measuredAt: T0 + 78_000, source: 'traex-jsonl',
    });
  });

  it('botmux observe --session <id> CLI emits native context for all 4 CLIs over real loopback IPC, and --help lists all 8 CLIs', async () => {
    const home = join(root, 'cli-home');
    const dataDir = config.session.dataDir;
    const configDir = join(home, '.botmux');
    const registryDir = join(dataDir, 'dashboard-daemons');
    mkdirSync(configDir, { recursive: true, mode: 0o700 });
    mkdirSync(registryDir, { recursive: true });
    const secretPath = join(configDir, '.dashboard-secret');
    writeFileSync(secretPath, SECRET, { mode: 0o600 });
    chmodSync(secretPath, 0o600);

    // 1. MiniMax real SQLite
    const minimaxRoot = join(root, 'ipc-minimax');
    process.env.MINIMAX_DATA_DIR = minimaxRoot;
    const minimaxNativeSid = 'mvs_ipc_e2e';
    createMinimaxFixture(minimaxRoot, minimaxNativeSid, [
      { usedTokens: 64_000, windowTokens: 512_000, createdAtMs: T0 + 11_000 },
    ]);

    // 2. Kimi real config.toml + wire.jsonl
    const kimiHome = join(root, 'ipc-kimi');
    mkdirSync(kimiHome, { recursive: true });
    process.env.KIMI_CODE_HOME = kimiHome;
    writeFileSync(
      join(kimiHome, 'config.toml'),
      '[models."kimi-code/k3.1-pro-highspeed"]\nmax_context_size = 524288\n',
    );
    const kimiSid = randomUUID();
    const kimiPrompt = `<session_id>${kimiSid}</session_id>\nipc observe`;
    makeKimiSession(kimiHome, {
      id: 'session_kimi_ipc',
      workDir: root,
      lastPrompt: kimiPrompt,
      records: [
        wire.prompt(0, kimiPrompt),
        wire.llmRequest('kimi-code/k3.1-pro-highspeed', 'high'),
        wire.usage(2_000, 100, 10_000, 0),
        { type: 'token_counting.measured', agentId: 'main', length: 3, tokens: 12_100, time: T0 + 22_000 },
      ],
    });

    // 3. Pi real .jsonl via piPersistentTranscriptDir
    const piDir = join(root, 'ipc-pi-sessions');
    mkdirSync(piDir, { recursive: true });
    const piSid = randomUUID();
    const piCliSid = randomUUID();
    piPersistentTranscriptDir(dataDir, piSid, piDir, false);
    writeFileSync(join(piDir, `2026-10-21T08-00-33_${piCliSid}.jsonl`), [
      JSON.stringify({ type: 'session', id: piCliSid, cwd: root, timestamp: iso(0) }),
      JSON.stringify({
        type: 'message',
        timestamp: iso(33),
        message: {
          id: 'pi-ipc-1',
          role: 'assistant',
          model: 'pi-ipc-model',
          usage: { input: 9_000, output: 500, cacheRead: 1_500, cacheWrite: 0, totalTokens: 11_000 },
        },
      }),
      '',
    ].join('\n'));

    // 4. TraeX real rollout .jsonl
    const traeHome = join(root, 'ipc-trae');
    const traeDateDir = join(traeHome, 'cli', 'sessions', '2026', '10', '21');
    mkdirSync(traeDateDir, { recursive: true });
    process.env.TRAE_HOME = traeHome;
    const traexCliSid = randomUUID();
    writeFileSync(join(traeDateDir, `rollout-2026-10-21T08-00-44-${traexCliSid}.jsonl`), [
      JSON.stringify({
        timestamp: iso(44),
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 30_000, output_tokens: 900 },
            last_token_usage: { total_tokens: 24_000, input_tokens: 23_100, output_tokens: 900 },
            model_context_window: 128_000,
          },
        },
      }),
      '',
    ].join('\n'));

    const sessionsById = new Map<string, DaemonSession>([
      ['sess-minimax', makeDaemonSession({ cliId: 'minimax', sessionId: 'sess-minimax', cliSessionId: minimaxNativeSid, workingDir: root })],
      [kimiSid, makeDaemonSession({ cliId: 'kimi', sessionId: kimiSid, workingDir: root })],
      [piSid, makeDaemonSession({ cliId: 'pi', sessionId: piSid, cliSessionId: piCliSid, workingDir: root })],
      ['sess-traex', makeDaemonSession({ cliId: 'traex', sessionId: 'sess-traex', cliSessionId: traexCliSid, workingDir: root })],
    ]);

    server = createServer((req, res) => {
      const port = (server!.address() as { port: number }).port;
      const pathname = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).pathname;
      const ok = verifyHmac(
        SECRET,
        {
          ts: String(req.headers['x-botmux-cli-ts'] ?? ''),
          nonce: String(req.headers['x-botmux-cli-nonce'] ?? ''),
          sig: String(req.headers['x-botmux-cli-auth'] ?? ''),
        },
        req.socket.remoteAddress ?? '',
        cliAuthBind(req.method ?? 'GET', pathname, port),
      ).ok;
      if (!ok) { res.writeHead(401).end('unauthorized'); return; }
      const match = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      const ds = match ? sessionsById.get(decodeURIComponent(match[1])) : undefined;
      if (!ds) { res.writeHead(404).end('not found'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ session: composeRowFromActive(ds, { fresh: true }) }));
    });
    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject);
      server!.listen(0, '127.0.0.1', resolve);
    });
    const port = (server.address() as { port: number }).port;
    writeFileSync(join(registryDir, 'cli_observe_four.json'), JSON.stringify({
      larkAppId: 'cli_observe_four',
      ipcPort: port,
      pid: process.pid,
      lastHeartbeat: Date.now(),
    }));

    const cliEnv = { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir };
    const runObserve = async (args: string[]) => {
      const out = await runCliSnippet(
        `import { runObserveCommand } from './src/cli/observe-command.js';
         process.exitCode = await runObserveCommand(${JSON.stringify(args)});`,
        cliEnv,
      );
      expect(out.status, out.stderr).toBe(0);
      return out.stdout;
    };

    const mmOut = JSON.parse(await runObserve(['--session', 'sess-minimax', '--lark-app', 'cli_observe_four']));
    expect(mmOut.context).toEqual({
      usedTokens: 64_000,
      windowTokens: 512_000,
      compactions: null,
      measuredAt: T0 + 11_000,
      source: 'minimax-sqlite',
    });

    const kimiOut = JSON.parse(await runObserve(['--session', kimiSid, '--lark-app', 'cli_observe_four']));
    expect(kimiOut.context).toEqual({
      usedTokens: 12_100,
      windowTokens: 524_288,
      compactions: null,
      measuredAt: T0 + 22_000,
      source: 'kimi-wire',
    });

    const piOut = JSON.parse(await runObserve(['--session', piSid, '--lark-app', 'cli_observe_four']));
    expect(piOut.context).toEqual({
      usedTokens: 11_000,
      windowTokens: null,
      compactions: null,
      measuredAt: T0 + 33_000,
      source: 'pi-jsonl',
    });

    const traexOut = JSON.parse(await runObserve(['--session', 'sess-traex', '--lark-app', 'cli_observe_four']));
    expect(traexOut.context).toEqual({
      usedTokens: 24_000,
      windowTokens: 128_000,
      compactions: null,
      measuredAt: T0 + 44_000,
      source: 'traex-jsonl',
    });

    // --help must stay runnable; its prose/source listing is not pinned here
    // (the four source values are already asserted exactly by the IPC outputs).
    await runObserve(['--help']);
  });
});
