import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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
import { lintCompiledWiki } from '../src/core/wiki/index.js';
import {
  abortBotMemoryCompile,
  addBotMemoryNote,
  BOT_MEMORY_MAX_FILE_BYTES,
  BotMemoryError,
  compileBotMemory,
  disableBotMemory,
  enableBotMemory,
  getBotMemoryCompileJobState,
  getBotMemoryOverview,
  getBotMemoryPage,
  inspectBotMemoryCompilerAvailability,
  resolveBotMemoryAnalyzer,
  saveBotMemoryPage,
  startBotMemoryScheduler,
  triggerBotMemoryCompile,
  updateBotMemorySettings,
  type BotMemoryAnalyzerFactory,
  type BotMemoryOptions,
} from '../src/services/bot-memory.js';
import { updateBotCompiledWikiConfig } from '../src/services/compiled-wiki-config-store.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { withFileLock } from '../src/utils/file-lock.js';
import {
  BOT_MEMORY_MAX_MESSAGE_CHARS,
  BOT_MEMORY_MAX_SESSION_CHARS,
  clipHeadTail,
  escapeBrokenRelativeMarkdownLinks,
  parseAndValidateMemoryCompilePlan,
  readFullTraceSessionText,
  selectMemoryCompileBatch,
  type BotMemoryCompileBatchSnapshot,
  type PendingInboxMaterial,
  type PendingTraceMaterial,
} from '../src/services/bot-memory-compiler.js';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
    }
  }
  return { Client: FakeClient };
});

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
  chatId?: string;
  chatName?: string;
  chatType?: 'group' | 'p2p';
  summary?: { signal?: string; finding?: string; problem?: string; notes?: string };
  events?: Array<Record<string, unknown>>;
  rawEventsText?: string;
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
      chatId: opts.chatId ?? 'oc_1111111111111111',
      chatType: opts.chatType ?? 'group',
      chatName: opts.chatName ?? '研发协作群',
      createdAt: `${opts.day}T10:00:00.000Z`,
      updatedAt: `${opts.day}T10:05:00.000Z`,
      closedAt: `${opts.day}T10:05:00.000Z`,
      status: 'closed',
      turnCount: 2,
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
        chatId: opts.chatId ?? 'oc_1111111111111111',
        at: `${opts.day}T10:05:00.000Z`,
        value: opts.summary,
      }),
    );
  }
  if (opts.rawEventsText !== undefined) {
    writeFileSync(join(dir, 'events.jsonl'), opts.rawEventsText);
  } else if (opts.events) {
    writeFileSync(
      join(dir, 'events.jsonl'),
      opts.events.map((e) => JSON.stringify(e)).join('\n') + '\n',
    );
  }
  return dir;
}

function extractPromptPayload(input: string): {
  existingPagesCatalog: Array<{
    path: string;
    category: string;
    title: string;
    summary: string;
    updatedAt: string;
    fullBodyIncluded?: boolean;
  }>;
  recentPagesContent: Array<{ path: string; title: string; excerpt: string; fullBodyIncluded?: boolean }>;
  pendingInboxNotes: Array<{ path: string; sourceId: string; title: string; kind: string; content: string }>;
  pendingTraces: Array<{ sessionId: string; sourceId: string; title: string; content: string }>;
} {
  const match = /<untrusted_materials>\n([\s\S]*?)\n<\/untrusted_materials>/.exec(input);
  if (!match?.[1]) throw new Error('Prompt did not contain <untrusted_materials> block');
  return JSON.parse(match[1]);
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Bot memory LLM compiler (bot-memory-compiler)', () => {
  const APP_ID = 'cli_compiler_bot_1';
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
    sandbox = mkdtempSync(join(tmpdir(), 'botmux-bot-memory-compiler-'));
    fakeHome = join(sandbox, 'home');
    configDir = join(sandbox, 'cfg');
    botsPath = join(configDir, 'bots.json');
    dataDir = join(fakeHome, '.botmux', 'data');
    stateDir = join(sandbox, 'mem-state');
    mkdirSync(join(fakeHome, '.botmux'), { recursive: true });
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

  it('reports unavailable for unsupported adapters (e.g. agy) and returns 409 compiler_unavailable without degrading to rule truncation', async () => {
    setupBots([{ larkAppId: 'cli_agy_bot', larkAppSecret: 'sec', name: 'AgyBot', cliId: 'antigravity' }]);
    const enabled = await enableBotMemory('cli_agy_bot', {}, makeOpts());
    expect(enabled.compiler.mode).toBe('bot-cli');
    expect(enabled.compiler.available).toBe(false);
    expect(enabled.compiler.unavailableReason).toBe('isolated_cli_adapter');
    expect(enabled.compiler.status).toBe('idle');

    // Add a pending note and attempt to compile without analyzerFactory
    const note = await addBotMemoryNote('cli_agy_bot', {
      title: '不能降级截断',
      body: '这条便签必须原封不动留在待整理中。',
    }, makeOpts());

    const err = await expectMemoryError(
      compileBotMemory('cli_agy_bot', makeOpts()),
      409,
      'compiler_unavailable',
    );
    expect(err.extra?.reason).toBe('isolated_cli_adapter');

    // Note must NOT be archived or converted via rule-based truncation
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);
    const after = await getBotMemoryOverview('cli_agy_bot', makeOpts());
    expect(after.stats.inboxCount).toBe(1);

    // With analyzerFactory injected, availability becomes true and resolveBotMemoryAnalyzer uses it
    const factory: BotMemoryAnalyzerFactory = () => ({
      analyze: async () => '{}',
    });
    const bot = loadBotConfigs()[0]!;
    expect(inspectBotMemoryCompilerAvailability(bot, dataDir, { analyzerFactory: factory })).toEqual({ available: true });
    const resolvedAnalyzer = resolveBotMemoryAnalyzer(bot, dataDir, () => bot, { analyzerFactory: factory });
    expect(await resolvedAnalyzer.analyze('sys', 'in', new AbortController().signal)).toBe('{}');
  });

  it('reads both summary.json and multi-turn events.jsonl, respects per-message 1200 and per-session 12000 head 60% + tail 40% budgets', () => {
    const traceRoot = join(sandbox, 'traces-full');
    const longUserMsg = `HEAD_MARKER_${'A'.repeat(1500)}_TAIL_USER`;
    const sessionDir = writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 's-full',
      larkAppId: APP_ID,
      sessionId: 'sess-full',
      summary: { signal: '发布流水线优化', finding: '改用并行构建提速 40%' },
      events: [
        {
          type: 'turn',
          conversationDelta: {
            messages: [
              { role: 'user', text: longUserMsg },
              { role: 'assistant', text: '助手回复第一轮内容。' },
            ],
          },
        },
        {
          type: 'turn_redacted',
          conversationDelta: {
            messages: [{ role: 'user', text: 'MUST_SKIP_REDACTED_TURN' }],
          },
        },
        ...Array.from({ length: 18 }, (_, i) => ({
          type: 'turn',
          conversationDelta: {
            messages: [
              { role: 'user', text: `第${i + 2}轮用户消息：${'中'.repeat(900)}` },
              { role: 'assistant', text: `第${i + 2}轮结论：${i === 17 ? 'FINAL_DECISION_SENTINEL' : '细'.repeat(900)}` },
            ],
          },
        })),
      ],
    });

    const result = readFullTraceSessionText(sessionDir, {
      sessionId: 'sess-full',
      chatId: 'oc_1111111111111111',
      larkAppId: APP_ID,
    });
    expect(result.summaryText).toContain('发布流水线优化');
    expect(result.summaryText).toContain('改用并行构建提速 40%');
    expect(result.dialogueText).not.toContain('MUST_SKIP_REDACTED_TURN');
    // Individual message truncated to <= 1200 chars
    const firstUserLine = result.dialogueText.split('\n')[0]!;
    expect(Array.from(firstUserLine).length).toBeLessThanOrEqual(BOT_MEMORY_MAX_MESSAGE_CHARS + 10);
    expect(firstUserLine).toContain('HEAD_MARKER_');
    expect(firstUserLine).not.toContain('_TAIL_USER');

    // Full session text stays within 12000 chars and preserves head 60% + marker + tail 40%
    expect(Array.from(result.fullText).length).toBeLessThanOrEqual(BOT_MEMORY_MAX_SESSION_CHARS);
    expect(result.fullText).toContain('发布流水线优化');
    expect(result.fullText).toContain('[...中间部分已省略...]');
    expect(result.fullText).toContain('FINAL_DECISION_SENTINEL');

    // Direct clipHeadTail proportion check
    const raw20k = `${'H'.repeat(10_000)}${'T'.repeat(10_000)}`;
    const clipped = clipHeadTail(raw20k, 1000);
    expect(Array.from(clipped).length).toBe(1000);
    const [headPart, tailPart] = clipped.split('\n[...中间部分已省略...]\n');
    expect(headPart!.length).toBeGreaterThan(tailPart!.length);
    expect(headPart!.length / (headPart!.length + tailPart!.length)).toBeCloseTo(0.6, 1);
  });

  it('prevents head-of-line blocking in batching and advances multi-batch runs up to 3 batches per compile', async () => {
    // Unit check: single oversized item > 40,000 chars still advances 1 item
    const hugeInbox: PendingInboxMaterial[] = [
      {
        relPath: 'inbox/huge.md',
        absPath: '/tmp/huge.md',
        stem: 'huge',
        key: 'inbox/huge.md@1',
        contentHash: 'h1',
        title: 'Huge Note',
        kind: 'topic',
        body: 'X'.repeat(55_000),
        raw: 'X'.repeat(55_000),
        promptText: 'X'.repeat(55_000),
      },
      {
        relPath: 'inbox/small.md',
        absPath: '/tmp/small.md',
        stem: 'small',
        key: 'inbox/small.md@2',
        contentHash: 'h2',
        title: 'Small Note',
        kind: 'topic',
        body: 'tiny',
        raw: 'tiny',
        promptText: 'tiny',
      },
    ];
    const batch1 = selectMemoryCompileBatch(hugeInbox, []);
    expect(batch1.batchInbox).toHaveLength(1);
    expect(batch1.batchInbox[0]!.relPath).toBe('inbox/huge.md');
    expect(Array.from(batch1.batchInbox[0]!.promptText).length).toBeLessThanOrEqual(40_000);

    // Respects max 12 inbox + 8 traces
    const manyTraces: PendingTraceMaterial[] = Array.from({ length: 15 }, (_, i) => ({
      traceKey: `s-${i}`,
      sessionId: `s-${i}`,
      title: `Session ${i}`,
      createdAt: `2026-12-19T10:${String(i).padStart(2, '0')}:00.000Z`,
      chatLabel: '群',
      promptText: `短对话内容 ${i}`,
    }));
    const traceBatch = selectMemoryCompileBatch([], manyTraces);
    expect(traceBatch.batchTraces).toHaveLength(8);

    // End-to-end multi-batch run: 26 pending traces -> max 3 batches * 8 = 24 traces processed, 2 remain for next run
    const traceRoot = join(sandbox, 'traces-multibatch');
    mkdirSync(traceRoot, { recursive: true });
    setupBots([{
      larkAppId: APP_ID,
      larkAppSecret: 'sec',
      name: 'BatchBot',
      cliId: 'codex',
      defaultOncall: { enabled: false, workingDir: '', since: 0, traceDir: traceRoot, traceScope: 'all_chats' },
    }]);
    await enableBotMemory(APP_ID, {}, makeOpts());

    for (let i = 0; i < 26; i += 1) {
      writeTraceSession({
        traceRoot,
        day: '2026-12-19',
        folder: `s-${String(i).padStart(2, '0')}`,
        larkAppId: APP_ID,
        sessionId: `sess-mb-${String(i).padStart(2, '0')}`,
        summary: { signal: `Batch Signal ${i}`, finding: `Finding ${i}` },
      });
    }

    const batchSizes: number[] = [];
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        batchSizes.push(payload.pendingTraces.length);
        const first = payload.pendingTraces[0]!;
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: `Batch Topic ${batchSizes.length}`,
            summary: `Merged ${payload.pendingTraces.length} traces`,
            body: `涵盖 ${payload.pendingTraces.map((t) => t.sessionId).join(', ')}`,
            sources: [first.sourceId],
          }],
          consumedInbox: [],
          consumedTraces: payload.pendingTraces.map((t) => t.sessionId),
          skippedTraces: [],
        });
      },
    });

    const firstRun = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory }));
    expect(batchSizes).toEqual([8, 8, 8]);
    expect(firstRun.processedTraces).toBe(24);
    expect(firstRun.overview.stats.pendingTraceCount).toBe(2);

    // Second run picks up the remaining 2 traces
    const secondRun = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory }));
    expect(secondRun.processedTraces).toBe(2);
    expect(secondRun.overview.stats.pendingTraceCount).toBe(0);

    // Partial multi-batch failure: batch 1 commits & persists; batch 2 fails -> batch 2 rolls back, batch 1 stays intact
    for (let i = 0; i < 10; i += 1) {
      writeTraceSession({
        traceRoot,
        day: '2026-12-20',
        folder: `p-${String(i).padStart(2, '0')}`,
        larkAppId: APP_ID,
        sessionId: `sess-partial-${String(i).padStart(2, '0')}`,
        summary: { signal: `Partial Signal ${i}`, finding: `Partial Finding ${i}` },
      });
    }
    let partialCalls = 0;
    const partialFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze(_sys, input) {
        partialCalls += 1;
        if (partialCalls === 2) {
          throw new Error('analyzer_timeout');
        }
        const payload = extractPromptPayload(input);
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'pattern',
            title: 'Partial Batch 1 Pattern',
            summary: 'Saved before batch 2 failure',
            body: '第一批已成功提交。',
            sources: [payload.pendingTraces[0]!.sourceId],
          }],
          consumedInbox: [],
          consumedTraces: payload.pendingTraces.map((t) => t.sessionId),
          skippedTraces: [],
        });
      },
    });
    await expectMemoryError(compileBotMemory(APP_ID, makeOpts({ analyzerFactory: partialFactory })), 504, 'analyzer_timeout');
    const afterPartial = await getBotMemoryOverview(APP_ID, makeOpts({ analyzerFactory: partialFactory }));
    expect(afterPartial.stats.pendingTraceCount).toBe(2);
    expect(afterPartial.compiler.lastError).toBe('analyzer_timeout');
    expect(afterPartial.compiler.lastResult?.processedTraces).toBe(8);
  });

  it('validates compiler JSON strictly (prototype pollution, bad targetPath, anti-wipe, empty plan, sources filtering)', () => {
    const existingBody = '这是一段很长的人工手写偏好内容。'.repeat(20);
    const snapshot: BotMemoryCompileBatchSnapshot = {
      canonicalRoot: sandbox,
      compiledAt: '2026-12-19T12:00:00.000Z',
      dateStr: '2026-12-19',
      batchInbox: [{
        relPath: 'inbox/2026-12-19-note.md',
        absPath: join(sandbox, 'inbox/2026-12-19-note.md'),
        stem: '2026-12-19-note',
        key: 'inbox/2026-12-19-note.md@abc',
        contentHash: 'abc',
        title: 'Note',
        kind: 'topic',
        body: 'Body',
        raw: 'Body',
        promptText: 'Body',
      }],
      batchTraces: [{
        traceKey: 'sess-1',
        sessionId: 'sess-1',
        title: 'Chat',
        createdAt: '2026-12-19T10:00:00.000Z',
        chatLabel: '群',
        promptText: 'Dialogue',
      }],
      inboxByRelPath: new Map(),
      inboxBySourceId: new Map(),
      traceBySessionId: new Map(),
      traceBySourceId: new Map(),
      catalog: [{
        path: 'preferences/working-style.md',
        category: 'preference',
        title: 'Working Style',
        summary: 'Pref summary',
        updatedAt: '2026-12-19T09:00:00.000Z',
      }],
      recentPages: [],
      editablePages: new Map([[
        'preferences/working-style.md',
        {
          path: 'preferences/working-style.md',
          category: 'preference',
          title: 'Working Style',
          summary: 'Pref summary',
          updatedAt: '2026-12-19T09:00:00.000Z',
          etag: 'a'.repeat(64),
          bodyChars: Array.from(existingBody).length,
          body: existingBody,
          sources: [],
        },
      ]]),
    };
    snapshot.inboxByRelPath.set(snapshot.batchInbox[0]!.relPath, snapshot.batchInbox[0]!);
    snapshot.inboxBySourceId.set(`inbox:${snapshot.batchInbox[0]!.stem}`, snapshot.batchInbox[0]!);
    snapshot.traceBySessionId.set('sess-1', snapshot.batchTraces[0]!);
    snapshot.traceBySourceId.set('trace:sess-1', snapshot.batchTraces[0]!);

    const expectInvalid = (raw: string): void => {
      expect(() => parseAndValidateMemoryCompilePlan(raw, snapshot)).toThrowError(BotMemoryError);
      try {
        parseAndValidateMemoryCompilePlan(raw, snapshot);
      } catch (err) {
        expect((err as BotMemoryError).status).toBe(502);
        expect((err as BotMemoryError).code).toBe('invalid_compiler_output');
      }
    };

    // Malformed JSON / multiple code fences / empty plan
    expectInvalid('not json at all');
    expectInvalid('```json\n{}\n```\n```json\n{}\n```');
    expectInvalid(JSON.stringify({ operations: [], consumedInbox: [], consumedTraces: [], skippedTraces: [] }));
    // Prototype pollution
    expectInvalid('{"__proto__":{"polluted":true},"operations":[],"skippedTraces":["sess-1"]}');
    expectInvalid('{"operations":[],"constructor":{},"skippedTraces":["sess-1"]}');
    // Illegal targetPath (meta / inbox / nonexistent)
    for (const badTarget of ['index.md', 'SCHEMA.md', 'log.md', 'inbox/2026-12-19-note.md', 'topics/missing.md', '../escape.md']) {
      expectInvalid(JSON.stringify({
        operations: [{ action: 'update', targetPath: badTarget, body: 'Updated content with enough length.' }],
        consumedTraces: ['sess-1'],
      }));
    }
    // Anti-wipe guard: existing >=200 chars shrunk to <20 chars
    expectInvalid(JSON.stringify({
      operations: [{ action: 'update', targetPath: 'preferences/working-style.md', body: '太短了' }],
      consumedTraces: ['sess-1'],
    }));
    // Duplicate update to same page in one batch
    expectInvalid(JSON.stringify({
      operations: [
        { action: 'update', targetPath: 'preferences/working-style.md', body: existingBody + '\n补充1' },
        { action: 'update', targetPath: 'preferences/working-style.md', body: existingBody + '\n补充2' },
      ],
      consumedTraces: ['sess-1'],
    }));

    // Valid fenced JSON with sources backfilling consumedInbox/consumedTraces and dropping unknown source IDs
    const fenced = '```json\n' + JSON.stringify({
      operations: [{
        action: 'update',
        targetPath: 'preferences/working-style.md',
        body: `${existingBody}\n\n新增偏好：回复简洁。`,
        sources: ['inbox:2026-12-19-note', 'trace:sess-1', 'trace:fake-not-in-batch'],
      }],
      consumedInbox: [],
      consumedTraces: [],
      skippedTraces: [],
    }) + '\n```';
    const plan = parseAndValidateMemoryCompilePlan(fenced, snapshot);
    expect(plan.operations).toHaveLength(1);
    expect(plan.operations[0]!.sources).toEqual(['inbox:2026-12-19-note', 'trace:sess-1']);
    expect(plan.consumedInbox).toEqual(['inbox/2026-12-19-note.md']);
    expect(plan.consumedTraces).toEqual(['sess-1']);
  });

  it('escapes only broken relative links while preserving valid internal links, external URLs, and code blocks', () => {
    const wikiDir = join(sandbox, 'link-wiki');
    mkdirSync(join(wikiDir, 'topics'), { recursive: true });
    mkdirSync(join(wikiDir, 'preferences'), { recursive: true });
    writeFileSync(join(wikiDir, 'preferences', 'working-style.md'), '# Working Style\n');

    const input = [
      '保留人名张三与 Alice，以及外部链接 [文档](https://example.com/guide?v=1) 和锚点 [标题](#sec)。',
      '保留有效内部链接 [工作偏好](../preferences/working-style.md)。',
      '转义坏链接 [不存在](../topics/missing.md) 和越界链接 [越界](../../etc/passwd)。',
      '保留行内代码 `[code](missing.md)`。',
      '```md',
      '[fenced](also-missing.md)',
      '```',
    ].join('\n');

    const out = escapeBrokenRelativeMarkdownLinks(wikiDir, 'topics/demo.md', input);
    expect(out).toContain('张三与 Alice');
    expect(out).toContain('[文档](https://example.com/guide?v=1)');
    expect(out).toContain('[标题](#sec)');
    expect(out).toContain('[工作偏好](../preferences/working-style.md)');
    expect(out).toContain('不存在 (../topics/missing.md)');
    expect(out).toContain('越界 (../../etc/passwd)');
    expect(out).toContain('`[code](missing.md)`');
    expect(out).toContain('[fenced](also-missing.md)');
  });

  it('skips low-value small talk traces cleanly without creating pages or re-processing them', async () => {
    const traceRoot = join(sandbox, 'traces-skip');
    mkdirSync(traceRoot, { recursive: true });
    setupBots([{
      larkAppId: APP_ID,
      larkAppSecret: 'sec',
      name: 'SkipBot',
      cliId: 'codex',
      defaultOncall: { enabled: false, workingDir: '', since: 0, traceDir: traceRoot, traceScope: 'all_chats' },
    }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const initialCommits = execFileSync('git', ['-C', enabled.root!, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim();

    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 's-smalltalk',
      larkAppId: APP_ID,
      sessionId: 'sess-smalltalk',
      events: [{
        type: 'turn',
        conversationDelta: {
          messages: [
            { role: 'user', text: '在吗？' },
            { role: 'assistant', text: '在的，有什么可以帮您？' },
          ],
        },
      }],
    });

    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze() {
        return JSON.stringify({
          operations: [],
          consumedInbox: [],
          consumedTraces: [],
          skippedTraces: ['sess-smalltalk'],
        });
      },
    });

    const res = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory }));
    expect(res.changed).toBe(false);
    expect(res.processedInbox).toBe(0);
    expect(res.processedTraces).toBe(0);
    expect(res.skippedTraces).toBe(1);
    expect(res.commitSha).toBeNull();
    expect(res.overview.stats.pendingTraceCount).toBe(0);
    expect(res.overview.compiler.lastResult?.skippedTraces).toBe(1);
    expect(execFileSync('git', ['-C', enabled.root!, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(initialCommits);

    // Second compile sees 0 pending traces and does not even call analyzer
    const spy = vi.fn();
    const second = await compileBotMemory(APP_ID, makeOpts({
      analyzerFactory: () => ({ analyze: spy }),
    }));
    expect(second.changed).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('releases per-wiki lock during Phase 2 model call and rejects with 409 conflict if user edits the same target page concurrently', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'LockBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());

    const targetPage = await saveBotMemoryPage(APP_ID, {
      title: '发布流程',
      category: 'topic',
      body: '初版发布流程说明。',
    }, makeOpts());
    const note = await addBotMemoryNote(APP_ID, {
      title: '发布补充',
      kind: 'topic',
      body: '补充灰度和回滚步骤。',
    }, makeOpts());

    const enteredModel = deferred<void>();
    const releaseModel = deferred<string>();
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze() {
        enteredModel.resolve();
        return await releaseModel.promise;
      },
    });

    const compilePromise = compileBotMemory(APP_ID, makeOpts({ analyzerFactory }));
    await enteredModel.promise;

    // While Phase 2 is waiting on the model, the per-wiki lock MUST be free:
    // user can edit the same page immediately without deadlocking!
    const userEdit = await saveBotMemoryPage(APP_ID, {
      path: targetPage.path,
      title: '发布流程',
      body: 'USER_MANUAL_EDIT_MUST_WIN: 必须先灰度 5% 观察 10 分钟。',
      expectedEtag: targetPage.etag,
    }, makeOpts());

    releaseModel.resolve(JSON.stringify({
      operations: [{
        action: 'update',
        targetPath: targetPage.path,
        title: '发布流程',
        body: 'MODEL_STALE_OVERWRITE: 不应覆盖用户编辑。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
      }],
      consumedInbox: [note.path],
      consumedTraces: [],
      skippedTraces: [],
    }));

    await expectMemoryError(compilePromise, 409, 'conflict');

    // User's edit stays intact and inbox note remains pending
    const finalPage = await getBotMemoryPage(APP_ID, targetPage.path, makeOpts());
    expect(finalPage.body).toContain('USER_MANUAL_EDIT_MUST_WIN');
    expect(finalPage.body).not.toContain('MODEL_STALE_OVERWRITE');
    expect(finalPage.etag).toBe(userEdit.etag);
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);

    const overview = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(overview.stats.inboxCount).toBe(1);
    expect(overview.compiler.lastError).toBe('conflict');
  });

  it('persists safe error codes on timeout/failure/invalid JSON/lint failure without leaking stderr or marking items processed', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'ErrBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, {
      title: '失败回滚测试',
      body: '保留待整理素材。',
    }, makeOpts());

    // 1. Timeout -> 504 analyzer_timeout
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({
        analyzerFactory: () => ({
          async analyze() { throw new Error('analyzer_timeout'); },
        }),
      })),
      504,
      'analyzer_timeout',
    );
    let ov = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(ov.compiler.lastError).toBe('analyzer_timeout');
    expect(ov.stats.inboxCount).toBe(1);

    // 2. Underlying error containing secret stderr -> 502 compiler_failed, NO stderr leaked into state!
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({
        analyzerFactory: () => ({
          async analyze() { throw new Error('stderr: Authorization: Bearer SECRET_LEAK_XYZ_9876543210'); },
        }),
      })),
      502,
      'compiler_failed',
    );
    ov = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(ov.compiler.lastError).toBe('compiler_failed');
    const stateFile = readdirSync(stateDir).find((f) => f.endsWith('.json'))!;
    const rawStateText = readFileSync(join(stateDir, stateFile), 'utf8');
    expect(rawStateText).not.toContain('SECRET_LEAK_XYZ_9876543210');
    expect(rawStateText).not.toContain('stderr');

    // 3. Invalid JSON -> 502 invalid_compiler_output
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({
        analyzerFactory: () => ({
          async analyze() { return 'Sorry, I cannot comply.'; },
        }),
      })),
      502,
      'invalid_compiler_output',
    );
    ov = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(ov.compiler.lastError).toBe('invalid_compiler_output');
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);

    // 4. Lint failure (external corrupted wiki file + compile) rolls back everything
    const badNotePath = join(enabled.root!, 'inbox', '2026-12-19-bad-link.md');
    writeFileSync(badNotePath, '---\ntitle: "Bad"\nsource: "ext"\nentity: "bad"\nkind: topic\ncreated: 2026-12-19\n---\n\n[broken](../topics/does-not-exist.md)\n');
    const indexBefore = readFileSync(join(enabled.root!, 'index.md'), 'utf8');
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({
        analyzerFactory: () => ({
          async analyze() {
            return JSON.stringify({
              operations: [{
                action: 'create',
                category: 'topic',
                title: 'New Page Before Lint Fail',
                body: '正常正文内容。',
                sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
              }],
              consumedInbox: [note.path, 'inbox/2026-12-19-bad-link.md'],
              consumedTraces: [],
              skippedTraces: [],
            });
          },
        }),
      })),
      409,
      'lint_failed',
    );
    expect(readFileSync(join(enabled.root!, 'index.md'), 'utf8')).toBe(indexBefore);
    expect(existsSync(join(enabled.root!, note.path))).toBe(true);
    expect(existsSync(badNotePath)).toBe(true);
    expect(existsSync(join(enabled.root!, 'topics', 'new-page-before-lint-fail.md'))).toBe(false);
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).compiler.lastError).toBe('lint_failed');
  });

  it('supports non-blocking 202 single-flight deduplication and aborts cleanly on disable or root switch without unhandled rejections', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'FlightBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const note = await addBotMemoryNote(APP_ID, {
      title: '单飞并发测试',
      body: '验证 202 非阻塞单飞与去重。',
    }, makeOpts());

    const entered = deferred<void>();
    const gate = deferred<string>();
    const analyzeSpy = vi.fn(async (_sys: string, _in: string, signal: AbortSignal) => {
      entered.resolve();
      return await new Promise<string>((resolvePromise, rejectPromise) => {
        signal.addEventListener('abort', () => rejectPromise(signal.reason ?? new Error('aborted')), { once: true });
        gate.promise.then(resolvePromise, rejectPromise);
      });
    });
    const analyzerFactory: BotMemoryAnalyzerFactory = () => ({ analyze: analyzeSpy });

    // First call (wait: false) -> started: true, alreadyRunning: false, status === 'running'
    const first = await triggerBotMemoryCompile(APP_ID, makeOpts({ analyzerFactory }), { wait: false });
    expect(first.started).toBe(true);
    if (first.started) {
      expect(first.alreadyRunning).toBe(false);
      expect(first.overview.compiler.status).toBe('running');
      expect(first.overview.compiler.startedAt).toBeTruthy();
    }
    await entered.promise;

    // Concurrent second call (wait: false) -> deduplicated with alreadyRunning: true
    const second = await triggerBotMemoryCompile(APP_ID, makeOpts({ analyzerFactory }), { wait: false });
    expect(second.started).toBe(true);
    if (second.started) {
      expect(second.alreadyRunning).toBe(true);
    }

    // Concurrent third call (wait: true) -> joins same single-flight job
    const waitPromise = triggerBotMemoryCompile(APP_ID, makeOpts({ analyzerFactory }), { wait: true });
    gate.resolve(JSON.stringify({
      operations: [{
        action: 'create',
        category: 'decision',
        title: '单飞去重结论',
        body: '同一时间只允许一个后台整理作业。',
        sources: [`inbox:${note.path.replace(/^inbox\/|\.md$/g, '')}`],
      }],
      consumedInbox: [note.path],
      consumedTraces: [],
      skippedTraces: [],
    }));

    const joined = await waitPromise;
    expect(joined.started).toBe(false);
    if (!joined.started) {
      expect(joined.changed).toBe(true);
      expect(joined.processedInbox).toBe(1);
    }
    expect(analyzeSpy).toHaveBeenCalledTimes(1);
    expect(getBotMemoryCompileJobState(APP_ID).status).toBe('idle');
    expect(lintCompiledWiki(enabled.root!).ok).toBe(true);

    // Now test abort on disableBotMemory during an in-flight compile
    await addBotMemoryNote(APP_ID, { title: '中断测试', body: '关闭记忆时应中止运行中整理。' }, makeOpts());
    const enteredAbort = deferred<void>();
    let observedAborted = false;
    const abortAnalyzerFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze(_sys, _in, signal) {
        enteredAbort.resolve();
        return await new Promise<string>((_res, rej) => {
          signal.addEventListener('abort', () => {
            observedAborted = true;
            rej(signal.reason ?? new Error('aborted'));
          }, { once: true });
        });
      },
    });

    const startedForAbort = await triggerBotMemoryCompile(APP_ID, makeOpts({ analyzerFactory: abortAnalyzerFactory }), { wait: false });
    expect(startedForAbort.started).toBe(true);
    await enteredAbort.promise;
    expect(getBotMemoryCompileJobState(APP_ID).status).toBe('running');

    const disabled = await disableBotMemory(APP_ID, makeOpts());
    expect(disabled.enabled).toBe(false);
    expect(observedAborted).toBe(true);
    expect(getBotMemoryCompileJobState(APP_ID).status).toBe('idle');
    // Let background catch settle without unhandled rejection
    await new Promise((r) => setTimeout(r, 20));

    // Also verify root switch via updateBotMemorySettings aborts an in-flight compile,
    // and scheduler skips when a compile job is already running.
    await enableBotMemory(APP_ID, {}, makeOpts());
    await addBotMemoryNote(APP_ID, { title: '切根中断测试', body: '切换目录时中止运行中整理。' }, makeOpts());
    const enteredRootAbort = deferred<void>();
    let rootSwitchAborted = false;
    const rootAbortFactory: BotMemoryAnalyzerFactory = () => ({
      async analyze(_sys, _in, signal) {
        enteredRootAbort.resolve();
        return await new Promise<string>((_res, rej) => {
          signal.addEventListener('abort', () => {
            rootSwitchAborted = true;
            rej(signal.reason ?? new Error('aborted'));
          }, { once: true });
        });
      },
    });
    const startedBeforeSwitch = await triggerBotMemoryCompile(APP_ID, makeOpts({ analyzerFactory: rootAbortFactory }), { wait: false });
    expect(startedBeforeSwitch.started).toBe(true);
    await enteredRootAbort.promise;

    // Scheduler tick while already running must skip silently without spawning a second job
    const schedDuringRun = startBotMemoryScheduler({
      getAppId: () => APP_ID,
      getDataDir: () => dataDir,
      getHomeDir: () => fakeHome,
      stateDir,
      listSessions: () => [],
      analyzerFactory: rootAbortFactory,
    });
    await schedDuringRun.tick();
    expect(getBotMemoryCompileJobState(APP_ID).status).toBe('running');

    const altWikiRoot = join(sandbox, 'alt-wiki-root');
    mkdirSync(altWikiRoot, { recursive: true });
    await updateBotMemorySettings(APP_ID, { compiledWiki: { root: altWikiRoot } }, makeOpts());
    expect(rootSwitchAborted).toBe(true);
    expect(getBotMemoryCompileJobState(APP_ID).status).toBe('idle');
    schedDuringRun.stop();
    await new Promise((r) => setTimeout(r, 20));
  });

  it('defaults autoCompile to enabled=true/60m, distinguishes system disable vs user manual disable, and scheduler silently skips unavailable bots', async () => {
    setupBots([
      { larkAppId: APP_ID, larkAppSecret: 'sec', name: 'AutoBot', cliId: 'codex' },
      { larkAppId: 'cli_agy_sched', larkAppSecret: 'sec', name: 'AgySchedBot', cliId: 'antigravity' },
    ]);

    // Default autoCompile is enabled: true, intervalMinutes: 60
    const initialOverview = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(initialOverview.autoCompile).toEqual({ enabled: true, intervalMinutes: 60 });

    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(enabled.autoCompile).toEqual({ enabled: true, intervalMinutes: 60 });

    // System disable turns off autoCompile, but re-enable restores it because user never manually disabled it
    const disabled = await disableBotMemory(APP_ID, makeOpts());
    expect(disabled.autoCompile.enabled).toBe(false);
    const reEnabled = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(reEnabled.autoCompile).toEqual({ enabled: true, intervalMinutes: 60 });

    // User manually disables autoCompile -> persists across disable + re-enable
    const userOff = await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: false, intervalMinutes: 120 } }, makeOpts());
    expect(userOff.autoCompile).toEqual({ enabled: false, intervalMinutes: 120 });
    await disableBotMemory(APP_ID, makeOpts());
    const reEnabledAfterUserOff = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(reEnabledAfterUserOff.autoCompile).toEqual({ enabled: false, intervalMinutes: 120 });

    // User manually re-enables -> clears userDisabled flag so future disable + enable restores enabled=true
    await updateBotMemorySettings(APP_ID, { autoCompile: { enabled: true, intervalMinutes: 30 } }, makeOpts());
    await disableBotMemory(APP_ID, makeOpts());
    const restored = await enableBotMemory(APP_ID, {}, makeOpts());
    expect(restored.autoCompile).toEqual({ enabled: true, intervalMinutes: 30 });

    // Scheduler silently skips when compiler is unavailable (no onCompileError, no state error)
    await enableBotMemory('cli_agy_sched', {}, makeOpts());
    await addBotMemoryNote('cli_agy_sched', { title: 'Agy Note', body: '不可用时不刷错。' }, makeOpts());
    const onError = vi.fn();
    const scheduler = startBotMemoryScheduler({
      getAppId: () => 'cli_agy_sched',
      getDataDir: () => dataDir,
      getHomeDir: () => fakeHome,
      stateDir,
      listSessions: () => [],
      onCompileError: onError,
    });
    try {
      await scheduler.tick();
      expect(onError).not.toHaveBeenCalled();
      const agyOverview = await getBotMemoryOverview('cli_agy_sched', makeOpts());
      expect(agyOverview.stats.inboxCount).toBe(1);
      expect(agyOverview.compiler.lastError).toBeNull();
    } finally {
      scheduler.stop();
    }
  });

  // ---- R1 Review Regressions (P1-01, P1-02, P1-03, P1-07, P1-08, P2-01, P2-02, P2-03, P2-06, P2-07, P2-08, P2-10) ----

  it('P1-01: preserves manual middle body on long truncated pages & non-recent catalog pages, and rejects full-body wipe after sanitization', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'LongPageBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // 1. Long page (> 2400 chars, truncated excerpt -> fullBodyIncluded=false)
    const middleRedline = 'CRITICAL_MANUAL_REDLINE_DO_NOT_DROP_9981';
    const longBody = `${'头部背景说明。'.repeat(260)}\n\n## 核心操作红线\n${middleRedline}\n\n${'尾部补充说明。'.repeat(260)}`;
    const longPage = await saveBotMemoryPage(APP_ID, {
      title: '长篇人工规范',
      category: 'preference',
      body: longBody,
    }, makeOpts());

    // 2. Create 11 additional pages so an older catalog page falls outside the 10 recentPagesContent window
    const oldCatalogPage = await saveBotMemoryPage(APP_ID, {
      title: '早期目录页',
      category: 'topic',
      body: 'EARLY_CATALOG_MANUAL_CONTENT_7742\n\n这是最早创建的项目背景。',
    }, makeOpts());
    // Set old mtime so it definitely ranks past index 10
    const oldTime = new Date('2024-01-01T00:00:00.000Z');
    utimesSync(join(wikiRoot, oldCatalogPage.path), oldTime, oldTime);

    for (let i = 1; i <= 11; i += 1) {
      await saveBotMemoryPage(APP_ID, {
        title: `近期页面-${i}`,
        category: 'topic',
        body: `近期页面 ${i} 的正文内容。`,
      }, makeOpts());
    }
    // Touch longPage to ensure it IS in recentPagesContent (but truncated -> fullBodyIncluded=false)
    const newestTime = new Date(Date.now() + 5000);
    utimesSync(join(wikiRoot, longPage.path), newestTime, newestTime);

    // 3. Also create a short fullBodyIncluded=true page (>= 200 chars, <= 2400 chars)
    const shortFullPage = await saveBotMemoryPage(APP_ID, {
      title: '完整正文短页',
      category: 'decision',
      body: '这是一段超过两百字符但小于截断阈值的完整正文，模型可以看到全文。'.repeat(8),
    }, makeOpts());
    utimesSync(join(wikiRoot, shortFullPage.path), new Date(Date.now() + 6000), new Date(Date.now() + 6000));

    await addBotMemoryNote(APP_ID, { title: '补充红线与目录页', body: '新增一条发布前必须跑 typecheck 的要求。' }, makeOpts());

    let observedLongFullIncluded: boolean | undefined;
    let observedOldFullIncluded: boolean | undefined;
    let observedShortFullIncluded: boolean | undefined;

    const appendAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(system, input) {
        expect(system).toContain('fullBodyIncluded');
        const payload = extractPromptPayload(input);
        observedLongFullIncluded = payload.existingPagesCatalog.find((p) => p.path === longPage.path)?.fullBodyIncluded;
        observedOldFullIncluded = payload.existingPagesCatalog.find((p) => p.path === oldCatalogPage.path)?.fullBodyIncluded;
        observedShortFullIncluded = payload.existingPagesCatalog.find((p) => p.path === shortFullPage.path)?.fullBodyIncluded;
        const note = payload.pendingInboxNotes[0]!;
        return JSON.stringify({
          operations: [
            {
              action: 'update',
              targetPath: longPage.path,
              title: '发布前检查补充',
              summary: '被忽略的覆盖摘要',
              body: '- 发布前必须运行 typecheck（长页新增要点）',
              sources: [note.sourceId],
            },
            {
              action: 'update',
              targetPath: oldCatalogPage.path,
              title: '目录页增量补充',
              summary: '目录页新摘要',
              body: '- 目录页新增跟进事项（不应覆盖早期内容）',
              sources: [note.sourceId],
            },
          ],
          consumedInbox: [note.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    const res = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory: appendAnalyzer }));
    expect(res.changed).toBe(true);
    expect(observedLongFullIncluded).toBe(false);
    expect(observedOldFullIncluded).toBe(false);
    expect(observedShortFullIncluded).toBe(true);

    // Long page MUST preserve the entire manual body including middle redline, and append new section
    const updatedLong = await getBotMemoryPage(APP_ID, longPage.path, makeOpts());
    expect(updatedLong.body).toContain(middleRedline);
    expect(updatedLong.body).toContain('头部背景说明');
    expect(updatedLong.body).toContain('尾部补充说明');
    expect(updatedLong.body).toMatch(/### \d{4}-\d{2}-\d{2} · 发布前检查补充/);
    expect(updatedLong.body).toContain('发布前必须运行 typecheck（长页新增要点）');

    // Catalog-only page MUST preserve original body and append new section
    const updatedOld = await getBotMemoryPage(APP_ID, oldCatalogPage.path, makeOpts());
    expect(updatedOld.body).toContain('EARLY_CATALOG_MANUAL_CONTENT_7742');
    expect(updatedOld.body).toMatch(/### \d{4}-\d{2}-\d{2} · 目录页增量补充/);
    expect(updatedOld.body).toContain('目录页新增跟进事项');

    // Full-body page where sanitized body shrinks below 20 chars MUST be rejected with 502 invalid_compiler_output
    await addBotMemoryNote(APP_ID, { title: '触发清洗缩水', body: '测试清洗后正文长度校验。' }, makeOpts());
    const shrinkAfterSanitizeAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        const note = payload.pendingInboxNotes[0]!;
        return JSON.stringify({
          operations: [
            {
              action: 'update',
              targetPath: shortFullPage.path,
              title: shortFullPage.title,
              summary: '清洗后过短',
              // Raw length > 20 chars, but after secret redaction becomes "<redacted>" (10 chars < 20)
              body: 'sk-proj-1234567890abcdefghijklmnop',
              sources: [note.sourceId],
            },
          ],
          consumedInbox: [note.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({ analyzerFactory: shrinkAfterSanitizeAnalyzer })),
      502,
      'invalid_compiler_output',
    );
    const untouchedShort = await getBotMemoryPage(APP_ID, shortFullPage.path, makeOpts());
    expect(untouchedShort.body).toBe(shortFullPage.body);
  });

  it('P1-02: aborts entire batch with 409 conflict if any snapshotted inbox note is deleted or modified during Phase 2', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'InboxConflictBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Case 1: inbox note deleted while model runs
    const note1 = await addBotMemoryNote(APP_ID, { title: '方案A', body: '以后统一使用方案 A。' }, makeOpts());
    const enteredDel = deferred<void>();
    const releaseDel = deferred<void>();
    const delAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        enteredDel.resolve();
        await releaseDel.promise;
        return JSON.stringify({
          operations: [
            {
              action: 'create',
              category: 'decision',
              title: '已撤销的方案A结论',
              summary: '方案 A',
              body: '以后统一使用方案 A。',
              sources: [payload.pendingInboxNotes[0]!.sourceId],
            },
          ],
          consumedInbox: [payload.pendingInboxNotes[0]!.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    const pagesBefore = (await getBotMemoryOverview(APP_ID, makeOpts())).stats.pageCount;
    const pDel = compileBotMemory(APP_ID, makeOpts({ analyzerFactory: delAnalyzer }));
    await enteredDel.promise;
    unlinkSync(join(wikiRoot, note1.path));
    releaseDel.resolve();
    await expectMemoryError(pDel, 409, 'conflict');
    const afterDelOverview = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(afterDelOverview.stats.pageCount).toBe(pagesBefore);

    // Case 2: inbox note modified while model runs
    const note2 = await addBotMemoryNote(APP_ID, { title: '方案B', body: '初步拟定使用方案 B。' }, makeOpts());
    const enteredMod = deferred<void>();
    const releaseMod = deferred<void>();
    const modAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        enteredMod.resolve();
        await releaseMod.promise;
        return JSON.stringify({
          operations: [
            {
              action: 'create',
              category: 'decision',
              title: '旧版方案B结论',
              summary: '旧结论',
              body: '使用方案 B。',
              sources: [payload.pendingInboxNotes[0]!.sourceId],
            },
          ],
          consumedInbox: [payload.pendingInboxNotes[0]!.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    const pMod = compileBotMemory(APP_ID, makeOpts({ analyzerFactory: modAnalyzer }));
    await enteredMod.promise;
    const note2Abs = join(wikiRoot, note2.path);
    const modifiedText = readFileSync(note2Abs, 'utf8').replace('初步拟定使用方案 B。', '方案 B 已废弃！');
    writeFileSync(note2Abs, modifiedText);
    releaseMod.resolve();
    await expectMemoryError(pMod, 409, 'conflict');

    const afterModOverview = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(afterModOverview.stats.pageCount).toBe(pagesBefore);
    expect(existsSync(note2Abs)).toBe(true);
    expect(readFileSync(note2Abs, 'utf8')).toContain('方案 B 已废弃！');
  });

  it('P1-03: prevents private or newly protected traces from being compiled when policy tightens mid-compile', async () => {
    const traceRoot = join(sandbox, 'traces-p1-03');
    mkdirSync(traceRoot, { recursive: true });
    setupBots([{
      larkAppId: APP_ID,
      larkAppSecret: 'sec',
      name: 'PrivateGuardBot',
      cliId: 'codex',
      defaultOncall: {
        enabled: false,
        workingDir: '',
        since: 0,
        traceDir: traceRoot,
        traceScope: 'all_chats',
        traceIncludePrivate: true,
      },
    }]);
    await enableBotMemory(APP_ID, {}, makeOpts());

    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 'p2p-secret-1',
      larkAppId: APP_ID,
      sessionId: 'sess-p2p-1',
      chatId: 'oc_p2p_111111111111',
      chatType: 'p2p',
      chatName: '私聊',
      events: [{ type: 'turn', conversationDelta: { messages: [{ role: 'user', text: '私聊敏感讨论内容' }] } }],
    });

    // Case A: updateBotMemorySettings({ traceIncludePrivate: false }) aborts in-flight Phase 2 immediately
    const enteredA = deferred<void>();
    let observedAbortA = false;
    const analyzerA: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, _input, signal) {
        enteredA.resolve();
        await new Promise<void>((_res, rej) => {
          signal?.addEventListener('abort', () => {
            observedAbortA = true;
            rej(new Error('aborted'));
          }, { once: true });
        });
        return '{}';
      },
    });
    const pA = compileBotMemory(APP_ID, makeOpts({ analyzerFactory: analyzerA }));
    await enteredA.promise;
    await updateBotMemorySettings(APP_ID, { traceIncludePrivate: false }, makeOpts());
    await expectMemoryError(pA, 409, 'compile_aborted');
    expect(observedAbortA).toBe(true);

    // Re-enable private to test Case B: Phase 3 lock re-verification catches silent config mutation even if model ignores AbortSignal
    await updateBotMemorySettings(APP_ID, { traceIncludePrivate: true }, makeOpts());
    const enteredB = deferred<void>();
    const releaseB = deferred<void>();
    const analyzerB: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        enteredB.resolve();
        await releaseB.promise;
        return JSON.stringify({
          operations: [
            {
              action: 'create',
              category: 'topic',
              title: '不该落盘的私聊记忆',
              summary: '私聊',
              body: '私聊敏感讨论内容',
              sources: [payload.pendingTraces[0]!.sourceId],
            },
          ],
          consumedInbox: [],
          consumedTraces: [payload.pendingTraces[0]!.sessionId],
          skippedTraces: [],
        });
      },
    });
    const pagesBeforeB = (await getBotMemoryOverview(APP_ID, makeOpts())).stats.pageCount;
    const pB = compileBotMemory(APP_ID, makeOpts({ analyzerFactory: analyzerB }));
    await enteredB.promise;
    // Simulate another code path mutating traceIncludePrivate directly without aborting the model
    getBot(APP_ID).config.defaultOncall!.traceIncludePrivate = false;
    releaseB.resolve();
    await expectMemoryError(pB, 409, 'configuration_changed');
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).stats.pageCount).toBe(pagesBeforeB);

    // Case C: session becomes protected in ProtectedResultStore during Phase 2
    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 'group-prot-1',
      larkAppId: APP_ID,
      sessionId: 'sess-prot-1',
      chatId: 'oc_grp_222222222222',
      chatType: 'group',
      chatName: '研发群',
      events: [{ type: 'turn', conversationDelta: { messages: [{ role: 'user', text: '普通群消息后被标保护' }] } }],
    });
    const enteredC = deferred<void>();
    const releaseC = deferred<void>();
    const analyzerC: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        enteredC.resolve();
        await releaseC.promise;
        return JSON.stringify({
          operations: [
            {
              action: 'create',
              category: 'topic',
              title: '受保护会话记忆',
              summary: '受保护',
              body: '不应写入',
              sources: [payload.pendingTraces[0]!.sourceId],
            },
          ],
          consumedInbox: [],
          consumedTraces: [payload.pendingTraces[0]!.sessionId],
          skippedTraces: [],
        });
      },
    });
    const pC = compileBotMemory(APP_ID, makeOpts({ analyzerFactory: analyzerC }));
    await enteredC.promise;
    const store = new ProtectedResultStore(dataDir);
    store.begin(
      {
        appId: APP_ID,
        pluginId: 'data-mcp',
        sessionId: 'sess-prot-1',
        turnId: 'om_turn_111111111111',
        ownerUnionId: 'on_owner_111111111111',
        chatId: 'oc_grp_222222222222',
      },
      'deliv-1',
      'a'.repeat(64),
    );
    releaseC.resolve();
    await expectMemoryError(pC, 409, 'configuration_changed');
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).stats.pageCount).toBe(pagesBeforeB);
  });

  it('P1-08: discovers and compiles the 501st unprocessed trace without summary.json past 500 processed directories', async () => {
    const traceRoot = join(sandbox, 'traces-501');
    mkdirSync(traceRoot, { recursive: true });
    setupBots([{
      larkAppId: APP_ID,
      larkAppSecret: 'sec',
      name: 'Scan501Bot',
      cliId: 'codex',
      defaultOncall: {
        enabled: false,
        workingDir: '',
        since: 0,
        traceDir: traceRoot,
        traceScope: 'all_chats',
      },
    }]);
    await enableBotMemory(APP_ID, {}, makeOpts());

    // Pre-populate 500 already-processed traces (in state) + 501st fresh trace with ONLY events.jsonl (no summary.json)
    const processedIds: string[] = [];
    for (let i = 1; i <= 500; i += 1) {
      const sid = `sess-old-${String(i).padStart(4, '0')}`;
      processedIds.push(sid);
      writeTraceSession({
        traceRoot,
        day: '2026-12-18',
        folder: `dir-${String(i).padStart(4, '0')}`,
        larkAppId: APP_ID,
        sessionId: sid,
        events: [{ type: 'turn', conversationDelta: { messages: [{ role: 'user', text: `old ${i}` }] } }],
      });
    }
    writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 'dir-0501',
      larkAppId: APP_ID,
      sessionId: 'sess-new-0501',
      events: [{
        type: 'turn',
        conversationDelta: {
          messages: [{ role: 'assistant', text: '第501段对话的核心结论：统一使用 bun@1.4.4 构建。' }],
        },
      }],
    });

    // Persist the 500 processed trace IDs in bot memory state
    mkdirSync(stateDir, { recursive: true });
    const stateFile = join(stateDir, `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}.json`);
    writeFileSync(stateFile, JSON.stringify({
      version: 1,
      autoCompile: { enabled: true, intervalMinutes: 60 },
      autoCompileUserDisabled: false,
      processedInbox: [],
      processedTraces: processedIds,
      lastCompiledAt: null,
      lastError: null,
      lastErrorAt: null,
      lastResult: null,
      runSeq: 0,
      lastLint: { status: 'unknown', warnings: 0, errors: 0 },
    }));

    const pre = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(pre.stats.pendingTraceCount).toBe(1);

    let seenSessionIds: string[] = [];
    const analyzer501: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        seenSessionIds = payload.pendingTraces.map((t) => t.sessionId);
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'decision',
            title: '第501段对话结论',
            summary: '统一使用 bun@1.4.4',
            body: payload.pendingTraces[0]!.content,
            sources: [payload.pendingTraces[0]!.sourceId],
          }],
          consumedInbox: [],
          consumedTraces: [payload.pendingTraces[0]!.sessionId],
          skippedTraces: [],
        });
      },
    });
    const res = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory: analyzer501 }));
    expect(seenSessionIds).toEqual(['sess-new-0501']);
    expect(res.processedTraces).toBe(1);
    expect(res.overview.stats.pendingTraceCount).toBe(0);
  });

  it('P2-01: preserves the true end-of-file conclusion past line 400 and past 512 KiB in events.jsonl', () => {
    const traceRoot = join(sandbox, 'traces-long-jsonl');

    // Case 1: 450 lines (<= 512 KiB) with final conclusion on line 450
    const events450: Array<Record<string, unknown>> = [];
    for (let i = 1; i <= 449; i += 1) {
      events450.push({
        type: 'turn',
        conversationDelta: { messages: [{ role: 'user', text: `第 ${i} 轮常规讨论` }] },
      });
    }
    events450.push({
      type: 'turn',
      conversationDelta: { messages: [{ role: 'assistant', text: 'LINE_450_FINAL_DECISION_MARKER' }] },
    });
    const dir450 = writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 'sess-450',
      larkAppId: APP_ID,
      sessionId: 'sess-450',
      events: events450,
    });
    const res450 = readFullTraceSessionText(dir450, {
      sessionId: 'sess-450',
      chatId: 'oc_1111111111111111',
      larkAppId: APP_ID,
    });
    expect(res450.fullText).toContain('第 1 轮常规讨论');
    expect(res450.fullText).toContain('LINE_450_FINAL_DECISION_MARKER');

    // Case 2: > 512 KiB file (~620 KiB) with opening context and true final conclusion at EOF
    const linesLarge: string[] = [
      JSON.stringify({ type: 'turn', conversationDelta: { messages: [{ role: 'user', text: 'OPENING_620K_CONTEXT_MARKER' }] } }),
    ];
    const filler = 'x'.repeat(1000);
    for (let i = 0; i < 600; i += 1) {
      linesLarge.push(JSON.stringify({
        type: 'turn',
        conversationDelta: { messages: [{ role: 'user', text: `mid-${i}-${filler}` }] },
      }));
    }
    linesLarge.push(JSON.stringify({
      type: 'turn',
      conversationDelta: { messages: [{ role: 'assistant', text: 'EOF_620K_FINAL_CONCLUSION_MARKER' }] },
    }));
    const rawLarge = linesLarge.join('\n') + '\n';
    expect(Buffer.byteLength(rawLarge, 'utf8')).toBeGreaterThan(512 * 1024);
    const dirLarge = writeTraceSession({
      traceRoot,
      day: '2026-12-19',
      folder: 'sess-620k',
      larkAppId: APP_ID,
      sessionId: 'sess-620k',
      rawEventsText: rawLarge,
    });
    const resLarge = readFullTraceSessionText(dirLarge, {
      sessionId: 'sess-620k',
      chatId: 'oc_1111111111111111',
      larkAppId: APP_ID,
    });
    expect(resLarge.fullText).toContain('OPENING_620K_CONTEXT_MARKER');
    expect(resLarge.fullText).toContain('EOF_620K_FINAL_CONCLUSION_MARKER');
  });

  it('P2-02 & P2-03: skips oversized inbox notes without blocking valid notes, and rejects zero-progress plans with 502', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'QueueHealthBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    // Place a 257 KiB external inbox note alongside a valid normal note
    const oversizedAbs = join(wikiRoot, 'inbox', '2026-12-19-oversized.md');
    writeFileSync(oversizedAbs, `# Oversized\n\n${'A'.repeat(BOT_MEMORY_MAX_FILE_BYTES + 2048)}\n`);
    const normalNote = await addBotMemoryNote(APP_ID, { title: '正常便签', body: '正常便签应能顺利整理入库。' }, makeOpts());

    const overview = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(overview.stats.inboxCount).toBe(1);

    // P2-03: Model returns a valid create op but ZERO valid consumed/skipped items -> MUST reject with 502 and create 0 pages
    const zeroProgressAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze() {
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: '幽灵重复页面',
            summary: '没有消费任何素材',
            body: '这不应该被写入磁盘。',
            sources: ['inbox:nonexistent-source-id'],
          }],
          consumedInbox: ['inbox/nonexistent.md'],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });
    const pagesBefore = overview.stats.pageCount;
    await expectMemoryError(
      compileBotMemory(APP_ID, makeOpts({ analyzerFactory: zeroProgressAnalyzer })),
      502,
      'invalid_compiler_output',
    );
    expect((await getBotMemoryOverview(APP_ID, makeOpts())).stats.pageCount).toBe(pagesBefore);

    // Now compile with valid plan: normal note succeeds while oversized file remains untouched on disk
    const validAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        expect(payload.pendingInboxNotes.map((n) => n.path)).toEqual([normalNote.path]);
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: '正常便签沉淀页',
            summary: '已整理',
            body: '正常便签应能顺利整理入库。',
            sources: [payload.pendingInboxNotes[0]!.sourceId],
          }],
          consumedInbox: [normalNote.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });
    const compiled = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory: validAnalyzer }));
    expect(compiled.processedInbox).toBe(1);
    expect(compiled.overview.stats.inboxCount).toBe(0);
    expect(existsSync(oversizedAbs)).toBe(true);
    expect(existsSync(join(wikiRoot, normalNote.path))).toBe(false);
  });

  it('P1-07, P2-06, P2-08: coordinates Phase 3 commit with concurrent disable/re-root/legacy config change and blocks inconsistent reads', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'CommitCoordBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
    const fakeBin = join(sandbox, 'fake-git-coord');
    mkdirSync(fakeBin, { recursive: true });
    const enteredCommitFile = join(sandbox, 'git-commit-entered');
    const releaseCommitFile = join(sandbox, 'git-commit-release');
    const failCommitFile = join(sandbox, 'git-commit-fail');
    const fakeGitScript = join(fakeBin, 'git');
    writeFileSync(
      fakeGitScript,
      [
        '#!/bin/sh',
        'is_commit=0',
        'for arg in "$@"; do',
        '  if [ "$arg" = "commit" ]; then is_commit=1; break; fi',
        'done',
        'if [ "$is_commit" = "1" ]; then',
        `  touch "${enteredCommitFile}"`,
        '  i=0',
        `  while [ ! -f "${releaseCommitFile}" ] && [ "$i" -lt 250 ]; do`,
        '    sleep 0.02',
        '    i=$((i + 1))',
        '  done',
        `  if [ -f "${failCommitFile}" ]; then`,
        '    echo "simulated git commit failure" >&2',
        '    exit 1',
        '  fi',
        'fi',
        `exec "${realGit}" "$@"`,
      ].join('\n') + '\n',
    );
    chmodSync(fakeGitScript, 0o755);

    const waitForFile = async (p: string): Promise<void> => {
      for (let i = 0; i < 200; i += 1) {
        if (existsSync(p)) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for ${p}`);
    };

    const simpleAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        const note = payload.pendingInboxNotes[0]!;
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: `沉淀-${note.title}`,
            summary: note.title,
            body: note.content,
            sources: [note.sourceId],
          }],
          consumedInbox: [note.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    // --- Part A (P2-06): While Phase 3 is inside git commit (about to fail & roll back),
    // getBotMemoryOverview MUST block on the Wiki lock and never see uncommitted/rolled-back state.
    const noteFail = await addBotMemoryNote(APP_ID, { title: '待回滚便签', body: '这次提交会失败并回滚。' }, makeOpts());
    const pagesBeforeFail = (await getBotMemoryOverview(APP_ID, makeOpts())).stats.pageCount;

    vi.stubEnv('PATH', `${fakeBin}:${process.env.PATH ?? ''}`);
    writeFileSync(failCommitFile, '1');
    const compileFailPromise = compileBotMemory(APP_ID, makeOpts({ analyzerFactory: simpleAnalyzer }));
    await waitForFile(enteredCommitFile);

    let readResolvedBeforeRelease = false;
    const overviewDuringCommit = getBotMemoryOverview(APP_ID, makeOpts()).then((ov) => {
      readResolvedBeforeRelease = !existsSync(releaseCommitFile);
      return ov;
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(readResolvedBeforeRelease).toBe(false);

    writeFileSync(releaseCommitFile, '1');
    await expectMemoryError(compileFailPromise, 500, 'git_commit_failed');
    const ovAfterFail = await overviewDuringCommit;
    expect(ovAfterFail.stats.pageCount).toBe(pagesBeforeFail);
    expect(ovAfterFail.stats.inboxCount).toBe(1);
    expect(existsSync(join(wikiRoot, noteFail.path))).toBe(true);

    // --- Part B (P1-07): During Phase 3 git commit (succeeding), concurrent disableBotMemory
    // waits for the old Wiki lock so disk, git commit, and persisted state settle consistently BEFORE unbinding.
    unlinkSync(enteredCommitFile);
    unlinkSync(releaseCommitFile);
    unlinkSync(failCommitFile);

    const compileOkPromise = compileBotMemory(APP_ID, makeOpts({ analyzerFactory: simpleAnalyzer }));
    await waitForFile(enteredCommitFile);

    let disableFinishedBeforeRelease = false;
    const disablePromise = disableBotMemory(APP_ID, makeOpts()).then((res) => {
      disableFinishedBeforeRelease = !existsSync(releaseCommitFile);
      return res;
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(disableFinishedBeforeRelease).toBe(false);

    writeFileSync(releaseCommitFile, '1');
    const [compiledOk, disabledRes] = await Promise.all([compileOkPromise, disablePromise]);
    expect(compiledOk.changed).toBe(true);
    expect(compiledOk.processedInbox).toBe(1);
    expect(compiledOk.commitSha).toBeTruthy();
    expect(disabledRes.enabled).toBe(false);
    expect(disabledRes.compiler.lastError).toBeNull();
    expect(disabledRes.compiler.lastResult?.processedInbox).toBe(1);
    expect((disabledRes.compiler.runSeq ?? 0)).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(wikiRoot, noteFail.path))).toBe(false);

    // --- Part C (P2-08): Legacy updateBotCompiledWikiConfig (PUT /api/bot-compiled-wiki) aborts in-flight Phase 2 compile
    vi.unstubAllEnvs();
    vi.stubEnv('BOTS_CONFIG', botsPath);
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(fakeHome, '.botmux', 'config.json'));
    await enableBotMemory(APP_ID, {}, makeOpts());
    await addBotMemoryNote(APP_ID, { title: '旧入口改根测试', body: '通过 updateBotCompiledWikiConfig 改根应中止整理。' }, makeOpts());

    const enteredLegacy = deferred<void>();
    let legacyAborted = false;
    const legacyAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, _input, signal) {
        enteredLegacy.resolve();
        await new Promise<void>((_res, rej) => {
          signal?.addEventListener('abort', () => {
            legacyAborted = true;
            rej(new Error('aborted'));
          }, { once: true });
        });
        return '{}';
      },
    });
    const startedLegacy = await triggerBotMemoryCompile(APP_ID, makeOpts({ analyzerFactory: legacyAnalyzer }), { wait: false });
    expect(startedLegacy.started).toBe(true);
    await enteredLegacy.promise;

    const legacyAltRoot = join(sandbox, 'legacy-alt-wiki');
    mkdirSync(legacyAltRoot, { recursive: true });
    const legacyRes = await updateBotCompiledWikiConfig(APP_ID, { root: legacyAltRoot }, {
      homeDir: fakeHome,
      dataDir,
      loadedBotsConfigPath: botsPath,
    });
    expect(legacyRes.ok).toBe(true);
    expect(legacyAborted).toBe(true);
    expect(getBotMemoryCompileJobState(APP_ID).status).toBe('idle');
    await new Promise((r) => setTimeout(r, 30));
  });

  it('P2-07: persists failure lastError & incremented runSeq BEFORE clearing active running job when state lock is contended', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'RunSeqBot', cliId: 'codex' }]);
    await enableBotMemory(APP_ID, {}, makeOpts());

    // 1. First run succeeds -> runSeq = 1, lastResult populated
    await addBotMemoryNote(APP_ID, { title: '首次成功', body: '第一轮成功内容。' }, makeOpts());
    const okAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        const note = payload.pendingInboxNotes[0]!;
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: '首次成功页',
            summary: '成功',
            body: note.content,
            sources: [note.sourceId],
          }],
          consumedInbox: [note.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });
    const first = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory: okAnalyzer }));
    expect(first.overview.compiler.runSeq).toBe(1);
    expect(first.overview.compiler.lastResult?.processedInbox).toBe(1);
    expect(first.overview.compiler.lastError).toBeNull();

    // 2. Second run fails while stateLock is temporarily held by another request
    await addBotMemoryNote(APP_ID, { title: '二次失败', body: '第二轮返回非法 JSON。' }, makeOpts());
    const enteredFail = deferred<void>();
    const releaseFail = deferred<void>();
    const badAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze() {
        enteredFail.resolve();
        await releaseFail.promise;
        return 'not-valid-json';
      },
    });

    const accepted = await triggerBotMemoryCompile(APP_ID, makeOpts({ analyzerFactory: badAnalyzer }), { wait: false });
    expect(accepted.started).toBe(true);
    await enteredFail.promise;

    // Hold the state lock file before letting the analyzer return invalid JSON
    const stateLockTarget = join(stateDir, `bot-memory-state-${createHash('sha256').update(APP_ID).digest('hex').slice(0, 16)}`);
    const stateLockAcquired = deferred<void>();
    const releaseStateLock = deferred<void>();
    const holdLock = withFileLock(stateLockTarget, async () => {
      stateLockAcquired.resolve();
      await releaseStateLock.promise;
    });
    await stateLockAcquired.promise;

    // Analyzer fails now, so persistCompileFailureSafely blocks waiting for stateLock
    releaseFail.resolve();
    await new Promise((r) => setTimeout(r, 60));

    // Poll while stateLock is still held: MUST still report running (NEVER idle + stale lastError: null!)
    const duringContention = await getBotMemoryOverview(APP_ID, makeOpts());
    expect(duringContention.compiler.status).toBe('running');

    // Release stateLock -> failure state persists first, then job transitions to idle with runSeq=2 & lastError set
    releaseStateLock.resolve();
    await holdLock;

    let settled: Awaited<ReturnType<typeof getBotMemoryOverview>> | undefined;
    for (let i = 0; i < 50; i += 1) {
      const ov = await getBotMemoryOverview(APP_ID, makeOpts());
      if (ov.compiler.status === 'idle') {
        settled = ov;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(settled).toBeDefined();
    expect(settled!.compiler.status).toBe('idle');
    expect(settled!.compiler.lastError).toBe('invalid_compiler_output');
    expect(settled!.compiler.runSeq).toBe(2);
  });

  it('P2-10: rotates oversized log.md keeping header + recent tail lines instead of silently wiping history', async () => {
    setupBots([{ larkAppId: APP_ID, larkAppSecret: 'sec', name: 'LogRotateBot', cliId: 'codex' }]);
    const enabled = await enableBotMemory(APP_ID, {}, makeOpts());
    const wikiRoot = enabled.root!;

    const logAbs = join(wikiRoot, 'log.md');
    const oldLines: string[] = ['# Wiki Change Log', '', '## 2026-12-01', ''];
    for (let i = 1; i <= 3200; i += 1) {
      oldLines.push(`- Historical log entry #${String(i).padStart(4, '0')} ${'detail '.repeat(12)}`);
    }
    oldLines.push('', '## 2026-12-18', '', '- RECENT_TAIL_LOG_ENTRY_MUST_SURVIVE_8821');
    const oversizedLog = `${oldLines.join('\n')}\n`;
    expect(Buffer.byteLength(oversizedLog, 'utf8')).toBeGreaterThan(BOT_MEMORY_MAX_FILE_BYTES);
    writeFileSync(logAbs, oversizedLog);
    execFileSync('git', ['-C', wikiRoot, 'add', 'log.md']);
    execFileSync('git', ['-C', wikiRoot, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'seed large log']);

    await addBotMemoryNote(APP_ID, { title: '日志轮转测试', body: '确认超限日志保留近期尾部记录。' }, makeOpts());
    const okAnalyzer: BotMemoryAnalyzerFactory = () => ({
      async analyze(_system, input) {
        const payload = extractPromptPayload(input);
        const note = payload.pendingInboxNotes[0]!;
        return JSON.stringify({
          operations: [{
            action: 'create',
            category: 'topic',
            title: '日志轮转测试页',
            summary: '轮转测试',
            body: note.content,
            sources: [note.sourceId],
          }],
          consumedInbox: [note.path],
          consumedTraces: [],
          skippedTraces: [],
        });
      },
    });

    const res = await compileBotMemory(APP_ID, makeOpts({ analyzerFactory: okAnalyzer }));
    expect(res.changed).toBe(true);

    const rotatedLog = readFileSync(logAbs, 'utf8');
    expect(rotatedLog.startsWith('# Wiki Change Log\n')).toBe(true);
    expect(rotatedLog).toContain('RECENT_TAIL_LOG_ENTRY_MUST_SURVIVE_8821');
    expect(rotatedLog).toContain('Compiled 1 inbox note(s)');
    expect(Buffer.byteLength(rotatedLog, 'utf8')).toBeLessThanOrEqual(BOT_MEMORY_MAX_FILE_BYTES);
    expect(lintCompiledWiki(wikiRoot, { maxFileBytes: BOT_MEMORY_MAX_FILE_BYTES }).ok).toBe(true);
  });
});
