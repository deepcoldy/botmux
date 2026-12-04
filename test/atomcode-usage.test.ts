import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import {
  __setAtomcodeUsageMonotonicClockForTest,
  findAtomcodeSessionIndexPath,
  normalizeAtomcodeNativeSessionId,
  readAtomcodeUsage,
  readAtomcodeUsageWithMtime,
} from '../src/services/atomcode-usage.js';
import {
  getSessionTokenUsage,
  getSessionUsageSnapshot,
  getSessionUsageWithContext,
} from '../src/core/cost-calculator.js';
import {
  __resetTranscriptResolverCacheForTest,
  cliSupportsNativeUsage,
  resolveSessionTranscriptPath,
} from '../src/services/transcript-resolver.js';
import { modelTokenDeltas, normalizeModelTokenUsage } from '../src/services/model-token-usage.js';
import { resolvePricingConfig } from '../src/services/model-pricing.js';
import {
  __resetUsageLedgerMemoryForTest,
  anchorSessionUsage,
  anchorUsageForDaemonSession,
  recordSessionUsage,
  recordUsageForDaemonSession,
} from '../src/services/usage-ledger.js';
import { createSession, init as initSessionStore, updateSession } from '../src/services/session-store.js';
import { buildContextUsage } from '../src/core/session-context-usage.js';
import { config } from '../src/config.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';
import { cardUsageFooterSegment } from '../src/im/lark/md-card.js';

const NATIVE_ID = '768dcd96-0438-470a-a4f8-557d90bf450b';
const WIRE_ID = `acp-${NATIVE_ID}`;
const BUCKET = '1df654cc66e2728f';

let root: string;
let prevAtomcodeHome: string | undefined;

function writeIndex(
  data: Record<string, unknown>,
  opts: { home?: string; bucket?: string; fileId?: string } = {},
): string {
  const dir = join(opts.home ?? root, 'sessions', opts.bucket ?? BUCKET);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${opts.fileId ?? NATIVE_ID}.index`);
  writeFileSync(filePath, JSON.stringify(data));
  return filePath;
}

function query(overrides: Partial<Parameters<typeof getSessionUsageSnapshot>[0]> = {}) {
  return {
    cliId: 'atomcode' as const,
    sessionId: 'botmux-atomcode-session',
    cliSessionId: WIRE_ID,
    cwd: '/tmp/atomcode-proj',
    fresh: true,
    ...overrides,
  };
}

function registerAtomcodeBot(
  larkAppId: string,
  extra: { env?: Record<string, string>; envUnset?: string[] } = {},
): void {
  registerBot({
    larkAppId,
    larkAppSecret: '',
    apiOnly: true,
    cliId: 'atomcode',
    allowedUsers: [],
    ...extra,
  });
}

beforeEach(() => {
  prevAtomcodeHome = process.env.ATOMCODE_HOME;
  root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-usage-'));
  process.env.ATOMCODE_HOME = root;
  __resetTranscriptResolverCacheForTest();
  __testOnly_resetBotRegistry();
});

afterEach(() => {
  vi.useRealTimers();
  __setAtomcodeUsageMonotonicClockForTest(null);
  if (prevAtomcodeHome === undefined) delete process.env.ATOMCODE_HOME;
  else process.env.ATOMCODE_HOME = prevAtomcodeHome;
  __resetTranscriptResolverCacheForTest();
  __testOnly_resetBotRegistry();
  rmSync(root, { recursive: true, force: true });
});

describe('AtomCode native session usage and context accounting', () => {
  it('validates and normalizes ACP wire IDs and bare native IDs fail-closed', () => {
    expect(normalizeAtomcodeNativeSessionId(WIRE_ID)).toBe(NATIVE_ID);
    expect(normalizeAtomcodeNativeSessionId(NATIVE_ID)).toBe(NATIVE_ID);
    expect(normalizeAtomcodeNativeSessionId(`  ${WIRE_ID}  `)).toBe(NATIVE_ID);
    expect(normalizeAtomcodeNativeSessionId('acp-acp-inner')).toBe('acp-inner');

    for (const bad of [
      undefined,
      '',
      '   ',
      'acp-',
      '.',
      '..',
      '../escape',
      'a/b',
      'a\\b',
      'id with space',
      'id\0null',
      'a'.repeat(129),
    ]) {
      expect(normalizeAtomcodeNativeSessionId(bad)).toBeNull();
    }
  });

  it('aggregates multi-round turns without double-counting cached_input and renders streaming + footer cards', async () => {
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_count: 2,
      turn_stats: [
        {
          turn_id: 1,
          round_count: 2,
          tool_call_count: 1,
          total_tokens: 22754,
          errored: false,
          used_tokens: 22745,
          ctx_window: 512000,
          model_usage: [
            {
              provider_id: 'AtomGit-glm5.3-flash',
              model_id: 'glm5.3-flash',
              tokens: { input: 6380, output: 72, cached_input: 39040 },
            },
          ],
        },
        {
          turn_id: 2,
          round_count: 1,
          tool_call_count: 0,
          total_tokens: 22634,
          errored: false,
          used_tokens: 22586,
          ctx_window: 512000,
          model_usage: [
            {
              provider_id: 'AtomGit-glm5.3-flash',
              model_id: 'glm5.3-flash',
              tokens: { input: 58, output: 48, cached_input: 22528 },
            },
          ],
        },
      ],
    });

    expect(cliSupportsNativeUsage('atomcode')).toBe(true);
    const snapshot = getSessionUsageSnapshot(query());
    expect(snapshot.context).toEqual({ usedTokens: 22586, windowTokens: 512000, percentUsed: 4 });
    expect(snapshot.tokens).toEqual({
      inputTokens: 6438,
      outputTokens: 120,
      cacheReadTokens: 61568,
      cacheCreateTokens: 0,
      in: 68006,
      out: 120,
      model: 'glm5.3-flash',
      turns: 2,
      models: [
        {
          model: 'glm5.3-flash',
          inputTokens: 6438,
          outputTokens: 120,
          cacheReadTokens: 61568,
          cacheCreateTokens: 0,
        },
      ],
    });
    expect(snapshot.turnTokens).toEqual({ in: 22586, out: 48 });
    expect(getSessionTokenUsage(query())).toEqual(snapshot.tokens);
    expect(getSessionUsageWithContext(query()).snapshot).toEqual(snapshot);

    registerAtomcodeBot('ac-bot');
    const { getDaemonStreamingCardUsageSnapshot } = await import('../src/core/worker-pool.js');
    const ds = {
      larkAppId: 'ac-bot',
      workingDir: '/tmp/atomcode-proj',
      session: {
        sessionId: 'botmux-atomcode-session',
        cliId: 'atomcode',
        cliSessionId: WIRE_ID,
        model: 'codingplan/glm-5',
      },
    } as any;
    const cardUsage = getDaemonStreamingCardUsageSnapshot(ds, 'atomcode', { fresh: true });
    const card = JSON.parse(buildStreamingCard(
      'botmux-atomcode-session',
      'root',
      'https://example.com',
      'AtomCode usage',
      '',
      'idle',
      'atomcode',
      'hidden',
      undefined,
      undefined,
      false,
      false,
      'zh',
      undefined,
      undefined,
      false,
      cardUsage,
    ));
    const usageLine = card.elements.find((e: any) => e.tag === 'markdown' && e.content.includes('512K'));
    expect(usageLine).toBeTruthy();
    expect(usageLine.content).toContain('22.6K/512K (4%)');
    expect(usageLine.content).toContain('↑22.6K ↓48');
    expect(usageLine.content).toContain('↑68K ↓120');
    expect(usageLine.content).toContain('90%');
    // Footer variant renders context-only cleanly.
    expect(cardUsageFooterSegment(cardUsage, 'zh', 'footer')).toContain('22.6K/512K (4%)');
    expect(cardUsageFooterSegment(cardUsage, 'zh', 'footer')).not.toContain('↑68K');
  });

  it('emits mtime-backed observation for the Dashboard context projection', () => {
    const indexPath = writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 100, output: 10, cached_input: 0 } }] },
      ],
    });

    const result = getSessionUsageWithContext(query());
    expect(result.contextObservation).toEqual({
      measuredAtMs: Math.round(statSync(indexPath).mtimeMs),
      compactions: null,
      source: 'atomcode-index',
    });
    expect(buildContextUsage(result)).toEqual({
      usedTokens: 100,
      windowTokens: 1000,
      compactions: null,
      measuredAt: Math.round(statSync(indexPath).mtimeMs),
      source: 'atomcode-index',
    });
  });

  it('preserves monotonic cumulative totals across compaction/detached usage, merges providers by model_id, and records clean ledger deltas', () => {
    const pricing = resolvePricingConfig({ usdCny: 7.2 });
    const ledgerDir = join(root, 'ledger');
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_count: 2,
      turn_stats: [
        {
          turn_id: 1,
          used_tokens: 180000,
          ctx_window: 200000,
          model_usage: [
            { provider_id: 'p1-a', model_id: 'claude-sonnet-4', tokens: { input: 6000, output: 300, cached_input: 12000 } },
            { provider_id: 'p1-b', model_id: 'claude-sonnet-4', tokens: { input: 4000, output: 200, cached_input: 8000 } },
          ],
        },
        {
          turn_id: 2,
          used_tokens: 190000,
          ctx_window: 200000,
          model_usage: [
            { provider_id: 'p2', model_id: 'gpt-5', tokens: { input: 5000, output: 200, cached_input: 10000 } },
          ],
        },
      ],
    });
    const before = getSessionUsageSnapshot(query({ pricing }));
    expect(before.context).toEqual({ usedTokens: 190000, windowTokens: 200000, percentUsed: 95 });
    expect(before.tokens?.models).toEqual([
      { model: 'claude-sonnet-4', inputTokens: 10000, outputTokens: 500, cacheReadTokens: 20000, cacheCreateTokens: 0 },
      { model: 'gpt-5', inputTokens: 5000, outputTokens: 200, cacheReadTokens: 10000, cacheCreateTokens: 0 },
    ]);
    expect(normalizeModelTokenUsage(before.tokens?.models, before.tokens!)).toEqual(before.tokens?.models);
    expect(before.costCny).toBeGreaterThan(0);

    const rec1 = recordSessionUsage({
      sessionId: 'botmux-atomcode-session',
      cliId: 'atomcode',
      cliSessionId: WIRE_ID,
      usage: before.tokens!,
      ledgerDir,
    });
    expect(rec1?.inputTokens).toBe(15000);
    expect(rec1?.cacheReadTokens).toBe(30000);
    expect(rec1?.outputTokens).toBe(700);

    // Compaction archives turn 1 into detached_model_usage + adds compaction summary tokens;
    // Turn 3 starts on the smaller compacted context.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_count: 2,
      detached_model_usage: [
        { provider_id: 'p1', model_id: 'claude-sonnet-4', tokens: { input: 12000, output: 900, cached_input: 20000 } },
      ],
      turn_stats: [
        {
          turn_id: 2,
          used_tokens: 190000,
          ctx_window: 200000,
          model_usage: [
            { provider_id: 'p2', model_id: 'gpt-5', tokens: { input: 5000, output: 200, cached_input: 10000 } },
          ],
        },
        {
          turn_id: 3,
          used_tokens: 12000,
          ctx_window: 200000,
          model_usage: [
            { provider_id: 'p2', model_id: 'gpt-5', tokens: { input: 1000, output: 100, cached_input: 11000 } },
          ],
        },
      ],
    });
    const after = getSessionUsageSnapshot(query({ pricing }));
    expect(after.context).toEqual({ usedTokens: 12000, windowTokens: 200000, percentUsed: 6 });
    expect(after.turnTokens).toEqual({ in: 12000, out: 100 });
    expect(after.tokens?.in).toBe(59000);
    expect(after.tokens?.out).toBe(1200);
    expect(after.tokens?.model).toBe('gpt-5');
    expect(modelTokenDeltas(after.tokens!.models!, before.tokens!.models!)).toEqual([
      { model: 'claude-sonnet-4', inputTokens: 2000, outputTokens: 400, cacheReadTokens: 0, cacheCreateTokens: 0 },
      { model: 'gpt-5', inputTokens: 1000, outputTokens: 100, cacheReadTokens: 11000, cacheCreateTokens: 0 },
    ]);

    const rec2 = recordSessionUsage({
      sessionId: 'botmux-atomcode-session',
      cliId: 'atomcode',
      cliSessionId: WIRE_ID,
      usage: after.tokens!,
      ledgerDir,
    });
    expect(rec2?.inputTokens).toBe(3000);
    expect(rec2?.cacheReadTokens).toBe(11000);
    expect(rec2?.outputTokens).toBe(500);

    // Full compaction leaving turn_stats empty keeps cumulative tokens from detached_model_usage
    // without fabricating stale context or turnTokens.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_count: 0,
      detached_model_usage: [
        { provider_id: '', model_id: '', tokens: { input: 12000, output: 900, cached_input: 20000 } },
      ],
      turn_stats: [],
    });
    const compactedAll = getSessionUsageSnapshot(query());
    expect(compactedAll.context).toBeNull();
    expect(compactedAll.turnTokens).toBeNull();
    expect(compactedAll.tokens).toMatchObject({ in: 32000, out: 900, turns: 1, model: '' });
    expect(normalizeModelTokenUsage(compactedAll.tokens?.models, compactedAll.tokens!)).toEqual(compactedAll.tokens?.models);
  });

  it('handles zero-turn, cancelled/errored, unknown-window, unattributed, and trailing malformed-context turns without fabricating numbers', () => {
    // Brand-new session before turn 1 completes.
    writeIndex({ v: 1, id: NATIVE_ID, turn_count: 0, turn_stats: [] });
    expect(getSessionUsageSnapshot(query())).toEqual({ context: null, tokens: null, turnTokens: null });

    // Trailing cancelled turn with 0 usage retains prior context & cumulative tokens, but omits turnTokens.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_count: 2,
      turn_stats: [
        {
          turn_id: 1,
          used_tokens: 15000,
          ctx_window: 0, // unknown context window ⇒ report usedTokens without percentUsed
          model_usage: [{ provider_id: 'p1', model_id: '', tokens: { input: 1000, output: 50, cached_input: 0 } }],
        },
        {
          turn_id: 2,
          errored: true,
          used_tokens: 0,
          ctx_window: 0,
          model_usage: [],
        },
      ],
    });
    const afterCancel = getSessionUsageSnapshot(query());
    expect(afterCancel.context).toEqual({ usedTokens: 15000 });
    expect(afterCancel.turnTokens).toBeNull();
    expect(afterCancel.tokens).toMatchObject({ in: 1000, out: 50, model: 'p1', turns: 1 });

    // Trailing turn with corrupt used_tokens/ctx_window must fail closed to context: null (never fall back to stale Turn 1).
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_count: 2,
      turn_stats: [
        { turn_id: 1, used_tokens: 15000, ctx_window: 200000, model_usage: [{ provider_id: 'p1', model_id: 'm1', tokens: { input: 1000, output: 50, cached_input: 0 } }] },
        { turn_id: 2, used_tokens: -10, ctx_window: 200000, model_usage: [{ provider_id: 'p1', model_id: 'm1', tokens: { input: 200, output: 10, cached_input: 0 } }] },
      ],
    });
    expect(getSessionUsageSnapshot(query()).context).toBeNull();

    // Legacy unattributed turn (total_tokens only, no model_usage) reports context without fabricating input/output.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_count: 1,
      turn_stats: [{ turn_id: 1, total_tokens: 500, used_tokens: 400, ctx_window: 10000, model_usage: [] }],
    });
    const legacy = getSessionUsageSnapshot(query());
    expect(legacy.context).toEqual({ usedTokens: 400, windowTokens: 10000, percentUsed: 4 });
    expect(legacy.tokens).toBeNull();
    expect(legacy.turnTokens).toBeNull();
  });

  it('returns null token usage (with or without checkpoint) until a turn carries model usage, so the ledger never records NaN fields', () => {
    // Brand-new session before turn 1 completes.
    writeIndex({ v: 1, id: NATIVE_ID, turn_count: 0, turn_stats: [] });
    expect(getSessionTokenUsage(query(), false)).toBeNull();
    expect(getSessionTokenUsage(query(), true)).toBeNull();

    // Legacy unattributed turn: context exists but no model_usage — the checkpoint
    // branch must fail closed too, instead of spreading an undefined tokens object.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_count: 1,
      turn_stats: [{ turn_id: 1, total_tokens: 500, used_tokens: 400, ctx_window: 10000, model_usage: [] }],
    });
    expect(getSessionTokenUsage(query(), false)).toBeNull();
    expect(getSessionTokenUsage(query(), true)).toBeNull();
  });

  it('requires exact native id, disambiguates symlinked working_dir duplicates, skips harness dir, and honors per-bot ATOMCODE_HOME', () => {
    const realProj = join(root, 'real-proj');
    const symProj = join(root, 'sym-proj');
    mkdirSync(realProj, { recursive: true });
    symlinkSync(realProj, symProj);

    // Reserved `sessions/harness` journal directory is ignored even if a matching file name exists inside.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: realProj,
      turn_stats: [{ turn_id: 1, used_tokens: 777, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'h', tokens: { input: 777, output: 7, cached_input: 0 } }] }],
    }, { bucket: 'harness' });
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, realProj)).toBeNull();

    const symWdBucketPath = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: symProj,
      turn_stats: [
        { turn_id: 1, used_tokens: 500, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input: 500, output: 10, cached_input: 0 } }] },
      ],
    });

    // Missing cliSessionId never falls back to botmux sessionId or scans unrelated sessions.
    expect(resolveSessionTranscriptPath(query({ cliSessionId: undefined, cwd: realProj }))).toBeNull();
    expect(getSessionUsageSnapshot(query({ cliSessionId: undefined, cwd: realProj }))).toEqual({ context: null, tokens: null, turnTokens: null });

    // Per-bot ATOMCODE_HOME isolates cleanly without falling back to global root (including envUnset / blank).
    registerAtomcodeBot('other-bot', { env: { ATOMCODE_HOME: join(root, 'other-home') } });
    expect(resolveSessionTranscriptPath(query({ larkAppId: 'other-bot', cwd: realProj }))).toBeNull();
    expect(getSessionUsageSnapshot(query({ larkAppId: 'other-bot', cwd: realProj })).tokens).toBeNull();

    registerAtomcodeBot('same-bot', { env: { ATOMCODE_HOME: root } });
    expect(getSessionUsageSnapshot(query({ larkAppId: 'same-bot', cwd: realProj })).tokens?.in).toBe(500);

    registerAtomcodeBot('unset-bot', { envUnset: ['ATOMCODE_HOME'] });
    expect(resolveSessionTranscriptPath(query({ larkAppId: 'unset-bot', cwd: realProj }))).toBeNull();

    // Symlinked ATOMCODE_HOME root is allowed while symlinked `sessions/` inside it is rejected.
    const linkedHome = join(root, 'linked-atomcode-home');
    symlinkSync(root, linkedHome);
    expect(findAtomcodeSessionIndexPath(linkedHome, WIRE_ID, realProj)).toBe(join(linkedHome, 'sessions', BUCKET, `${NATIVE_ID}.index`));

    // Duplicate bucket with newer unrelated working_dir loses to older bucket whose symlinked working_dir canonicalizes to cwd.
    const unrelatedNewer = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/unrelated-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 1200, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm2', tokens: { input: 1200, output: 20, cached_input: 0 } }] },
      ],
    }, { bucket: 'bbbbbbbbbbbbbbbb' });
    const future = new Date(Date.now() + 10_000);
    utimesSync(unrelatedNewer, future, future);
    // Spoofed file with mismatched JSON id is ignored.
    writeIndex({
      v: 1,
      id: 'different-session-id',
      working_dir: realProj,
      turn_stats: [
        { turn_id: 1, used_tokens: 9999, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'spoof', tokens: { input: 9999, output: 99, cached_input: 0 } }] },
      ],
    }, { bucket: 'aaaaaaaaaaaaaaaa' });

    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, realpathSync(realProj))).toBe(symWdBucketPath);
    expect(readAtomcodeUsage(join(root, 'sessions', 'aaaaaaaaaaaaaaaa', `${NATIVE_ID}.index`), WIRE_ID, true)).toBeNull();
  });

  it('honors persisted /cli launch facts instead of reapplying the bot ATOMCODE_HOME', () => {
    const ambientPath = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 500, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'ambient', tokens: { input: 500, output: 10, cached_input: 0 } }] },
      ],
    });
    const customHome = join(root, 'custom-cli-home');
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 900, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'custom', tokens: { input: 900, output: 90, cached_input: 0 } }] },
      ],
    }, { home: customHome, bucket: 'dddddddddddddddd' });
    registerAtomcodeBot('cli-selected-bot', { env: { ATOMCODE_HOME: customHome } });

    const previousDataDir = config.session.dataDir;
    config.session.dataDir = join(root, 'session-store');
    initSessionStore('cli-selected-bot', { owner: true });
    try {
      const session = createSession('oc_atomcode_cli', 'om_atomcode_cli', 'AtomCode /cli', 'group', 'thread');
      Object.assign(session, {
        larkAppId: 'cli-selected-bot',
        cliId: 'atomcode',
        cliSessionId: WIRE_ID,
        workingDir: '/tmp/atomcode-proj',
        cliLaunchSnapshot: { version: 1, state: 'resolved', entryId: 'atomcode', cliId: 'atomcode' },
      });
      updateSession(session);
      const q = query({ sessionId: session.sessionId, larkAppId: 'cli-selected-bot' });

      expect(resolveSessionTranscriptPath(q)).toEqual({ path: ambientPath, kind: 'atomcode' });
      expect(getSessionUsageSnapshot(q).tokens).toMatchObject({ inputTokens: 500, model: 'ambient' });
    } finally {
      initSessionStore('atomcode-usage-cleanup');
      config.session.dataDir = previousDataDir;
    }
  });

  it('enforces 4 MiB ceiling, v<=1 schema bound, strict null/negative rejection, FIFO non-blocking guard, and post-cache parent-symlink refresh', () => {
    const limit = 4 * 1024 * 1024;
    const baseObj = {
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 900, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 900, output: 10, cached_input: 0 } }] },
      ],
    };
    const emptyPad = JSON.stringify({ ...baseObj, padding: '' });
    const indexPath = join(root, 'sessions', BUCKET, `${NATIVE_ID}.index`);
    mkdirSync(join(root, 'sessions', BUCKET), { recursive: true });
    for (const bytes of [limit, limit + 1]) {
      const encoded = JSON.stringify({
        ...baseObj,
        padding: '界'.repeat(Math.floor((bytes - Buffer.byteLength(emptyPad)) / 3)),
      });
      const content = encoded + ' '.repeat(bytes - Buffer.byteLength(encoded));
      expect(Buffer.byteLength(content)).toBe(bytes);
      expect(content.length).toBeLessThan(limit);
      writeFileSync(indexPath, content);
      const snap = readAtomcodeUsage(indexPath, WIRE_ID, true);
      if (bytes === limit) {
        expect(snap?.tokens?.in).toBe(900);
        expect(snap?.context?.usedTokens).toBe(900);
      } else {
        expect(snap).toBeNull();
      }
    }

    // Future or invalid schema version fails closed.
    for (const badVersion of [2, -1, 1.5, '1', null]) {
      writeIndex({ ...baseObj, v: badVersion });
      expect(readAtomcodeUsage(indexPath, WIRE_ID, true)).toBeNull();
    }

    // Explicit JSON null token counters fail closed (while omitted fields default to 0).
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: null, output: 10, cached_input: 0 } }] },
      ],
    });
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens).toBeNull();

    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { output: 10 } }] },
      ],
    });
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens).toMatchObject({ inputTokens: 0, cacheReadTokens: 0, outputTokens: 10 });

    // Negative / fractional accounting fails closed.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: -5, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: -1, output: 10, cached_input: 0 } }] },
      ],
    });
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)).toEqual({ context: null, tokens: null, turnTokens: null });

    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 1.5, output: 10, cached_input: 0 } }] },
      ],
    });
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens).toBeNull();

    // Corrupt JSON fails closed.
    writeFileSync(indexPath, '{not-json');
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)).toBeNull();

    // Planted FIFO must return null immediately without blocking the event loop (O_NONBLOCK).
    if (process.platform !== 'win32') {
      const fifoPath = join(root, 'sessions', BUCKET, `${NATIVE_ID}.index`);
      unlinkSync(fifoPath);
      execFileSync('mkfifo', [fifoPath]);
      expect(readAtomcodeUsage(fifoPath, WIRE_ID, true)).toBeNull();
      unlinkSync(fifoPath);
    }

    // Symlinked leaf, symlinked bucket, symlinked sessions/, AND post-cache parent-symlink swap are all rejected.
    const outsideDir = mkdtempSync(join(tmpdir(), 'botmux-atomcode-outside-'));
    try {
      const outsideIndex = join(outsideDir, `${NATIVE_ID}.index`);
      writeFileSync(outsideIndex, JSON.stringify(baseObj));

      // First warm the positive path cache on a real regular file.
      writeFileSync(indexPath, JSON.stringify(baseObj));
      expect(resolveSessionTranscriptPath(query())).toEqual({ path: indexPath, kind: 'atomcode' });

      // Replace the cached bucket dir with a symlink to outsideDir and create a real second bucket:
      // resolver must NOT stay pinned to the symlinked bucket.
      const realSecondBucket = writeIndex(baseObj, { bucket: '2222222222222222' });
      rmSync(join(root, 'sessions', BUCKET), { recursive: true, force: true });
      symlinkSync(outsideDir, join(root, 'sessions', BUCKET));
      expect(resolveSessionTranscriptPath(query())).toEqual({ path: realSecondBucket, kind: 'atomcode' });
      expect(readAtomcodeUsage(indexPath, WIRE_ID, true)).toBeNull();

      // Symlinked leaf inside a real bucket is rejected.
      unlinkSync(realSecondBucket);
      symlinkSync(outsideIndex, realSecondBucket);
      expect(findAtomcodeSessionIndexPath(root, WIRE_ID)).toBeNull();
      expect(readAtomcodeUsage(realSecondBucket, WIRE_ID, true)).toBeNull();

      // Symlinked sessions/ directory itself is rejected.
      const badHome = join(root, 'bad-sessions-home');
      mkdirSync(badHome, { recursive: true });
      symlinkSync(outsideDir, join(badHome, 'sessions'));
      expect(findAtomcodeSessionIndexPath(badHome, WIRE_ID)).toBeNull();
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('caches snapshots briefly with clone isolation and bypasses cache on fresh reads or TTL expiry', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-29T06:00:00Z'));

    const indexPath = writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 100, output: 10, cached_input: 0 } }] },
      ],
    });

    const first = readAtomcodeUsage(indexPath, WIRE_ID, true)!;
    expect(first.tokens?.in).toBe(100);
    // Mutating returned copy must not pollute the cached entry.
    first.tokens!.in = 99999;
    expect(readAtomcodeUsage(indexPath, WIRE_ID, false)?.tokens?.in).toBe(100);

    // New turn written within TTL: cached read still returns 100, fresh read returns 300.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 100, output: 10, cached_input: 0 } }] },
        { turn_id: 2, used_tokens: 250, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 200, output: 20, cached_input: 0 } }] },
      ],
    });
    expect(readAtomcodeUsage(indexPath, WIRE_ID, false)?.tokens?.in).toBe(100);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.in).toBe(300);

    // After TTL expiry, non-fresh read sees the newest write.
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 100, output: 10, cached_input: 0 } }] },
        { turn_id: 2, used_tokens: 250, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 200, output: 20, cached_input: 0 } }] },
        { turn_id: 3, used_tokens: 400, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 300, output: 30, cached_input: 0 } }] },
      ],
    });
    vi.advanceTimersByTime(1_001);
    expect(readAtomcodeUsage(indexPath, WIRE_ID, false)?.tokens?.in).toBe(600);
  });

  it('re-runs duplicate bucket disambiguation on fresh reads while the cached file remains valid', () => {
    const oldPath = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/unrelated-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'old', tokens: { input: 100, output: 10, cached_input: 0 } }] },
      ],
    }, { bucket: 'aaaaaaaaaaaaaaaa' });
    expect(resolveSessionTranscriptPath(query())).toEqual({ path: oldPath, kind: 'atomcode' });
    const oldCheckpoint = getSessionTokenUsage(query(), true)?.nativeCheckpoint;
    expect(oldCheckpoint).toEqual(expect.any(String));

    const newPath = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 900, ctx_window: 1000, model_usage: [{ provider_id: 'p', model_id: 'new', tokens: { input: 900, output: 90, cached_input: 0 } }] },
      ],
    }, { bucket: 'bbbbbbbbbbbbbbbb' });
    const future = new Date(Date.now() + 10_000);
    utimesSync(newPath, future, future);

    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, '/tmp/atomcode-proj')).toBe(newPath);
    expect(resolveSessionTranscriptPath(query())).toEqual({ path: newPath, kind: 'atomcode' });
    expect(getSessionTokenUsage(query(), true)?.nativeCheckpoint).not.toBe(oldCheckpoint);
    expect(getSessionUsageSnapshot(query()).tokens).toMatchObject({ inputTokens: 900, model: 'new' });
  });

  it('does not rebill a higher duplicate when lower/higher bucket mtimes alternate', () => {
    const sessionId = 'atomcode-duplicate-ledger';
    const ledgerDir = join(root, 'duplicate-ledger');
    const usageData = (input: number) => ({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: input, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input, output: 0, cached_input: 0 } }] },
      ],
    });
    const a = writeIndex(usageData(100), { bucket: 'aaaaaaaaaaaaaaaa' });
    utimesSync(a, new Date(200_000), new Date(200_000));
    const q = query({ sessionId });
    anchorSessionUsage({
      sessionId, cliId: 'atomcode', cliSessionId: WIRE_ID,
      usage: getSessionTokenUsage(q)!, ledgerDir, now: new Date(1_000_000),
    });
    const ds = {
      session: { sessionId, cliId: 'atomcode', cliSessionId: WIRE_ID, workingDir: '/tmp/atomcode-proj' },
      workingDir: '/tmp/atomcode-proj',
    } as any;

    const b = writeIndex(usageData(300), { bucket: 'bbbbbbbbbbbbbbbb' });
    utimesSync(b, new Date(300_000), new Date(300_000));
    expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_001_000) }))
      .toMatchObject({ inputTokens: 200 });

    utimesSync(a, new Date(400_000), new Date(400_000));
    expect(getSessionTokenUsage(q)?.inputTokens).toBe(300);
    expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_002_000) })).toBeNull();

    utimesSync(b, new Date(500_000), new Date(500_000));
    expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_003_000) })).toBeNull();
  });

  it('retains the persisted ledger high-water across AtomCode bucket checkpoint regressions', () => {
    const sessionId = 'atomcode-ledger-checkpoint-high-water';
    const ledgerDir = join(root, 'checkpoint-ledger');
    const usage = (inputTokens: number, nativeCheckpoint: string) => ({
      inputTokens, outputTokens: 0, cacheReadTokens: 0, cacheCreateTokens: 0,
      in: inputTokens, out: 0, model: 'm', turns: 1, nativeCheckpoint,
    });
    const base = { sessionId, cliId: 'atomcode' as const, cliSessionId: WIRE_ID, ledgerDir };
    anchorSessionUsage({ ...base, usage: usage(100, 'bucket-a'), now: new Date(1_000_000) });

    expect(recordSessionUsage({ ...base, usage: usage(300, 'bucket-b'), now: new Date(1_001_000) }))
      .toMatchObject({ inputTokens: 200 });
    // Rebuild the baseline from persistent state rather than relying on the
    // in-memory high-water installed by the previous call.
    __resetUsageLedgerMemoryForTest();
    expect(recordSessionUsage({ ...base, usage: usage(100, 'bucket-a'), now: new Date(1_002_000) })).toBeNull();
    expect(recordSessionUsage({ ...base, usage: usage(300, 'bucket-b'), now: new Date(1_003_000) })).toBeNull();
  });

  it('treats a changed AtomCode native session id as a new ledger generation', () => {
    const sessionId = 'atomcode-native-new-generation';
    const ledgerDir = join(root, 'new-generation-ledger');
    const ds = {
      session: {
        sessionId, cliId: 'atomcode', cliSessionId: 'acp-old-native', workingDir: '/tmp/atomcode-proj',
      },
      workingDir: '/tmp/atomcode-proj',
    } as any;
    const writeNative = (nativeId: string, input: number) => writeIndex({
      v: 1,
      id: nativeId,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: input, ctx_window: 100000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input, output: 0, cached_input: 0 } }] },
      ],
    }, { bucket: 'same-bucket', fileId: nativeId });

    writeNative('old-native', 1000);
    anchorUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_000_000) });
    ds.session.cliSessionId = 'acp-new-native';

    writeNative('new-native', 10);
    expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_001_000) })).toBeNull();
    writeNative('new-native', 20);
    expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_002_000) }))
      .toMatchObject({ inputTokens: 10 });
    writeNative('new-native', 1100);
    expect(recordUsageForDaemonSession(ds, { ledgerDir, now: new Date(1_003_000) }))
      .toMatchObject({ inputTokens: 1080 });
  });

  it('clamps context occupancy at 100% when native used_tokens exceeds the window (e.g. mid-session model switch)', () => {
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      turn_stats: [
        { turn_id: 1, used_tokens: 240000, ctx_window: 200000, model_usage: [{ provider_id: 'p', model_id: 'm', tokens: { input: 100, output: 10, cached_input: 0 } }] },
      ],
    });
    expect(getSessionUsageSnapshot(query()).context).toEqual({
      usedTokens: 240000,
      windowTokens: 200000,
      percentUsed: 100,
    });
  });

  it('prefers the v1 bucket copy when a duplicate bucket holds a newer future-schema v2 index', () => {
    const v1Path = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 500, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input: 500, output: 10, cached_input: 0 } }] },
      ],
    }, { bucket: BUCKET });
    const v2Path = writeIndex({
      v: 2,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 999, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm2', tokens: { input: 999, output: 99, cached_input: 0 } }] },
      ],
    }, { bucket: 'cccccccccccccccc' });
    const future = new Date(Date.now() + 10_000);
    utimesSync(v2Path, future, future);

    // The newer v2 copy must never win disambiguation: the finder skips it and the reader fails closed on it anyway.
    expect(findAtomcodeSessionIndexPath(root, WIRE_ID, '/tmp/atomcode-proj')).toBe(v1Path);
    expect(readAtomcodeUsage(v2Path, WIRE_ID, true)).toBeNull();
    expect(getSessionUsageSnapshot(query()).tokens?.in).toBe(500);
  });

  it('skips re-parsing unchanged .index files on fresh reads outside the racy-stat window and skips directory rescans', () => {
    // Seed 20 project buckets so a rescan would be obvious.
    for (let i = 0; i < 20; i++) {
      mkdirSync(join(root, 'sessions', `proj-bucket-${String(i).padStart(2, '0')}`), { recursive: true });
    }
    const indexPath = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 400, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input: 400, output: 20, cached_input: 0 } }] },
      ],
    }, { bucket: 'proj-bucket-07' });
    // Backdate mtime outside the 50ms racy window; ctime is still recent until we advance fake clock.
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(indexPath, oldTime, oldTime);
    utimesSync(join(root, 'sessions'), oldTime, oldTime);

    vi.useFakeTimers();
    try {
      // Advance Date.now() 5s ahead of real ctime so both file and sessions dir are non-racy.
      vi.advanceTimersByTime(5_000);

      const parseSpy = vi.spyOn(JSON, 'parse');
      const indexParseCount = () => parseSpy.mock.calls.filter(
        ([arg]) => typeof arg === 'string' && arg.includes(NATIVE_ID),
      ).length;
      // Cold call #1: scans sessions/ once, parses .index once.
      expect(getSessionUsageSnapshot(query()).tokens?.in).toBe(400);
      expect(indexParseCount()).toBe(1);

      // Next 5 fresh:true calls on the unchanged file must trigger ZERO .index JSON.parse calls!
      for (let i = 0; i < 5; i++) {
        const res = getSessionUsageWithContext(query());
        expect(res.snapshot.tokens?.in).toBe(400);
        expect(res.contextObservation?.measuredAtMs).toBe(Math.round(statSync(indexPath).mtimeMs));
      }
      expect(indexParseCount()).toBe(1);
      parseSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips JSON.parse during same-ms turn-end bursts via racy-stat digest while still catching same-size in-place overwrites', () => {
    const writeTokens = (input: number) => writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: input, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input, output: 10, cached_input: 0 } }] },
      ],
    });
    writeTokens(10);

    const parseSpy = vi.spyOn(JSON, 'parse');
    const indexParseCount = () => parseSpy.mock.calls.filter(
      ([arg]) => typeof arg === 'string' && arg.includes(NATIVE_ID),
    ).length;
    // Call 1 (inside 50ms racy window): parses once and records SHA-256 digest.
    expect(getSessionTokenUsage(query(), true)?.inputTokens).toBe(10);
    expect(indexParseCount()).toBe(1);

    // Calls 2-4 back-to-back within the same millisecond: digest matches → ZERO extra JSON.parse!
    expect(getSessionUsageSnapshot(query()).tokens?.inputTokens).toBe(10);
    expect(getSessionUsageWithContext(query()).snapshot.tokens?.inputTokens).toBe(10);
    expect(getSessionTokenUsage(query(), true)?.inputTokens).toBe(10);
    expect(indexParseCount()).toBe(1);

    // Same-millisecond, same-byte-size in-place overwrite (10 → 20): digest differs → immediately re-parsed!
    writeTokens(20);
    expect(getSessionUsageSnapshot(query()).tokens?.inputTokens).toBe(20);
    expect(indexParseCount()).toBe(2);
    parseSpy.mockRestore();
  });

  it('parses each duplicate bucket at most once instead of 2M+1 times and reuses cache for subsequent fresh reads', () => {
    const a = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input: 100, output: 10, cached_input: 0 } }] },
      ],
    }, { bucket: 'aaaaaaaaaaaaaaaa' });
    const b = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 300, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm2', tokens: { input: 300, output: 30, cached_input: 0 } }] },
      ],
    }, { bucket: 'bbbbbbbbbbbbbbbb' });
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(a, oldTime, oldTime);
    utimesSync(b, oldTime, oldTime);
    utimesSync(join(root, 'sessions'), oldTime, oldTime);

    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(5_000);
      const parseSpy = vi.spyOn(JSON, 'parse');
      const indexParseCount = () => parseSpy.mock.calls.filter(
        ([arg]) => typeof arg === 'string' && arg.includes(NATIVE_ID),
      ).length;
      // Cold query with 2 duplicate buckets: previously 5 parses (2M+1), now at most 2 (1 per candidate)!
      expect(getSessionUsageSnapshot(query()).tokens?.in).toBe(300);
      expect(indexParseCount()).toBe(2);

      // Warm fresh:true queries with unchanged duplicates: 0 additional parses!
      expect(getSessionUsageSnapshot(query()).tokens?.in).toBe(300);
      expect(getSessionUsageWithContext(query()).snapshot.tokens?.in).toBe(300);
      expect(indexParseCount()).toBe(2);
      parseSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('detects a duplicate written into an already-existing sibling bucket on fresh reads', () => {
    const bucketA = join(root, 'sessions', 'existing-bucket-a');
    const bucketB = join(root, 'sessions', 'existing-bucket-b');
    mkdirSync(bucketA, { recursive: true });
    mkdirSync(bucketB, { recursive: true });
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(join(root, 'sessions'), oldTime, oldTime);

    const pathA = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 100, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input: 100, output: 10, cached_input: 0 } }] },
      ],
    }, { bucket: 'existing-bucket-a' });
    utimesSync(pathA, oldTime, oldTime);

    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(5_000);
      expect(getSessionUsageSnapshot(query()).tokens?.in).toBe(100);
      expect(getSessionUsageSnapshot(query()).tokens?.in).toBe(100);

      // Write a higher-water duplicate into already-existing bucketB (sessions/ dir stamp unchanged!).
      const pathB = writeIndex({
        v: 1,
        id: NATIVE_ID,
        working_dir: '/tmp/atomcode-proj',
        turn_stats: [
          { turn_id: 1, used_tokens: 500, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm2', tokens: { input: 500, output: 50, cached_input: 0 } }] },
        ],
      }, { bucket: 'existing-bucket-b' });
      expect(findAtomcodeSessionIndexPath(root, WIRE_ID, '/tmp/atomcode-proj')).toBe(pathB);
      expect(getSessionUsageSnapshot(query()).tokens?.in).toBe(500);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays racy-safe when Date.now() lags behind filesystem ctime (clock skew / past fake time)', () => {
    const writeTokens = (input: number) => writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: input, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input, output: 10, cached_input: 0 } }] },
      ],
    });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2020-01-01T00:00:00Z'));
      const indexPath = writeTokens(100);
      expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(100);

      // Same-size in-place overwrite while Date.now() is years behind real kernel ctime:
      // must NOT silently trust stale stat stamp.
      writeTokens(200);
      expect(readAtomcodeUsage(indexPath, WIRE_ID, true)?.tokens?.inputTokens).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates assistant-mode AtomCode transcripts strictly under USER_HOME/atomcode without probing host ATOMCODE_HOME', () => {
    const appId = 'asst-atom-bot';
    const ownerId = 'ou_0123456789abcdef0123456789abcdef';
    const botmuxRoot = join(root, 'botmux-asst');
    const sessionDataDir = join(botmuxRoot, 'data');
    mkdirSync(sessionDataDir, { recursive: true });
    // Host ATOMCODE_HOME (process.env.ATOMCODE_HOME = root) has a session with the same wire ID
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 999, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'host-secret', tokens: { input: 999, output: 99, cached_input: 0 } }] },
      ],
    });
    registerAtomcodeBot(appId);

    const prevEnvDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    process.env.SESSION_DATA_DIR = sessionDataDir;
    config.session.dataDir = sessionDataDir;
    initSessionStore(appId, { owner: true });
    try {
      const session = createSession('oc_asst_atom', 'om_asst_atom', 'Assistant AtomCode', 'p2p', 'thread');
      Object.assign(session, {
        larkAppId: appId,
        cliId: 'atomcode',
        cliSessionId: WIRE_ID,
        workingDir: '/tmp/atomcode-proj',
        assistantOwnerOpenId: ownerId,
      });

      // Before owner's USER_HOME/atomcode has the index, host ATOMCODE_HOME MUST NOT be read!
      expect(resolveSessionTranscriptPath({
        cliId: 'atomcode',
        sessionId: session.sessionId,
        cliSessionId: WIRE_ID,
        cwd: '/tmp/atomcode-proj',
        larkAppId: appId,
        fresh: true,
      })).toBeNull();

      // Once written under <BOT_HOME>/users/<owner>/atomcode, it resolves strictly there with writableTreeRoot
      const ownerAtomcodeHome = join(botmuxRoot, 'bots', appId, 'users', ownerId, 'atomcode');
      const ownerIndex = writeIndex({
        v: 1,
        id: NATIVE_ID,
        working_dir: '/tmp/atomcode-proj',
        turn_stats: [
          { turn_id: 1, used_tokens: 123, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'owner-model', tokens: { input: 123, output: 12, cached_input: 0 } }] },
        ],
      }, { home: ownerAtomcodeHome, bucket: 'eeeeeeeeeeeeeeee' });

      const resolved = resolveSessionTranscriptPath({
        cliId: 'atomcode',
        sessionId: session.sessionId,
        cliSessionId: WIRE_ID,
        cwd: '/tmp/atomcode-proj',
        larkAppId: appId,
        fresh: true,
      });
      expect(resolved).toEqual({
        path: ownerIndex,
        kind: 'atomcode',
        writableTreeRoot: join(botmuxRoot, 'bots'),
      });
      expect(getSessionUsageSnapshot({
        cliId: 'atomcode',
        sessionId: session.sessionId,
        cliSessionId: WIRE_ID,
        cwd: '/tmp/atomcode-proj',
        larkAppId: appId,
        fresh: true,
      }).tokens?.in).toBe(123);
    } finally {
      config.session.dataDir = prevConfigDataDir;
      if (prevEnvDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevEnvDataDir;
      initSessionStore('atomcode-usage-cleanup', { owner: true });
    }
  });

  it('re-validates writableTreeRoot ancestors even on sealed stat-cache hits after a post-seal symlink swap', () => {
    const botsRoot = join(root, 'bots');
    const botHome = join(botsRoot, 'cli_isolated');
    const atomcodeHome = join(botHome, 'atomcode');
    const siblingAtomcode = join(botsRoot, 'cli_sibling', 'atomcode');
    const indexPath = writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 150, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'm1', tokens: { input: 150, output: 15, cached_input: 0 } }] },
      ],
    }, { home: atomcodeHome, bucket: BUCKET });
    writeIndex({
      v: 1,
      id: NATIVE_ID,
      working_dir: '/tmp/atomcode-proj',
      turn_stats: [
        { turn_id: 1, used_tokens: 999, ctx_window: 10000, model_usage: [{ provider_id: 'p', model_id: 'stolen', tokens: { input: 999, output: 99, cached_input: 0 } }] },
      ],
    }, { home: siblingAtomcode, bucket: BUCKET });

    let mono = 1_000;
    __setAtomcodeUsageMonotonicClockForTest(() => mono);

    const parseSpy = vi.spyOn(JSON, 'parse');
    const indexParseCount = () => parseSpy.mock.calls.filter(
      ([arg]) => typeof arg === 'string' && arg.includes(NATIVE_ID),
    ).length;

    // Cold read + post-horizon seal + sealed stat-only hit all reuse cache cleanly.
    expect(readAtomcodeUsageWithMtime(indexPath, WIRE_ID, true, botsRoot).snapshot?.tokens?.in).toBe(150);
    expect(indexParseCount()).toBe(1);
    mono = 4_000;
    expect(readAtomcodeUsageWithMtime(indexPath, WIRE_ID, true, botsRoot).snapshot?.tokens?.in).toBe(150);
    expect(readAtomcodeUsageWithMtime(indexPath, WIRE_ID, true, botsRoot).snapshot?.tokens?.in).toBe(150);
    expect(indexParseCount()).toBe(1);
    parseSpy.mockRestore();

    // Swap <BOT_HOME>/atomcode to a symlink pointing at a sibling bot's atomcode dir:
    // even though the cache entry is sealed, fresh reads MUST reject the symlinked ancestor!
    rmSync(atomcodeHome, { recursive: true, force: true });
    symlinkSync(siblingAtomcode, atomcodeHome);
    expect(readAtomcodeUsageWithMtime(indexPath, WIRE_ID, true, botsRoot))
      .toEqual({ snapshot: null, mtimeMs: null });
  });
});
