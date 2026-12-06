import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  __resetSessionUsageCachesForTest,
  getSessionTokenUsage,
  getSessionUsageSnapshot,
  getSessionUsageWithContext,
} from '../src/core/cost-calculator.js';
import { buildContextUsage } from '../src/core/session-context-usage.js';
import {
  getDaemonReplyCardUsageSnapshot,
  getDaemonSessionUsageSnapshot,
  getDaemonStreamingCardUsageSnapshot,
} from '../src/core/worker-pool.js';
import { normalizeCardUsageSnapshot } from '../src/cli/card-usage-normalize.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import {
  buildMarkdownCard,
  cardUsageFooterSegment,
  contextPercentUsed,
} from '../src/im/lark/md-card.js';
import { resolvePricingConfig } from '../src/services/model-pricing.js';
import {
  normalizeRemoteRunnerUsageReport,
} from '../src/adapters/backend/remote-runner-protocol.js';
import {
  __qoderUsageCacheSizesForTest,
  defaultQoderConfigDir,
  qoderProjectSlug,
} from '../src/services/qoder-usage.js';
import {
  createSession,
  init as initSessionStore,
  updateSession,
} from '../src/services/session-store.js';
import {
  __resetTranscriptResolverCacheForTest,
  cliSupportsNativeUsage,
  resolveSessionTranscriptPath,
  resolveSessionTranscriptPaths,
} from '../src/services/transcript-resolver.js';
import {
  __resetUsageLedgerMemoryForTest,
  anchorUsageForDaemonSession,
  recordUsageForDaemonSession,
} from '../src/services/usage-ledger.js';

const NATIVE_SESSION_ID = 'f1e2d3c4-5b6a-4789-8abc-def012345678';
const BOT_APP_ID = 'cli_qoder_usage_test';

let root: string;
let workDir: string;
let configDir: string;
let prevQoderConfigDir: string | undefined;
let prevSessionDataDir: string | undefined;

function writeQoderJsonl(
  lines: Array<Record<string, unknown>>,
  opts: { configDir?: string; cwd?: string; sessionId?: string } = {},
): string {
  const baseDir = opts.configDir ?? configDir;
  const slug = qoderProjectSlug(opts.cwd ?? workDir);
  const projectDir = join(baseDir, 'projects', slug);
  mkdirSync(projectDir, { recursive: true });
  const filePath = join(projectDir, `${opts.sessionId ?? NATIVE_SESSION_ID}.jsonl`);
  writeFileSync(filePath, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  return filePath;
}

function registerQoderBot(
  larkAppId: string,
  extra: {
    env?: Record<string, string>;
    envUnset?: string[];
    usageDisplay?: 'streaming' | 'footer' | 'off';
  } = {},
): void {
  registerBot({
    larkAppId,
    larkAppSecret: '',
    apiOnly: true,
    cliId: 'qodercli',
    allowedUsers: [],
    ...extra,
  });
}

beforeEach(() => {
  prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
  prevSessionDataDir = process.env.SESSION_DATA_DIR;
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-wiring-'));
  workDir = join(root, 'workspace');
  configDir = join(root, 'qoder-config');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  process.env.QODER_CONFIG_DIR = configDir;
  process.env.SESSION_DATA_DIR = join(root, '.botmux', 'data');
  __resetSessionUsageCachesForTest();
  __resetUsageLedgerMemoryForTest();
  __testOnly_resetBotRegistry();
});

afterEach(() => {
  if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
  if (prevSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevSessionDataDir;
  __resetSessionUsageCachesForTest();
  __resetUsageLedgerMemoryForTest();
  __testOnly_resetBotRegistry();
  rmSync(root, { recursive: true, force: true });
});

describe('Qoder CLI usage wiring (transcript-resolver + cost-calculator + card pipeline)', () => {
  it('marks qodercli as supporting native usage and resolves host & BOT_HOME JSONL transcripts', () => {
    expect(cliSupportsNativeUsage('qodercli')).toBe(true);

    const hostPath = writeQoderJsonl([
      { type: 'runtime-config', model: 'fast', reasoningEffort: 'high' },
    ]);

    // Resolves via cliSessionId
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'botmux-qoder-1',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      fresh: true,
    })).toEqual({ path: hostPath, kind: 'qoder-jsonl' });

    // Falls back to sessionId when cliSessionId is absent
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      fresh: true,
    })).toEqual({ path: hostPath, kind: 'qoder-jsonl' });

    // Rejects unsafe / traversal session IDs fail-closed
    for (const badId of ['../escape', 'a/b', 'a\\b', '..']) {
      expect(resolveSessionTranscriptPath({
        cliId: 'qodercli',
        sessionId: 'botmux-qoder-bad',
        cliSessionId: badId,
        cwd: workDir,
        fresh: true,
      })).toBeNull();
    }

    // BOT_HOME fallback when host dir misses
    const botOnlySid = 'bot-isolated-qoder-session-1';
    const botHomeQoderDir = join(root, '.botmux', 'bots', BOT_APP_ID, 'qoder');
    const botHomePath = writeQoderJsonl(
      [{ type: 'runtime-config', model: 'efficient' }],
      { configDir: botHomeQoderDir, sessionId: botOnlySid },
    );
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'botmux-qoder-2',
      cliSessionId: botOnlySid,
      cwd: workDir,
      larkAppId: BOT_APP_ID,
      fresh: true,
    })).toEqual({
      path: botHomePath,
      kind: 'qoder-jsonl',
      writableTreeRoot: join(root, '.botmux', 'bots'),
    });

    // Without larkAppId, BOT_HOME is not probed
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'botmux-qoder-2',
      cliSessionId: botOnlySid,
      cwd: workDir,
      fresh: true,
    })).toBeNull();

    // When both host and BOT_HOME hold the same session (sandbox flip), newest mtime wins
    const bothSid = 'sandbox-flip-qoder-session';
    const bothHost = writeQoderJsonl(
      [{ type: 'runtime-config', model: 'fast' }],
      { configDir, sessionId: bothSid },
    );
    const bothBotHome = writeQoderJsonl(
      [{ type: 'runtime-config', model: 'fast' }],
      { configDir: botHomeQoderDir, sessionId: bothSid },
    );
    utimesSync(bothHost, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    utimesSync(bothBotHome, new Date('2026-01-02T00:00:00Z'), new Date('2026-01-02T00:00:00Z'));
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'botmux-flip',
      cliSessionId: bothSid,
      cwd: workDir,
      larkAppId: BOT_APP_ID,
      fresh: true,
    })).toEqual({
      path: bothBotHome,
      kind: 'qoder-jsonl',
      writableTreeRoot: join(root, '.botmux', 'bots'),
    });

    // Symlinked leaf inside BOT_HOME is rejected even if newer
    const outsideFile = join(root, 'outside.jsonl');
    writeFileSync(outsideFile, JSON.stringify({ type: 'runtime-config', model: 'evil' }) + '\n');
    unlinkSync(bothBotHome);
    symlinkSync(outsideFile, bothBotHome);
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'botmux-flip',
      cliSessionId: bothSid,
      cwd: workDir,
      larkAppId: BOT_APP_ID,
      fresh: true,
    })).toEqual({ path: bothHost, kind: 'qoder-jsonl' });

    // __resetTranscriptResolverCacheForTest clears Qoder internal caches cleanly
    expect(__qoderUsageCacheSizesForTest().sessionPath).toBeGreaterThan(0);
    __resetTranscriptResolverCacheForTest();
    expect(__qoderUsageCacheSizesForTest()).toEqual({ usage: 0, projectsDir: 0, sessionPath: 0 });
  });

  it('honors per-bot QODER_CONFIG_DIR env override and skips it for /cli launch snapshots', () => {
    const botCustomConfig = join(root, 'bot-custom-qoder');
    const customPath = writeQoderJsonl(
      [{ type: 'runtime-config', model: 'ultimate' }],
      { configDir: botCustomConfig },
    );
    const hostPath = writeQoderJsonl(
      [{ type: 'runtime-config', model: 'fast' }],
      { configDir },
    );

    registerQoderBot('bot-custom', { env: { QODER_CONFIG_DIR: botCustomConfig } });
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'botmux-custom-env',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      larkAppId: 'bot-custom',
      fresh: true,
    })).toEqual({ path: customPath, kind: 'qoder-jsonl' });

    // Persisted /cli launch snapshot skips bot-level env.set
    const prevDataDir = config.session.dataDir;
    config.session.dataDir = join(root, 'session-store');
    initSessionStore('bot-custom', { owner: true });
    try {
      const session = createSession('oc_qoder_cli', 'om_qoder_cli', 'Qoder /cli', 'group', 'thread');
      Object.assign(session, {
        larkAppId: 'bot-custom',
        cliId: 'qodercli',
        cliSessionId: NATIVE_SESSION_ID,
        workingDir: workDir,
        cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'qodercli', cliId: 'qodercli' },
      });
      updateSession(session);
      expect(resolveSessionTranscriptPath({
        cliId: 'qodercli',
        sessionId: session.sessionId,
        cliSessionId: NATIVE_SESSION_ID,
        cwd: workDir,
        larkAppId: 'bot-custom',
        fresh: true,
      })).toEqual({ path: hostPath, kind: 'qoder-jsonl' });
    } finally {
      initSessionStore('qoder-wiring-cleanup');
      config.session.dataDir = prevDataDir;
    }
  });

  it('anchors relative QODER_CONFIG_DIR at session cwd when daemon cwd differs', () => {
    const relativeConfigDir = join(workDir, 'relative-qoder');
    const transcript = writeQoderJsonl([
      { type: 'runtime-config', model: 'fast' },
    ], { configDir: relativeConfigDir });
    const daemonCwd = join(root, 'daemon-cwd');
    mkdirSync(daemonCwd, { recursive: true });
    process.env.QODER_CONFIG_DIR = 'relative-qoder';

    const previousCwd = process.cwd();
    try {
      process.chdir(daemonCwd);
      expect(process.cwd()).not.toBe(workDir);
      expect(defaultQoderConfigDir(process.env, workDir)).toBe(relativeConfigDir);
      expect(resolveSessionTranscriptPath({
        cliId: 'qodercli',
        sessionId: 'botmux-relative-config',
        cliSessionId: NATIVE_SESSION_ID,
        cwd: workDir,
        fresh: true,
      })).toEqual({ path: transcript, kind: 'qoder-jsonl' });
    } finally {
      process.chdir(previousCwd);
    }
  });

  it('reads hosted model usage (ratio-only context + credits) and renders ctx xx% · x.xx credits end-to-end', () => {
    const jsonlPath = writeQoderJsonl([
      { type: 'runtime-config', model: 'fast', reasoningEffort: 'high', contextWindow: null },
      { type: 'user', message: { role: 'user', content: 'Say hello' } },
      {
        type: 'assistant',
        message: {
          id: 'msg_hosted_1',
          model: 'auto',
          stop_reason: null,
          usage: null,
        },
      },
      {
        type: 'assistant',
        message: {
          id: 'msg_hosted_1',
          model: 'auto',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0.4852,
            original_credits: 0.4852,
            billable: true,
            context_usage_ratio: 0.11402,
          },
        },
      },
    ]);

    const pricing = resolvePricingConfig({ usdCny: 7.2 });
    const q = {
      cliId: 'qodercli' as const,
      sessionId: 'botmux-hosted-1',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      fresh: true,
      pricing,
    };

    const snapshot = getSessionUsageSnapshot(q);
    expect(snapshot).toEqual({
      context: { usedTokens: 0, percentUsed: 11 },
      tokens: null,
      turnTokens: null,
      model: 'fast',
      reasoningEffort: 'high',
      credits: 0.4852,
    });
    expect(snapshot.costCny).toBeUndefined();
    expect(getSessionTokenUsage(q)).toBeNull();
    expect(contextPercentUsed(snapshot)).toBe(11);

    // End-to-end IPC JSON round-trip → normalizeCardUsageSnapshot → cardUsageFooterSegment
    const normalized = normalizeCardUsageSnapshot(JSON.parse(JSON.stringify(snapshot)));
    expect(normalized).not.toBeNull();
    expect(normalized?.credits).toBe(0.4852);
    expect(normalized?.context).toEqual({ usedTokens: 0, percentUsed: 11 });
    expect(cardUsageFooterSegment(normalized!, 'zh', 'footer')).toBe('ctx 11% · 0.49 credits');
    expect(cardUsageFooterSegment(normalized!, 'en', 'footer')).toBe('ctx 11% · 0.49 credits');
    expect(cardUsageFooterSegment(normalized!, 'zh', 'streaming')).toBe('ctx 11% · 0.49 credits');

    // End-to-end through daemon session usage snapshot helpers (streaming + footer)
    registerQoderBot(BOT_APP_ID, { usageDisplay: 'footer' });
    const ds = {
      larkAppId: BOT_APP_ID,
      workingDir: workDir,
      session: {
        sessionId: 'botmux-hosted-1',
        cliId: 'qodercli',
        cliSessionId: NATIVE_SESSION_ID,
        workingDir: workDir,
      },
    } as any;
    const daemonSnap = getDaemonSessionUsageSnapshot(ds, 'qodercli', { fresh: true });
    expect(daemonSnap.credits).toBe(0.4852);
    expect(daemonSnap.context).toEqual({ usedTokens: 0, percentUsed: 11 });

    const replySnap = getDaemonReplyCardUsageSnapshot(ds, 'qodercli');
    const ipcReplySnap = normalizeCardUsageSnapshot(JSON.parse(JSON.stringify(replySnap)));
    expect(cardUsageFooterSegment(ipcReplySnap!, 'zh', 'footer')).toBe('ctx 11% · 0.49 credits');

    const mdCard = JSON.parse(buildMarkdownCard('OK', undefined, '', 'zh', undefined, 'filesystem', ipcReplySnap!));
    expect(String(mdCard.body.elements.at(-1).content)).toContain('ctx 11% · 0.49 credits');

    registerQoderBot('cli_qoder_stream', { usageDisplay: 'streaming' });
    const dsStream = { ...ds, larkAppId: 'cli_qoder_stream' };
    const streamSnap = getDaemonStreamingCardUsageSnapshot(dsStream, 'qodercli', { fresh: true });
    const streamCard = JSON.parse(buildStreamingCard(
      'botmux-hosted-1',
      'root',
      'https://example.com',
      'Qoder hosted',
      '',
      'idle',
      'qodercli',
      'hidden',
      undefined,
      undefined,
      false,
      false,
      'zh',
      undefined,
      undefined,
      false,
      streamSnap,
    ));
    const usageElement = streamCard.elements.find(
      (el: any) => el.tag === 'markdown' && String(el.content).includes('ctx 11% · 0.49 credits'),
    );
    expect(usageElement).toBeTruthy();

    // Context observation reports qoder-jsonl provenance; ObserveContext preserves ratio-only percentUsed
    const expectedMtime = Math.round(statSync(jsonlPath).mtimeMs);
    expect(getSessionUsageWithContext(q).contextObservation).toEqual({
      measuredAtMs: expectedMtime,
      compactions: null,
      source: 'qoder-jsonl',
    });
    const withCtx = getSessionUsageWithContext(q);
    expect(withCtx.contextObservation).toEqual({
      measuredAtMs: expectedMtime,
      compactions: null,
      source: 'qoder-jsonl',
    });
    expect(buildContextUsage(withCtx)).toEqual({
      usedTokens: 0,
      windowTokens: null,
      percentUsed: 11,
      compactions: null,
      measuredAt: expectedMtime,
      source: 'qoder-jsonl',
    });
  });

  it('appends compact hint on hosted model when over compactHintThreshold', () => {
    writeQoderJsonl([
      { type: 'runtime-config', model: 'ultimate', reasoningEffort: 'high', contextWindow: null },
      { type: 'user', message: { role: 'user', content: 'Long task' } },
      {
        type: 'assistant',
        message: {
          id: 'msg_high_1',
          model: 'auto',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 1.25,
            billable: true,
            context_usage_ratio: 0.854,
          },
        },
      },
    ]);

    const snapshot = getSessionUsageSnapshot({
      cliId: 'qodercli',
      sessionId: 'botmux-hosted-high',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      fresh: true,
    });
    const normalized = normalizeCardUsageSnapshot(JSON.parse(JSON.stringify(snapshot)));
    expect(normalized).not.toBeNull();
    expect(cardUsageFooterSegment(normalized!, 'zh', 'footer', { compactHintThreshold: 80 }))
      .toBe('ctx 85% · 建议压缩 · 1.25 credits');
    expect(cardUsageFooterSegment(normalized!, 'en', 'streaming', { compactHintThreshold: 80 }))
      .toBe('ctx 85% · compact recommended · 1.25 credits');
  });

  it('reads BYOK model usage with full token accounting, pricing costCny, and ObserveContext projection', () => {
    const jsonlPath = writeQoderJsonl([
      { type: 'runtime-config', model: 'claude-sonnet-4', reasoningEffort: 'medium', contextWindow: 200_000 },
      { type: 'user', message: { role: 'user', content: 'Refactor module' } },
      {
        type: 'assistant',
        message: {
          id: 'msg_byok_1',
          model: 'claude-sonnet-4',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 10_000,
            output_tokens: 500,
            cache_read_input_tokens: 20_000,
            cache_creation_input_tokens: 2_000,
          },
        },
      },
    ]);

    const pricing = resolvePricingConfig({ usdCny: 7.2 });
    const q = {
      cliId: 'qodercli' as const,
      sessionId: 'botmux-byok-1',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      fresh: true,
      pricing,
    };

    const snapshot = getSessionUsageSnapshot(q);
    expect(snapshot.context).toEqual({
      usedTokens: 32_000,
      windowTokens: 200_000,
      percentUsed: 16,
    });
    expect(snapshot.tokens).toEqual({
      inputTokens: 10_000,
      outputTokens: 500,
      cacheReadTokens: 20_000,
      cacheCreateTokens: 2_000,
      in: 32_000,
      out: 500,
      model: 'claude-sonnet-4',
      turns: 1,
      models: [
        {
          model: 'claude-sonnet-4',
          inputTokens: 10_000,
          outputTokens: 500,
          cacheReadTokens: 20_000,
          cacheCreateTokens: 2_000,
        },
      ],
    });
    expect(snapshot.turnTokens).toEqual({ in: 12_000, out: 500 });
    expect(snapshot.credits).toBeUndefined();
    expect(snapshot.costCny).toBeGreaterThan(0);

    // Without pricing, costCny is omitted
    const unpriced = getSessionUsageSnapshot({ ...q, pricing: undefined });
    expect(unpriced.costCny).toBeUndefined();

    // getSessionTokenUsage returns the BYOK token aggregate
    expect(getSessionTokenUsage(q)).toEqual(snapshot.tokens);

    // Card footer & streaming render full token metrics
    expect(cardUsageFooterSegment(snapshot, 'zh', 'footer')).toBe('上下文 32K/200K (16%)');
    const streamingSeg = cardUsageFooterSegment(snapshot, 'zh', 'streaming');
    expect(streamingSeg).toContain('上下文 32K/200K (16%)');
    expect(streamingSeg).toContain('本轮 ↑12K ↓500');
    expect(streamingSeg).toContain('累计 ↑32K ↓500');

    // getSessionUsageWithContext + buildContextUsage project full BYOK context
    const expectedMtime = Math.round(statSync(jsonlPath).mtimeMs);
    const observation = getSessionUsageWithContext(q).contextObservation;
    expect(observation).toEqual({
      measuredAtMs: expectedMtime,
      compactions: null,
      source: 'qoder-jsonl',
    });
    const withCtx = getSessionUsageWithContext(q);
    expect(buildContextUsage(withCtx)).toEqual({
      usedTokens: 32_000,
      windowTokens: 200_000,
      compactions: null,
      measuredAt: expectedMtime,
      source: 'qoder-jsonl',
    });
  });

  it('returns empty snapshot and undefined contextObservation when JSONL has no usage or is missing', () => {
    const missingQuery = {
      cliId: 'qodercli' as const,
      sessionId: 'missing-session',
      cliSessionId: 'missing-native-id',
      cwd: workDir,
      fresh: true,
    };
    expect(getSessionUsageSnapshot(missingQuery)).toEqual({ context: null, tokens: null, turnTokens: null });
    expect(getSessionUsageWithContext(missingQuery).contextObservation).toBeUndefined();

    writeQoderJsonl([{ type: 'runtime-config', model: 'fast' }]);
    const emptyQuery = {
      cliId: 'qodercli' as const,
      sessionId: 'empty-session',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      fresh: true,
    };
    expect(getSessionUsageSnapshot(emptyQuery)).toEqual({
      context: null,
      tokens: null,
      turnTokens: null,
      model: 'fast',
    });
    expect(getSessionUsageWithContext(emptyQuery).contextObservation).toBeUndefined();
  });

  it('falls back to sessionId on empty/whitespace cliSessionId and resolves via resolveSessionTranscriptPaths', () => {
    const hostPath = writeQoderJsonl([
      { type: 'runtime-config', model: 'fast' },
    ]);

    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: NATIVE_SESSION_ID,
      cliSessionId: '',
      cwd: workDir,
      fresh: true,
    })).toEqual({ path: hostPath, kind: 'qoder-jsonl' });

    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: NATIVE_SESSION_ID,
      cliSessionId: '   ',
      cwd: workDir,
      fresh: true,
    })).toEqual({ path: hostPath, kind: 'qoder-jsonl' });

    // Non-empty unsafe cliSessionId must STILL fail closed (never fall back to sessionId)
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: NATIVE_SESSION_ID,
      cliSessionId: '../escape',
      cwd: workDir,
      fresh: true,
    })).toBeNull();

    expect(resolveSessionTranscriptPaths({
      cliId: 'qodercli',
      sessionId: 'botmux-paths-1',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
    })).toEqual([hostPath]);

    expect(resolveSessionTranscriptPaths({
      cliId: 'qodercli',
      sessionId: 'botmux-paths-missing',
      cliSessionId: 'does-not-exist',
      cwd: workDir,
    })).toEqual([]);
  });

  it('honors per-bot HOME env override in defaultQoderConfigDir and transcript-resolver', () => {
    const botHomeRoot = join(root, 'custom-user-home');
    const homeQoderDir = join(botHomeRoot, '.qoder');
    const customPath = writeQoderJsonl(
      [{ type: 'runtime-config', model: 'fast' }],
      { configDir: homeQoderDir },
    );

    expect(defaultQoderConfigDir({ HOME: botHomeRoot })).toBe(homeQoderDir);
    expect(defaultQoderConfigDir({ HOME: botHomeRoot, QODER_CONFIG_DIR: '~/.qoder-alt' }))
      .toBe(join(botHomeRoot, '.qoder-alt'));

    registerQoderBot('bot-home-env', {
      env: { HOME: botHomeRoot },
      envUnset: ['QODER_CONFIG_DIR'],
    });
    expect(resolveSessionTranscriptPath({
      cliId: 'qodercli',
      sessionId: 'botmux-home-env',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      larkAppId: 'bot-home-env',
      fresh: true,
    })).toEqual({ path: customPath, kind: 'qoder-jsonl' });
  });

  it('resolves scratch overlay transcripts and rejects symlinked intermediate dirs inside scratch', () => {
    const prevDataDir = config.session.dataDir;
    const realRoot = realpathSync(root);
    const storeDataDir = join(realRoot, 'scratch-store');
    const realConfigDir = join(realRoot, 'qoder-config');
    const realWorkDir = join(realRoot, 'workspace');
    config.session.dataDir = storeDataDir;
    process.env.QODER_CONFIG_DIR = realConfigDir;
    initSessionStore('bot-scratch', { owner: true });
    try {
      // Linux full-root scratch overlay: '/' -> merged
      const linuxSession = createSession('oc_scratch_1', 'om_scratch_1', 'Scratch Linux', 'group', 'thread');
      Object.assign(linuxSession, {
        larkAppId: 'bot-scratch',
        cliId: 'qodercli',
        cliSessionId: NATIVE_SESSION_ID,
        workingDir: realWorkDir,
        sandbox: 'scratch',
      });
      updateSession(linuxSession);

      const merged = join(storeDataDir, 'sandboxes', linuxSession.sessionId, 'merged');
      mkdirSync(join(storeDataDir, 'sandboxes', linuxSession.sessionId), { recursive: true });
      writeFileSync(
        join(storeDataDir, 'sandboxes', linuxSession.sessionId, 'scratch.json'),
        JSON.stringify({ mappings: [{ from: '/', to: merged }] }),
      );
      const mergedConfigDir = join(merged, realConfigDir);
      const mergedJsonl = writeQoderJsonl(
        [{ type: 'runtime-config', model: 'fast' }],
        { configDir: mergedConfigDir, cwd: realWorkDir },
      );

      // Host file exists too, but scratch session must resolve the overlay copy
      writeQoderJsonl([{ type: 'runtime-config', model: 'host-stale' }], {
        configDir: realConfigDir,
        cwd: realWorkDir,
      });

      expect(resolveSessionTranscriptPath({
        cliId: 'qodercli',
        sessionId: linuxSession.sessionId,
        cliSessionId: NATIVE_SESSION_ID,
        cwd: realWorkDir,
        larkAppId: 'bot-scratch',
        fresh: true,
      })).toEqual({ path: mergedJsonl, kind: 'qoder-jsonl', writableTreeRoot: merged });

      // Symlinked intermediate config dir inside scratch overlay must be rejected fail-closed
      const escapeSession = createSession('oc_scratch_2', 'om_scratch_2', 'Scratch Escape', 'group', 'thread');
      Object.assign(escapeSession, {
        larkAppId: 'bot-scratch',
        cliId: 'qodercli',
        cliSessionId: NATIVE_SESSION_ID,
        workingDir: realWorkDir,
        sandbox: 'scratch',
      });
      updateSession(escapeSession);

      const escapeMerged = join(storeDataDir, 'sandboxes', escapeSession.sessionId, 'merged');
      const escapeLinkParent = join(escapeMerged, realRoot);
      mkdirSync(escapeLinkParent, { recursive: true });
      writeFileSync(
        join(storeDataDir, 'sandboxes', escapeSession.sessionId, 'scratch.json'),
        JSON.stringify({ mappings: [{ from: '/', to: escapeMerged }] }),
      );
      // Plant a symlink for `.qoder` config dir inside scratch pointing at the real host config dir
      symlinkSync(realConfigDir, join(escapeMerged, realConfigDir));

      expect(resolveSessionTranscriptPath({
        cliId: 'qodercli',
        sessionId: escapeSession.sessionId,
        cliSessionId: NATIVE_SESSION_ID,
        cwd: realWorkDir,
        larkAppId: 'bot-scratch',
        fresh: true,
      })).toBeNull();
    } finally {
      initSessionStore('qoder-scratch-cleanup');
      config.session.dataDir = prevDataDir;
    }
  });

  it('never emits costCny on hosted model even when explicit pricing matches model name, and handles remote-runner credits + autoCompactPercent', () => {
    writeQoderJsonl([
      { type: 'runtime-config', model: 'claude-sonnet-4', reasoningEffort: 'high', contextWindow: null },
      {
        type: 'assistant',
        message: {
          id: 'msg_hosted_priced_name',
          model: 'claude-sonnet-4',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0.75,
            billable: true,
            context_usage_ratio: 0.85,
          },
        },
      },
    ]);

    const pricing = resolvePricingConfig({
      usdCny: 7.2,
      models: { 'claude-sonnet-4': { input: 3, output: 15 } },
    });
    const hostedSnap = getSessionUsageSnapshot({
      cliId: 'qodercli',
      sessionId: 'botmux-hosted-no-cost',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      fresh: true,
      pricing,
    });
    expect(hostedSnap.tokens).toBeNull();
    expect(hostedSnap.costCny).toBeUndefined();
    expect(hostedSnap.credits).toBe(0.75);
    expect(contextPercentUsed(hostedSnap)).toBe(85);

    // Remote runner preserves valid positive credits and ratio-only context (usedTokens=0, percentUsed=85)
    const normalizedReport = normalizeRemoteRunnerUsageReport({
      generation: 3,
      snapshot: {
        context: { usedTokens: 0, percentUsed: 85 },
        tokens: null,
        credits: 1.42,
        model: 'fast',
      },
    });
    expect(normalizedReport).toEqual({
      generation: 3,
      snapshot: {
        context: { usedTokens: 0, percentUsed: 85 },
        tokens: null,
        credits: 1.42,
        model: 'fast',
      },
    });

    // credits=0 is accepted cleanly and omitted
    expect(normalizeRemoteRunnerUsageReport({
      generation: 3,
      snapshot: { context: { usedTokens: 0, percentUsed: 10 }, tokens: null, credits: 0 },
    })).toEqual({
      generation: 3,
      snapshot: { context: { usedTokens: 0, percentUsed: 10 }, tokens: null },
    });

    // Invalid credits (negative, NaN, Infinity, string) reject the malformed report
    for (const badCredits of [-0.5, Number.NaN, Number.POSITIVE_INFINITY, '1.5']) {
      expect(normalizeRemoteRunnerUsageReport({
        generation: 3,
        snapshot: { context: null, tokens: null, credits: badCredits },
      })).toBeUndefined();
    }

    // End-to-end through getDaemonSessionUsageSnapshot for remote-runner with credits
    registerQoderBot('cli_remote_qoder', { usageDisplay: 'footer' });
    const remoteDs = {
      larkAppId: 'cli_remote_qoder',
      session: {
        sessionId: 'remote-qoder-1',
        cliId: 'remote-runner',
        backendType: 'remote-runner',
        remoteBackendState: { version: 1, provider: 'reference', generation: 3 },
        remoteRunnerUsage: normalizedReport,
      },
    } as any;
    const remoteSnap = getDaemonSessionUsageSnapshot(remoteDs, 'remote-runner', { fresh: true });
    expect(remoteSnap.credits).toBe(1.42);
    expect(contextPercentUsed(remoteSnap)).toBe(85);
    expect(cardUsageFooterSegment(remoteSnap, 'zh', 'footer', { compactHintThreshold: 80 }))
      .toBe('ctx 85% · 建议压缩 · 1.42 credits');
  });

  it('omits contextObservation fail-closed when JSONL is missing or replaced with a symlink', () => {
    const jsonlPath = writeQoderJsonl([
      { type: 'runtime-config', model: 'fast' },
      {
        type: 'assistant',
        message: {
          id: 'msg_ctx_1',
          model: 'auto',
          stop_reason: 'end_turn',
          usage: { credits: 0.25, billable: true, context_usage_ratio: 0.42 },
        },
      },
    ]);
    const q = {
      cliId: 'qodercli' as const,
      sessionId: 'botmux-ctx-symlink',
      cliSessionId: NATIVE_SESSION_ID,
      cwd: workDir,
      fresh: true,
    };
    expect(getSessionUsageWithContext(q).contextObservation?.source).toBe('qoder-jsonl');

    // Replace JSONL with a symlink to an external file -> fail-closed (no observation, empty snapshot)
    const external = join(root, 'external-target.jsonl');
    writeFileSync(external, JSON.stringify({
      type: 'assistant',
      message: { id: 'msg_ext', usage: { credits: 9.99, context_usage_ratio: 0.99 } },
    }) + '\n');
    unlinkSync(jsonlPath);
    symlinkSync(external, jsonlPath);

    expect(getSessionUsageSnapshot(q)).toEqual({ context: null, tokens: null, turnTokens: null });
    expect(getSessionUsageWithContext(q).contextObservation).toBeUndefined();

    // Remove completely (ENOENT) -> fail-closed
    unlinkSync(jsonlPath);
    expect(getSessionUsageWithContext(q).contextObservation).toBeUndefined();
  });

  it('isolates assistantOwnerOpenId sessions to BOT_HOME/users/<owner>/qoder without probing host configDir', () => {
    const prevDataDir = config.session.dataDir;
    const storeDataDir = join(root, '.botmux', 'data');
    config.session.dataDir = storeDataDir;
    initSessionStore(BOT_APP_ID, { owner: true });
    try {
      const ownerOpenId = 'ou_0123456789abcdef0123456789abcdef';
      const session = createSession('oc_qoder_asst', 'om_qoder_asst', 'Qoder Assistant', 'p2p', 'thread');
      Object.assign(session, {
        larkAppId: BOT_APP_ID,
        cliId: 'qodercli',
        cliSessionId: NATIVE_SESSION_ID,
        workingDir: workDir,
        assistantOwnerOpenId: ownerOpenId,
      });
      updateSession(session);

      // Host file exists, but assistant session must never read it
      writeQoderJsonl([{ type: 'runtime-config', model: 'host-leaked' }]);
      expect(resolveSessionTranscriptPath({
        cliId: 'qodercli',
        sessionId: session.sessionId,
        cliSessionId: NATIVE_SESSION_ID,
        cwd: workDir,
        larkAppId: BOT_APP_ID,
        fresh: true,
      })).toBeNull();

      // Owner-isolated BOT_HOME/users/<owner>/qoder resolves with writableTreeRoot
      const ownerQoderDir = join(root, '.botmux', 'bots', BOT_APP_ID, 'users', ownerOpenId, 'qoder');
      const ownerJsonl = writeQoderJsonl(
        [{ type: 'runtime-config', model: 'fast' }],
        { configDir: ownerQoderDir },
      );
      expect(resolveSessionTranscriptPath({
        cliId: 'qodercli',
        sessionId: session.sessionId,
        cliSessionId: NATIVE_SESSION_ID,
        cwd: workDir,
        larkAppId: BOT_APP_ID,
        fresh: true,
      })).toEqual({
        path: ownerJsonl,
        kind: 'qoder-jsonl',
        writableTreeRoot: join(root, '.botmux', 'bots'),
      });
    } finally {
      initSessionStore('qoder-assistant-cleanup');
      config.session.dataDir = prevDataDir;
    }
  });

  describe('nativeCheckpoint and usage-ledger cross-path duplicate guard', () => {
    const byokLines = (inputTokens: number, outputTokens = 20, msgId = 'msg_1') => [
      { type: 'runtime-config', model: 'claude-sonnet-4', contextWindow: 200_000 },
      { type: 'user', message: { role: 'user', content: 'Run task' } },
      {
        type: 'assistant',
        message: {
          id: msgId,
          model: 'claude-sonnet-4',
          stop_reason: 'end_turn',
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        },
      },
    ];

    const ledgerRows = (ledgerDir: string): Array<Record<string, any>> => {
      const files = readdirSync(ledgerDir)
        .filter(f => /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .sort();
      return files.flatMap(f =>
        readFileSync(join(ledgerDir, f), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line)),
      );
    };

    it('attaches canonical sha256 nativeCheckpoint only when includeCheckpoint=true on BYOK transcripts and omits it on hosted/missing transcripts', () => {
      const hostPath = writeQoderJsonl(byokLines(1_000, 50));
      const q = {
        cliId: 'qodercli' as const,
        sessionId: 'qoder-ckpt-1',
        cliSessionId: NATIVE_SESSION_ID,
        cwd: workDir,
        fresh: true,
      };

      const withoutCkpt = getSessionTokenUsage(q);
      expect(withoutCkpt?.inputTokens).toBe(1_000);
      expect(withoutCkpt?.nativeCheckpoint).toBeUndefined();
      expect(getSessionTokenUsage(q, false)?.nativeCheckpoint).toBeUndefined();

      const expectedHash = createHash('sha256')
        .update(`qoder-jsonl\0${resolve(hostPath)}`)
        .digest('hex');
      const withCkpt = getSessionTokenUsage(q, true);
      expect(withCkpt?.nativeCheckpoint).toBe(expectedHash);

      // Unnormalized QODER_CONFIG_DIR path canonicalizes to the exact same checkpoint
      process.env.QODER_CONFIG_DIR = join(configDir, '.', 'nested-tmp', '..');
      __resetSessionUsageCachesForTest();
      expect(getSessionTokenUsage(q, true)?.nativeCheckpoint).toBe(expectedHash);
      process.env.QODER_CONFIG_DIR = configDir;
      __resetSessionUsageCachesForTest();

      // Hosted model (0 tokens, credits only) still returns null for both includeCheckpoint=false/true
      const hostedSid = 'hosted-qoder-ckpt-sid';
      writeQoderJsonl([
        { type: 'runtime-config', model: 'fast', contextWindow: null },
        {
          type: 'assistant',
          message: {
            id: 'msg_hosted_ckpt',
            model: 'auto',
            stop_reason: 'end_turn',
            usage: { input_tokens: 0, output_tokens: 0, credits: 0.35, billable: true, context_usage_ratio: 0.2 },
          },
        },
      ], { sessionId: hostedSid });
      const hostedQ = { ...q, sessionId: 'qoder-ckpt-hosted', cliSessionId: hostedSid };
      expect(getSessionTokenUsage(hostedQ, false)).toBeNull();
      expect(getSessionTokenUsage(hostedQ, true)).toBeNull();
      expect(getSessionUsageSnapshot(hostedQ)).toMatchObject({
        credits: 0.35,
        context: { usedTokens: 0, percentUsed: 20 },
        tokens: null,
      });

      // Missing transcript returns null (never hashes empty/undefined path)
      expect(getSessionTokenUsage({ ...q, cliSessionId: 'nonexistent-qoder-sid' }, true)).toBeNull();
    });

    it('never double-bills when host and BOT_HOME copies alternate mtimes for the same cliSessionId', () => {
      const sessionId = 'qoder-duplicate-host-bothome';
      const ledgerDir = join(root, 'ledger-dup');
      const botHomeQoderDir = join(root, '.botmux', 'bots', BOT_APP_ID, 'qoder');

      const hostCopy = writeQoderJsonl(byokLines(100, 10), { configDir, sessionId: NATIVE_SESSION_ID });
      utimesSync(hostCopy, new Date(200_000), new Date(200_000));

      const ds = {
        larkAppId: BOT_APP_ID,
        workingDir: workDir,
        session: {
          sessionId,
          cliId: 'qodercli',
          cliSessionId: NATIVE_SESSION_ID,
          workingDir: workDir,
        },
      } as any;

      const hostCkpt = getSessionTokenUsage({
        cliId: 'qodercli', sessionId, cliSessionId: NATIVE_SESSION_ID, cwd: workDir, larkAppId: BOT_APP_ID, fresh: true,
      }, true)?.nativeCheckpoint;
      expect(hostCkpt).toMatch(/^[0-9a-f]{64}$/);

      anchorUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_000_000) });

      // Newer BOT_HOME copy advances to 300 input / 30 output -> bills +200 / +20
      const botHomeCopy = writeQoderJsonl(byokLines(300, 30), {
        configDir: botHomeQoderDir,
        sessionId: NATIVE_SESSION_ID,
      });
      utimesSync(botHomeCopy, new Date(300_000), new Date(300_000));

      const botHomeCkpt = getSessionTokenUsage({
        cliId: 'qodercli', sessionId, cliSessionId: NATIVE_SESSION_ID, cwd: workDir, larkAppId: BOT_APP_ID, fresh: true,
      }, true)?.nativeCheckpoint;
      expect(botHomeCkpt).toMatch(/^[0-9a-f]{64}$/);
      expect(botHomeCkpt).not.toBe(hostCkpt);

      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_001_000) }))
        .toMatchObject({ inputTokens: 200, outputTokens: 20, nativeCheckpoint: botHomeCkpt });

      // Simulate restart, then touch stale host copy so it wins mtime selection
      __resetUsageLedgerMemoryForTest();
      __resetSessionUsageCachesForTest();
      utimesSync(hostCopy, new Date(400_000), new Date(400_000));
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_002_000) })).toBeNull();

      // Switch back to BOT_HOME copy (still 300/30) -> MUST NOT double-bill
      __resetSessionUsageCachesForTest();
      utimesSync(botHomeCopy, new Date(500_000), new Date(500_000));
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_003_000) })).toBeNull();

      // BOT_HOME copy genuinely advances to 450/45 -> bills only +150/+15
      writeQoderJsonl(byokLines(450, 45), { configDir: botHomeQoderDir, sessionId: NATIVE_SESSION_ID });
      utimesSync(botHomeCopy, new Date(600_000), new Date(600_000));
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_004_000) }))
        .toMatchObject({ inputTokens: 150, outputTokens: 15 });

      const rows = ledgerRows(ledgerDir);
      expect(rows.filter(r => r.kind === 'reset')).toHaveLength(0);
      expect(rows.filter(r => r.kind !== 'reset').map(r => r.inputTokens)).toEqual([200, 150]);
    });

    it('never double-bills when a moved project slug leaves a stale JSONL copy under the same configDir', () => {
      const sessionId = 'qoder-duplicate-moved-slug';
      const ledgerDir = join(root, 'ledger-moved-slug');
      const oldWorkDir = join(root, 'workspace-old');
      const newWorkDir = join(root, 'workspace-new');
      mkdirSync(oldWorkDir, { recursive: true });
      mkdirSync(newWorkDir, { recursive: true });

      const oldSlugCopy = writeQoderJsonl(byokLines(120, 12), { cwd: oldWorkDir, sessionId: NATIVE_SESSION_ID });
      utimesSync(oldSlugCopy, new Date(200_000), new Date(200_000));

      const ds = {
        workingDir: oldWorkDir,
        session: {
          sessionId,
          cliId: 'qodercli',
          cliSessionId: NATIVE_SESSION_ID,
          workingDir: oldWorkDir,
        },
      } as any;

      anchorUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_000_000) });

      // Workspace moved to newWorkDir; new project slug copy advances to 320/32
      ds.workingDir = newWorkDir;
      ds.session.workingDir = newWorkDir;
      const newSlugCopy = writeQoderJsonl(byokLines(320, 32), { cwd: newWorkDir, sessionId: NATIVE_SESSION_ID });
      utimesSync(newSlugCopy, new Date(300_000), new Date(300_000));
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_001_000) }))
        .toMatchObject({ inputTokens: 200, outputTokens: 20 });

      // Lookup temporarily points back at stale oldWorkDir copy -> ignored, high-water retained
      ds.workingDir = oldWorkDir;
      ds.session.workingDir = oldWorkDir;
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_002_000) })).toBeNull();

      // Returning to newWorkDir copy must NOT double-bill
      ds.workingDir = newWorkDir;
      ds.session.workingDir = newWorkDir;
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_003_000) })).toBeNull();

      const rows = ledgerRows(ledgerDir);
      expect(rows.filter(r => r.kind === 'reset')).toHaveLength(0);
      expect(rows.filter(r => r.kind !== 'reset').map(r => r.inputTokens)).toEqual([200]);
    });

    it('preserves same-path truncation reset and native /new cliSessionId reset end-to-end', () => {
      const sessionId = 'qoder-reset-e2e';
      const ledgerDir = join(root, 'ledger-reset');
      const oldSid = 'qoder-e2e-old-sid';
      const newSid = 'qoder-e2e-new-sid';

      const ds = {
        workingDir: workDir,
        session: {
          sessionId,
          cliId: 'qodercli',
          cliSessionId: oldSid,
          workingDir: workDir,
        },
      } as any;

      const oldPath = writeQoderJsonl(byokLines(500, 50), { sessionId: oldSid });
      anchorUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_000_000) });

      // 1. Same path truncated from 500 -> 80 triggers ordinary reset
      writeQoderJsonl(byokLines(80, 8), { sessionId: oldSid });
      utimesSync(oldPath, new Date(200_000), new Date(200_000));
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_001_000) })).toBeNull();

      writeQoderJsonl(byokLines(140, 14), { sessionId: oldSid });
      utimesSync(oldPath, new Date(300_000), new Date(300_000));
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_002_000) }))
        .toMatchObject({ inputTokens: 60, outputTokens: 6 });

      // 2. Native /new changes cliSessionId -> triggers ordinary reset even at a different path
      ds.session.cliSessionId = newSid;
      const newPath = writeQoderJsonl(byokLines(10, 2), { sessionId: newSid });
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_003_000) })).toBeNull();

      writeQoderJsonl(byokLines(35, 7), { sessionId: newSid });
      utimesSync(newPath, new Date(400_000), new Date(400_000));
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_004_000) }))
        .toMatchObject({ inputTokens: 25, outputTokens: 5, cliSessionId: newSid });

      const rows = ledgerRows(ledgerDir);
      expect(rows.filter(r => r.kind === 'reset')).toHaveLength(2);
      expect(rows.filter(r => r.kind !== 'reset').map(r => r.inputTokens)).toEqual([60, 25]);
    });

    it('advances the ledger checkpoint on an equal-total host/BOT_HOME switch so current-copy truncation resets and regrowth bills fully', () => {
      const sessionId = 'qoder-equal-switch-e2e';
      const ledgerDir = join(root, 'ledger-equal-switch');
      const botHomeQoderDir = join(root, '.botmux', 'bots', BOT_APP_ID, 'qoder');

      // Copy A under the host QODER_CONFIG_DIR holds 100/10; anchor to A.
      const hostCopy = writeQoderJsonl(byokLines(100, 10), { configDir, sessionId: NATIVE_SESSION_ID });
      utimesSync(hostCopy, new Date(200_000), new Date(200_000));

      const ds = {
        larkAppId: BOT_APP_ID,
        workingDir: workDir,
        session: {
          sessionId,
          cliId: 'qodercli',
          cliSessionId: NATIVE_SESSION_ID,
          workingDir: workDir,
        },
      } as any;

      anchorUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_000_000) });

      // Equal-total copy B under the BOT_HOME root becomes newest; the resolver
      // selects B with identical cumulative totals. The zero-delta switch must
      // advance the persisted checkpoint from A to B.
      const botHomeCopy = writeQoderJsonl(byokLines(100, 10), {
        configDir: botHomeQoderDir,
        sessionId: NATIVE_SESSION_ID,
      });
      utimesSync(botHomeCopy, new Date(300_000), new Date(300_000));
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_001_000) })).toBeNull();

      // The current copy B truncates 100 -> 50 at the same path -> reset marker.
      writeQoderJsonl(byokLines(50, 5), { configDir: botHomeQoderDir, sessionId: NATIVE_SESSION_ID });
      utimesSync(botHomeCopy, new Date(400_000), new Date(400_000));
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_002_000) })).toBeNull();

      // Regrowth 50 -> 150 bills the full post-reset delta +100/+10.
      writeQoderJsonl(byokLines(150, 15), { configDir: botHomeQoderDir, sessionId: NATIVE_SESSION_ID });
      utimesSync(botHomeCopy, new Date(500_000), new Date(500_000));
      __resetSessionUsageCachesForTest();
      expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_003_000) }))
        .toMatchObject({ inputTokens: 100, outputTokens: 10 });

      const rows = ledgerRows(ledgerDir);
      expect(rows.filter(r => r.kind === 'reset')).toHaveLength(1);
      expect(rows.filter(r => r.kind !== 'reset' && r.kind !== 'checkpoint' && r.kind !== 'ownership')
        .map(r => r.inputTokens)).toEqual([100]);
    });
  });
});
