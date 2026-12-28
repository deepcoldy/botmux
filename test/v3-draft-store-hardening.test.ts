import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  WORKFLOW_DRAFT_FILE,
  WORKFLOW_DRAFT_MAX_BYTES,
  WORKFLOW_DRAFT_MAX_MODEL_CALL_BOTS,
  WORKFLOW_DRAFT_MAX_RECORD_ENTRIES,
  WORKFLOW_DRAFT_MAX_TURNS,
  WORKFLOW_DRAFT_SCHEMA_VERSION,
  WORKFLOW_DRAFT_STALE_MS,
  WorkflowDraftRecordSchema,
  WorkflowDraftVersionConflictError,
  fileSha256,
  flowConfirmationMatchesFiles,
  isLaunchedWorkflowDraftDir,
  isWorkflowDraftDir,
  latestModelFailures,
  listWorkflowDraftDirs,
  listWorkflowDrafts,
  readWorkflowDraft,
  recentModelFailures,
  summarizeWorkflowDraft,
  templateRunFlowIntact,
  withWorkflowDraftLock,
  workflowDraftOwner,
  workflowDraftPhase,
  workflowDraftRunDir,
  writeWorkflowDraft,
  type WorkflowDraftRecord,
} from '../src/workflows/v3/draft-store.js';
import { readGrillState, type GrillState, type GrillStatus } from '../src/workflows/v3/grill-state.js';

function sha256Of(content: string | Buffer): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

function makeDraft(overrides: Partial<WorkflowDraftRecord> = {}): WorkflowDraftRecord {
  const now = '2026-11-06T01:00:00.000Z';
  return {
    schemaVersion: WORKFLOW_DRAFT_SCHEMA_VERSION,
    runId: 'draft-261106-010000-000-abcdef01',
    orchestratorAppId: 'cli_orchestrator_a',
    initiator: { openId: 'ou_initiator_1', source: 'dashboard-local' },
    goal: '默认草稿目标',
    createdAt: now,
    updatedAt: now,
    version: 1,
    clarify: { state: 'active', turns: [] },
    ...overrides,
  };
}

function makeGrill(runDir: string, overrides: Partial<GrillState> = {}): GrillState {
  const now = '2026-11-06T01:00:00.000Z';
  return {
    schemaVersion: 1,
    runId: 'draft-261106-010000-000-abcdef01',
    goal: '默认草稿目标',
    status: 'grilling',
    createdAt: now,
    updatedAt: now,
    specPath: join(runDir, 'spec.md'),
    specJsonPath: join(runDir, 'spec.json'),
    ...overrides,
  };
}

function seedDraftDir(
  baseDir: string,
  runId: string,
  draftOverrides: Partial<WorkflowDraftRecord> = {},
  grillOverrides: Partial<GrillState> = {},
): { runDir: string; draft: WorkflowDraftRecord; grill: GrillState } {
  const runDir = join(baseDir, runId);
  mkdirSync(runDir, { recursive: true });
  const draft = makeDraft({ runId, ...draftOverrides });
  const grill = makeGrill(runDir, { runId, ...grillOverrides });
  writeFileSync(join(runDir, 'grill.state.json'), `${JSON.stringify(grill, null, 2)}\n`);
  writeWorkflowDraft(runDir, draft);
  return { runDir, draft, grill };
}

let tmpRoot: string;
let baseDir: string;
let outsideDir: string;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), 'v3-draft-store-hardening-'));
  baseDir = join(tmpRoot, 'v3-runs');
  outsideDir = join(tmpRoot, 'outside');
  mkdirSync(baseDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

describe('软链与路径逃逸防护', () => {
  it('writeWorkflowDraft 拒绝覆写指向目录外哨兵文件的 draft.json 软链', () => {
    const runId = 'draft-sym-target-12345678';
    const runDir = join(baseDir, runId);
    mkdirSync(runDir, { recursive: true });
    const sentinel = join(outsideDir, 'sentinel.txt');
    writeFileSync(sentinel, 'SENTINEL_UNTOUCHED\n');
    symlinkSync(sentinel, join(runDir, WORKFLOW_DRAFT_FILE));

    expect(() => writeWorkflowDraft(runDir, makeDraft({ runId }))).toThrow();
    expect(readFileSync(sentinel, 'utf-8')).toBe('SENTINEL_UNTOUCHED\n');
  });

  it('writeWorkflowDraft 拒绝悬空软链且不在目录外创建文件', () => {
    const runId = 'draft-dangling-12345678';
    const runDir = join(baseDir, runId);
    mkdirSync(runDir, { recursive: true });
    const outsideTarget = join(outsideDir, 'should-not-exist.json');
    symlinkSync(outsideTarget, join(runDir, WORKFLOW_DRAFT_FILE));

    expect(() => writeWorkflowDraft(runDir, makeDraft({ runId }))).toThrow();
    expect(() => readFileSync(outsideTarget)).toThrow();
  });

  it('writeWorkflowDraft 与 withWorkflowDraftLock 拒绝软链 runDir 与非常规 draft.json', () => {
    const runId = 'draft-sym-dir-12345678';
    const realOutsideRun = join(outsideDir, 'real-dir');
    mkdirSync(realOutsideRun, { recursive: true });
    const linkedRunDir = join(baseDir, runId);
    symlinkSync(realOutsideRun, linkedRunDir);

    expect(() => writeWorkflowDraft(linkedRunDir, makeDraft({ runId }))).toThrow();
    expect(() => withWorkflowDraftLock(linkedRunDir, runId, () => 'nope')).toThrow();
    expect(() => readFileSync(join(realOutsideRun, WORKFLOW_DRAFT_FILE))).toThrow();

    // draft.json 是目录而非普通文件时同样拒绝
    const badFileRun = join(baseDir, 'draft-dir-as-file-12345678');
    mkdirSync(join(badFileRun, WORKFLOW_DRAFT_FILE), { recursive: true });
    expect(() => writeWorkflowDraft(badFileRun, makeDraft({ runId: 'draft-dir-as-file-12345678' }))).toThrow();
  });

  it('workflowDraftRunDir、workflowDraftOwner 与 readWorkflowDraft 拒绝软链目录与软链 draft.json', () => {
    const runId = 'draft-forged-12345678';
    const forgedDir = join(outsideDir, 'forged-draft');
    mkdirSync(forgedDir, { recursive: true });
    const forgedDraft = makeDraft({ runId, orchestratorAppId: 'cli_attacker' });
    writeFileSync(join(forgedDir, WORKFLOW_DRAFT_FILE), JSON.stringify(forgedDraft));
    writeFileSync(join(forgedDir, 'grill.state.json'), JSON.stringify(makeGrill(forgedDir, { runId })));

    const symRunDir = join(baseDir, runId);
    symlinkSync(forgedDir, symRunDir);

    expect(workflowDraftRunDir(baseDir, runId)).toBeUndefined();
    expect(workflowDraftOwner(baseDir, runId)).toBeUndefined();
    expect(readWorkflowDraft(symRunDir)).toBeUndefined();
    expect(isWorkflowDraftDir(symRunDir)).toBe(false);
    expect(isLaunchedWorkflowDraftDir(symRunDir)).toBe(false);
    expect(listWorkflowDrafts(baseDir)).toEqual([]);
    expect(listWorkflowDraftDirs(baseDir, { launched: true })).toEqual([]);

    // 普通目录下但 draft.json 本身是软链指向外部合法草稿
    const runId2 = 'draft-sym-file-12345678';
    const realRunDir = join(baseDir, runId2);
    mkdirSync(realRunDir, { recursive: true });
    symlinkSync(join(forgedDir, WORKFLOW_DRAFT_FILE), join(realRunDir, WORKFLOW_DRAFT_FILE));
    writeFileSync(join(realRunDir, 'grill.state.json'), JSON.stringify(makeGrill(realRunDir, { runId: runId2 })));

    expect(readWorkflowDraft(realRunDir)).toBeUndefined();
    expect(isWorkflowDraftDir(realRunDir)).toBe(false);
    expect(workflowDraftOwner(baseDir, runId2)).toBeUndefined();

    // 路径遍历 runId 被拒绝
    expect(workflowDraftRunDir(baseDir, '../outside')).toBeUndefined();
    expect(workflowDraftRunDir(baseDir, 'a/b')).toBeUndefined();
    // 不存在但格式合法的 runId 仍可返回用于新建目录
    expect(workflowDraftRunDir(baseDir, 'draft-fresh-12345678')).toBe(join(baseDir, 'draft-fresh-12345678'));
  });

  it('isWorkflowDraftDir 对 journal.ndjson / run.json 悬空软链 fail-closed', () => {
    const { runDir } = seedDraftDir(baseDir, 'draft-dangling-markers-12345678');
    expect(isWorkflowDraftDir(runDir)).toBe(true);

    // 悬空的 run.json 软链在未 launch 的草稿上必须按“已存在”处理 -> 非草稿
    symlinkSync(join(outsideDir, 'missing-run.json'), join(runDir, 'run.json'));
    expect(isWorkflowDraftDir(runDir)).toBe(false);

    // 移除 run.json 软链，换成悬空的 journal.ndjson 软链 -> 同样 fail-closed
    rmSync(join(runDir, 'run.json'));
    expect(isWorkflowDraftDir(runDir)).toBe(true);
    symlinkSync(join(outsideDir, 'missing-journal.ndjson'), join(runDir, 'journal.ndjson'));
    expect(isWorkflowDraftDir(runDir)).toBe(false);
  });
});

describe('fileSha256、specTitle 与确认摘要路径边界防护', () => {
  it('fileSha256 拒绝软链、跨目录文件、超限文件与 FIFO/目录，合法常规文件返回正确哈希', () => {
    const runDir = join(baseDir, 'draft-hash-12345678');
    mkdirSync(runDir, { recursive: true });
    const insideFile = join(runDir, 'spec.json');
    const content = '{"title":"安全草稿"}\n';
    writeFileSync(insideFile, content);

    expect(fileSha256(insideFile)).toBe(sha256Of(content));
    expect(fileSha256(insideFile, { baseDir: runDir })).toBe(sha256Of(content));
    expect(fileSha256(insideFile, { baseDir: runDir, maxBytes: 4 })).toBeUndefined();

    // Hashing streams fixed-size chunks; callers without an explicit size bound
    // must still hash trusted artifacts larger than the old 16 MiB whole-read cap.
    const largeContent = Buffer.alloc(17 * 1024 * 1024, 0x61);
    const largeFile = join(runDir, 'large.json');
    writeFileSync(largeFile, largeContent);
    expect(fileSha256(largeFile)).toBe(sha256Of(largeContent));
    expect(fileSha256(largeFile, { baseDir: runDir })).toBe(sha256Of(largeContent));

    expect(fileSha256(runDir)).toBeUndefined();

    // 指向目录外文件的软链被 O_NOFOLLOW 拒绝
    const outsideFile = join(outsideDir, 'secret.json');
    writeFileSync(outsideFile, '{"title":"TOP_SECRET"}');
    const symInside = join(runDir, 'linked.json');
    symlinkSync(outsideFile, symInside);
    expect(fileSha256(symInside)).toBeUndefined();
    expect(fileSha256(symInside, { baseDir: runDir })).toBeUndefined();

    // 目录外常规文件传入 baseDir 时被拒绝
    expect(fileSha256(outsideFile, { baseDir: runDir })).toBeUndefined();

    // 中间子目录为软链指向外部目录，即使最终文件是常规文件也必须被 realpath 拦截
    const symSub = join(runDir, 'sub');
    symlinkSync(outsideDir, symSub);
    expect(fileSha256(join(symSub, 'secret.json'), { baseDir: runDir })).toBeUndefined();

    // POSIX FIFO（命名管道）绝不阻塞且返回 undefined
    if (process.platform !== 'win32') {
      const fifoPath = join(runDir, 'blocking.fifo');
      const res = spawnSync('mkfifo', [fifoPath]);
      if (res.status === 0) {
        expect(fileSha256(fifoPath, { baseDir: runDir })).toBeUndefined();
      }
    }
  });

  it('summarizeWorkflowDraft 与确认摘要校验拒绝逃逸 runDir 的 specJsonPath / dagPath', () => {
    const outsideSpec = join(outsideDir, 'outside-spec.json');
    const outsideDag = join(outsideDir, 'outside-dag.json');
    const specContent = JSON.stringify({ title: 'LEAKED_EXTERNAL_TITLE' });
    const dagContent = JSON.stringify({ nodes: [] });
    writeFileSync(outsideSpec, specContent);
    writeFileSync(outsideDag, dagContent);

    const runId = 'draft-escape-paths-12345678';
    const runDir = join(baseDir, runId);
    mkdirSync(runDir, { recursive: true });
    const specSha = sha256Of(specContent);
    const dagSha = sha256Of(dagContent);

    const draft = makeDraft({
      runId,
      goal: '仅应展示自身目标',
      flowRevision: 1,
      flowConfirmation: {
        confirmedByOpenId: 'ou_initiator_1',
        confirmedAt: '2026-11-06T01:00:00.000Z',
        flowSummary: {
          version: 1,
          nodes: [],
          unplacedAssignees: [],
          sideEffects: [],
          gateDigest: sha256Of('gates'),
        },
        flowSummarySha256: sha256Of('summary'),
        dagSha256: dagSha,
        specSha256: specSha,
        flowRevision: 1,
      },
    });
    const escapedGrill = makeGrill(runDir, {
      runId,
      status: 'dag_ready',
      specJsonPath: outsideSpec,
      dagPath: outsideDag,
    });
    writeFileSync(join(runDir, 'grill.state.json'), JSON.stringify(escapedGrill));
    writeWorkflowDraft(runDir, draft);

    // 不得泄露外部 title，且确认摘要不得判为有效
    const summary = summarizeWorkflowDraft(runDir, new Date('2026-11-06T02:00:00.000Z'));
    expect(summary).toBeDefined();
    expect(summary!.title).toBe('仅应展示自身目标');
    expect(summary!.phase).toBe('dag_ready');
    expect(flowConfirmationMatchesFiles(escapedGrill, draft, runDir)).toBe(false);

    // 模板草稿同样受 runDir 约束
    const tplDraft = makeDraft({
      runId,
      template: {
        workflowId: `wf_${'a'.repeat(32)}`,
        revisionId: `rev_${'b'.repeat(64)}`,
        contentHash: sha256Of('tpl'),
        humanVersion: 1,
        displayName: '模板A',
        ownerOpenId: 'ou_owner_1',
        params: {},
        hasInputs: false,
        dagSha256: dagSha,
        specSha256: specSha,
        preparedAt: '2026-11-06T01:00:00.000Z',
      },
    });
    expect(templateRunFlowIntact(escapedGrill, tplDraft, runDir)).toBe(false);

    // 换成 runDir 内部常规文件后，title 正常读取且确认摘要校验通过
    const realSpec = join(runDir, 'spec.json');
    const realDag = join(runDir, 'dag.json');
    writeFileSync(realSpec, specContent);
    writeFileSync(realDag, dagContent);
    const localGrill = makeGrill(runDir, {
      runId,
      status: 'dag_ready',
      specJsonPath: realSpec,
      dagPath: realDag,
    });
    writeFileSync(join(runDir, 'grill.state.json'), JSON.stringify(localGrill));
    expect(flowConfirmationMatchesFiles(localGrill, draft, runDir)).toBe(true);
    expect(templateRunFlowIntact(localGrill, tplDraft, runDir)).toBe(true);
    const validSummary = summarizeWorkflowDraft(runDir, new Date('2026-11-06T02:00:00.000Z'));
    expect(validSummary!.title).toBe('LEAKED_EXTERNAL_TITLE');
    expect(validSummary!.phase).toBe('flow_confirmed');
  });
});

describe('CAS 版本单调性与跨草稿覆写保护', () => {
  it('始终拒绝版本回退并保留磁盘高版本', () => {
    const runId = 'draft-cas-regress-12345678';
    const runDir = join(baseDir, runId);
    mkdirSync(runDir, { recursive: true });

    writeWorkflowDraft(runDir, makeDraft({ runId, version: 3, goal: 'v3 最新版本' }));

    let caught: unknown;
    try {
      writeWorkflowDraft(runDir, makeDraft({ runId, version: 2, goal: 'v2 过期快照' }));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WorkflowDraftVersionConflictError);
    expect((caught as WorkflowDraftVersionConflictError).runId).toBe(runId);
    expect((caught as WorkflowDraftVersionConflictError).actualVersion).toBe(3);
    expect(readWorkflowDraft(runDir)?.version).toBe(3);
    expect(readWorkflowDraft(runDir)?.goal).toBe('v3 最新版本');

    // 未传 expectedVersion 时，同版本就地修补保持向后兼容
    writeWorkflowDraft(runDir, makeDraft({ runId, version: 3, goal: 'v3 同版本补丁' }));
    expect(readWorkflowDraft(runDir)?.goal).toBe('v3 同版本补丁');
  });

  it('expectedVersion 严格执行 CAS（0 仅允许新建，>0 要求精确匹配且版本递增）', () => {
    const runId = 'draft-cas-strict-12345678';
    const runDir = join(baseDir, runId);
    mkdirSync(runDir, { recursive: true });

    // 目标尚不存在时 expectedVersion > 0 失败
    expect(() => writeWorkflowDraft(runDir, makeDraft({ runId, version: 2 }), { expectedVersion: 1 }))
      .toThrow(WorkflowDraftVersionConflictError);

    // expectedVersion: 0 新建成功
    writeWorkflowDraft(runDir, makeDraft({ runId, version: 1, goal: 'v1' }), { expectedVersion: 0 });
    expect(readWorkflowDraft(runDir)?.version).toBe(1);

    // 已存在时再次以 expectedVersion: 0 写入失败
    expect(() => writeWorkflowDraft(runDir, makeDraft({ runId, version: 1, goal: 'dup' }), { expectedVersion: 0 }))
      .toThrow(WorkflowDraftVersionConflictError);

    // 匹配 expectedVersion: 1 且递增到 2 -> 成功
    writeWorkflowDraft(runDir, makeDraft({ runId, version: 2, goal: 'v2' }), { expectedVersion: 1 });
    expect(readWorkflowDraft(runDir)?.version).toBe(2);

    // 相同版本（不递增）在显式 CAS 下失败
    expect(() => writeWorkflowDraft(runDir, makeDraft({ runId, version: 2, goal: 'same' }), { expectedVersion: 2 }))
      .toThrow(WorkflowDraftVersionConflictError);

    // 过期 expectedVersion: 1 发起 CAS 失败且保留磁盘 v2
    let err: unknown;
    try {
      writeWorkflowDraft(runDir, makeDraft({ runId, version: 3, goal: 'stale-cas' }), { expectedVersion: 1 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(WorkflowDraftVersionConflictError);
    expect((err as WorkflowDraftVersionConflictError).expectedVersion).toBe(1);
    expect((err as WorkflowDraftVersionConflictError).actualVersion).toBe(2);
    expect(readWorkflowDraft(runDir)?.version).toBe(2);
    expect(readWorkflowDraft(runDir)?.goal).toBe('v2');
  });

  it('拒绝跨草稿 runId 覆写与非法 runId', () => {
    const runDir = join(baseDir, 'draft-owner-a-12345678');
    mkdirSync(runDir, { recursive: true });
    writeWorkflowDraft(runDir, makeDraft({ runId: 'draft-owner-a-12345678', version: 1 }));

    expect(() => writeWorkflowDraft(runDir, makeDraft({ runId: 'draft-owner-b-12345678', version: 2 }))).toThrow();
    expect(readWorkflowDraft(runDir)?.runId).toBe('draft-owner-a-12345678');

    expect(() => writeWorkflowDraft(runDir, makeDraft({ runId: '../escape', version: 2 }))).toThrow();
  });
});

describe('超大草稿隔离与字典原型键/数量上限防护', () => {
  it('单个超大 draft.json 返回 undefined 并被隔离，不影响兄弟正常草稿', () => {
    const healthy = seedDraftDir(baseDir, 'draft-healthy-12345678', { goal: '健康草稿' });
    const hugeRunId = 'draft-oversized-12345678';
    const hugeDir = join(baseDir, hugeRunId);
    mkdirSync(hugeDir, { recursive: true });
    writeFileSync(join(hugeDir, 'grill.state.json'), JSON.stringify(makeGrill(hugeDir, { runId: hugeRunId })));
    const hugeDraftPath = join(hugeDir, WORKFLOW_DRAFT_FILE);
    writeFileSync(hugeDraftPath, '{}');
    truncateSync(hugeDraftPath, WORKFLOW_DRAFT_MAX_BYTES + 4096);

    expect(readWorkflowDraft(hugeDir)).toBeUndefined();
    const listed = listWorkflowDrafts(baseDir, new Date('2026-11-06T02:00:00.000Z'));
    expect(listed.map((d) => d.runId)).toEqual([healthy.draft.runId]);
  });

  it('UTF-8 多字节长文本按字节上限保留，不把字符上限误当成字节上限', () => {
    const runId = 'draft-cjk-bytes-12345678';
    const runDir = join(baseDir, runId);
    mkdirSync(runDir, { recursive: true });
    const at = '2026-11-06T01:00:00.000Z';
    const draft = makeDraft({
      runId,
      clarify: {
        state: 'active',
        turns: Array.from({ length: WORKFLOW_DRAFT_MAX_TURNS }, () => ({
          role: 'user' as const,
          text: '报'.repeat(30_000),
          at,
        })),
      },
    });

    expect(Buffer.byteLength(JSON.stringify(draft, null, 2))).toBeGreaterThan(16 * 1024 * 1024);
    writeWorkflowDraft(runDir, draft);

    const read = readWorkflowDraft(runDir);
    expect(read?.clarify.turns).toHaveLength(WORKFLOW_DRAFT_MAX_TURNS);
    expect(read?.clarify.turns[0]?.text).toHaveLength(30_000);
  });

  it('modelCalls 保留数量/保留键限制，节点字典则安全保留 201 项与合法保留键', () => {
    const tooManyModelCalls: Record<string, { okAt: string }> = {};
    for (let i = 0; i <= WORKFLOW_DRAFT_MAX_MODEL_CALL_BOTS; i++) {
      tooManyModelCalls[`cli_bot_${i}`] = { okAt: '2026-11-06T01:00:00.000Z' };
    }
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ modelCalls: tooManyModelCalls })).success).toBe(false);

    // 恰好等于上限允许通过
    delete tooManyModelCalls[`cli_bot_${WORKFLOW_DRAFT_MAX_MODEL_CALL_BOTS}`];
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ modelCalls: tooManyModelCalls })).success).toBe(true);

    // 节点数不再被一个 DAG 本身没有的独立计数上限截断；总字节上限仍在。
    const manyNodeBots: Record<string, { larkAppId: string; at: string }> = {};
    for (let i = 0; i <= WORKFLOW_DRAFT_MAX_RECORD_ENTRIES; i++) {
      manyNodeBots[`node_${i}`] = { larkAppId: 'cli_a', at: '2026-11-06T01:00:00.000Z' };
    }
    const manyParsed = WorkflowDraftRecordSchema.safeParse(makeDraft({ nodeBots: manyNodeBots }));
    expect(manyParsed.success).toBe(true);
    expect(Object.keys(manyParsed.success ? manyParsed.data.nodeBots ?? {} : {})).toHaveLength(WORKFLOW_DRAFT_MAX_RECORD_ENTRIES + 1);

    // 原始键值对数组不是字典；不能被 entries 预处理反向洗成合法记录。
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({
      nodeBots: [['node_0', { larkAppId: 'cli_a', at: '2026-11-06T01:00:00.000Z' }]],
    } as any)).success).toBe(false);
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({
      modelCalls: [['cli_bot_0', { okAt: '2026-11-06T01:00:00.000Z' }]],
    } as any)).success).toBe(false);

    // 非节点字典继续拒绝保留键。节点字典从 JSON 保真恢复这些合法 ID，
    // 且使用 null prototype，动态读不会落到 Object.prototype。
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const jsonWithBadModelCall = JSON.parse(
        JSON.stringify(makeDraft()).replace(
          /\}$/,
          `,"modelCalls":{"${key}":{"okAt":"2026-11-06T01:00:00.000Z"}}}`,
        ),
      );
      expect(WorkflowDraftRecordSchema.safeParse(jsonWithBadModelCall).success).toBe(false);

      const jsonWithNodeBot = JSON.parse(
        JSON.stringify(makeDraft()).replace(
          /\}$/,
          `,"nodeBots":{"${key}":{"larkAppId":"cli_a","at":"2026-11-06T01:00:00.000Z"}}}`,
        ),
      );
      const parsed = WorkflowDraftRecordSchema.safeParse(jsonWithNodeBot);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(Object.hasOwn(parsed.data.nodeBots ?? {}, key)).toBe(true);
        expect(Object.getPrototypeOf(parsed.data.nodeBots)).toBeNull();
        expect(parsed.data.nodeBots?.[key]?.larkAppId).toBe('cli_a');
      }
    }
  });
});

describe('损坏 grill.state.json 隔离与 recentModelFailures runId 绑定', () => {
  it('隔离 status 为 constructor 或缺少字段的损坏 grill.state.json，不污染列表', () => {
    const healthy = seedDraftDir(baseDir, 'draft-good-grill-12345678', { goal: '正常草稿' });

    const protoRunId = 'draft-corrupt-proto-12345678';
    const protoDir = join(baseDir, protoRunId);
    mkdirSync(protoDir, { recursive: true });
    writeWorkflowDraft(protoDir, makeDraft({ runId: protoRunId }));
    writeFileSync(join(protoDir, 'grill.state.json'), JSON.stringify({
      runId: protoRunId,
      status: 'constructor',
      updatedAt: '2026-11-06T01:00:00.000Z',
      specJsonPath: join(protoDir, 'spec.json'),
    }));

    const missingUpdatedRunId = 'draft-corrupt-missing-12345678';
    const missingDir = join(baseDir, missingUpdatedRunId);
    mkdirSync(missingDir, { recursive: true });
    writeWorkflowDraft(missingDir, makeDraft({ runId: missingUpdatedRunId }));
    writeFileSync(join(missingDir, 'grill.state.json'), JSON.stringify({
      runId: missingUpdatedRunId,
      status: 'grilling',
    }));

    expect(summarizeWorkflowDraft(protoDir)).toBeUndefined();
    expect(summarizeWorkflowDraft(missingDir)).toBeUndefined();
    expect(listWorkflowDrafts(baseDir, new Date('2026-11-06T02:00:00.000Z')).map((d) => d.runId))
      .toEqual([healthy.draft.runId]);

    // workflowDraftPhase 本身也不得泄漏原型链属性
    expect(() => workflowDraftPhase(
      { status: 'constructor' as GrillStatus },
      makeDraft(),
    )).toThrow();
  });

  it('兼容列出既有的大 grill.state.json，不因 2 MiB 上限隐藏旧草稿', () => {
    const { runDir, draft } = seedDraftDir(baseDir, 'draft-legacy-large-grill-12345678', { goal: '旧草稿仍可见' });
    const grill = makeGrill(runDir, {
      runId: draft.runId,
      problems: [`legacy:${'x'.repeat(2 * 1024 * 1024 + 10)}`],
    });
    writeFileSync(join(runDir, 'grill.state.json'), JSON.stringify(grill));

    expect(readGrillState(runDir)?.status).toBe('grilling');
    expect(summarizeWorkflowDraft(runDir)).toMatchObject({
      runId: grill.runId,
      goal: '旧草稿仍可见',
      phase: 'clarifying',
    });
    expect(listWorkflowDrafts(baseDir).map((draft) => draft.runId)).toEqual([grill.runId]);
  });

  it('旧 grill 兼容读取仍有绝对上限，超大 problems 与尾随空白均被隔离', () => {
    const { runDir, draft } = seedDraftDir(baseDir, 'draft-legacy-grill-ceiling-12345678');
    const grill = makeGrill(runDir, { runId: draft.runId });
    const legacyInputs = [
      JSON.stringify({ ...grill, problems: ['x'.repeat(17 * 1024 * 1024)] }),
      `${JSON.stringify(grill)}${' '.repeat(17 * 1024 * 1024)}`,
    ];
    for (const content of legacyInputs) {
      writeFileSync(join(runDir, 'grill.state.json'), content);
      expect(summarizeWorkflowDraft(runDir)).toBeUndefined();
      expect(listWorkflowDrafts(baseDir)).toEqual([]);
    }
  });

  it('recentModelFailures 忽略目录名与 draft.runId 不匹配的错放草稿', () => {
    const validRunId = 'draft-valid-fail-12345678';
    seedDraftDir(baseDir, validRunId, {
      modelCalls: {
        cli_real: {
          failure: {
            category: 'quota',
            step: 'clarify_turn',
            larkAppId: 'cli_real',
            at: '2026-11-06T01:00:00.000Z',
          },
        },
      },
    });

    const mismatchedDir = join(baseDir, 'draft-dir-name-12345678');
    mkdirSync(mismatchedDir, { recursive: true });
    writeWorkflowDraft(mismatchedDir, makeDraft({
      runId: 'draft-other-id-87654321',
      modelCalls: {
        cli_spoofed: {
          failure: {
            category: 'permission',
            step: 'architect',
            larkAppId: 'cli_spoofed',
            at: '2026-11-06T02:00:00.000Z',
          },
        },
      },
    }));
    writeFileSync(join(mismatchedDir, 'grill.state.json'), JSON.stringify(
      makeGrill(mismatchedDir, { runId: 'draft-dir-name-12345678' }),
    ));

    const failures = recentModelFailures(baseDir);
    expect(failures.has('cli_real')).toBe(true);
    expect(failures.has('cli_spoofed')).toBe(false);
  });
});

describe('严格 ISO-8601 校验与历元毫秒时间戳比较', () => {
  it('Schema 拒绝非 ISO-8601 字符串，接受 Z / 毫秒 / 时区偏移格式', () => {
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ updatedAt: 'not-a-date' })).success).toBe(false);
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ updatedAt: 'zzz' })).success).toBe(false);
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ updatedAt: '2026-13-45T99:99:99Z' })).success).toBe(false);
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ updatedAt: 'Nov 6, 2026' })).success).toBe(false);
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ updatedAt: '2026-11-06' })).success).toBe(false);
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ updatedAt: '2026-11-06T01:00:00Z' })).success).toBe(true);
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ updatedAt: '2026-11-06T01:00:00.500Z' })).success).toBe(true);
    expect(WorkflowDraftRecordSchema.safeParse(makeDraft({ updatedAt: '2026-11-06T10:00:00+08:00' })).success).toBe(true);
  });

  it('latestModelFailures 按真实历元毫秒比较（避免秒级 Z > 毫秒 .500Z 与 +08:00 字典序误清零）', () => {
    const out = latestModelFailures([
      {
        modelCalls: {
          // 故障在 01:00:00.500Z，成功在更早的 01:00:00Z（ASCII 'Z' > '.'，旧字典序会误删故障）
          bot_frac: {
            okAt: '2026-11-06T01:00:00Z',
            failure: {
              category: 'quota',
              step: 'clarify_turn',
              larkAppId: 'bot_frac',
              at: '2026-11-06T01:00:00.500Z',
            },
          },
          // 故障在 03:00:00Z，成功在 10:00:00+08:00 (= 02:00:00Z，更早，旧字典序会误删故障）
          bot_tz: {
            okAt: '2026-11-06T10:00:00+08:00',
            failure: {
              category: 'unreachable',
              step: 'architect',
              larkAppId: 'bot_tz',
              at: '2026-11-06T03:00:00Z',
            },
          },
          // 故障在 01:00:00Z，成功在更晚的 01:00:00.500Z -> 必须清零
          bot_recovered: {
            okAt: '2026-11-06T01:00:00.500Z',
            failure: {
              category: 'permission',
              step: 'clarify_turn',
              larkAppId: 'bot_recovered',
              at: '2026-11-06T01:00:00Z',
            },
          },
          // 不可解析的 okAt 不得误清零真实故障
          bot_bad_ok: {
            okAt: 'zzz',
            failure: {
              category: 'quota',
              step: 'clarify_turn',
              larkAppId: 'bot_bad_ok',
              at: '2026-11-06T01:00:00.000Z',
            },
          },
        },
      },
    ]);

    expect(out.get('bot_frac')?.at).toBe('2026-11-06T01:00:00.500Z');
    expect(out.get('bot_tz')?.at).toBe('2026-11-06T03:00:00Z');
    expect(out.has('bot_recovered')).toBe(false);
    expect(out.get('bot_bad_ok')?.at).toBe('2026-11-06T01:00:00.000Z');
  });

  it('summarizeWorkflowDraft 与 listWorkflowDrafts 按历元毫秒取较新时间、排序并计算 stale', () => {
    // draft_a: updatedAt = 10:00:00+08:00 (= 02:00:00Z)
    seedDraftDir(
      baseDir,
      'draft-sort-a-12345678',
      { updatedAt: '2026-11-06T10:00:00+08:00' },
      { updatedAt: '2026-11-06T01:00:00Z' },
    );
    // draft_b: draft.updatedAt = 03:00:00.500Z vs grill.updatedAt = 03:00:00Z -> 应选 03:00:00.500Z（最新）
    seedDraftDir(
      baseDir,
      'draft-sort-b-12345678',
      { updatedAt: '2026-11-06T03:00:00.500Z' },
      { updatedAt: '2026-11-06T03:00:00Z' },
    );
    // draft_c: 同 draft_a 的 02:00:00Z（验证等时间戳按 runId 稳定次序）
    seedDraftDir(
      baseDir,
      'draft-sort-c-12345678',
      { updatedAt: '2026-11-06T02:00:00.000Z' },
      { updatedAt: '2026-11-06T02:00:00.000Z' },
    );

    const now = new Date(Date.parse('2026-11-06T02:00:00.000Z') + WORKFLOW_DRAFT_STALE_MS);
    const listed = listWorkflowDrafts(baseDir, now);
    expect(listed.map((d) => d.runId)).toEqual([
      'draft-sort-b-12345678',
      'draft-sort-a-12345678',
      'draft-sort-c-12345678',
    ]);
    expect(listed[0]!.updatedAt).toBe('2026-11-06T03:00:00.500Z');
    expect(listed[0]!.stale).toBe(false);
    expect(listed[1]!.stale).toBe(true);
    expect(listed[2]!.stale).toBe(true);
  });
});
