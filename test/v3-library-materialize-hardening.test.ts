import { describe, expect, it, vi } from 'vitest';

// 源码结构护栏(K2)：journal 的 check→read TOCTOU 窗口没有确定性的行为 seam，
// 这里记录保存编译是否退回按路径的 readJournal(path)；实现改为 fd 读取后该计数必须为 0。
const journalCalls = vi.hoisted(() => ({ readJournal: 0 }));
vi.mock('../src/workflows/v3/journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/workflows/v3/journal.js')>();
  return {
    ...actual,
    readJournal: (...args: Parameters<typeof actual.readJournal>) => {
      journalCalls.readJournal += 1;
      return actual.readJournal(...args);
    },
  };
});
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { BotConfig } from '../src/bot-registry.js';
import type { Spec } from '../src/workflows/v3/contract.js';
import { validateDag, type V3Dag } from '../src/workflows/v3/dag.js';
import { freezeDagBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { v3RevisionDigest, v3RevisionFilePaths } from '../src/workflows/v3/dag-revision.js';
import { appendEvent } from '../src/workflows/v3/journal.js';
import {
  buildSavedWorkflowRevisionFromFlow,
  collectSavedWorkflowReusableTextWarnings,
  commitSavedWorkflowRunInPlace,
  compileDashboardSavedWorkflowFromRun,
  compileSavedWorkflowFromRun,
  materializeSavedWorkflowRun,
  replaySavedWorkflowRunCommit,
  resolveContext,
  SavedWorkflowRunReplayError,
  SavedWorkflowUnsafeLiteralError,
  savedWorkflowRunFlow,
} from '../src/workflows/v3/library-materialize.js';
import { createSavedWorkflow } from '../src/workflows/v3/library-store.js';
import {
  artifactRef,
  makeAdHocRunEnvelope,
  makeLegacyV3RunEnvelope,
  publishRunEnvelopeOnce,
  sha256Bytes,
} from '../src/workflows/v3/run-envelope.js';

const OWNER = { openId: 'ou_owner', larkAppId: 'cli_test' };
const BINDING = {
  larkAppId: 'cli_test',
  chatId: 'oc_chat',
  chatType: 'group' as const,
  rootMessageId: 'om_root',
  ownerOpenId: 'ou_owner',
};
const INITIATOR = {
  openId: 'ou_owner',
  source: 'dashboard-platform' as const,
};

function makeBot(larkAppId: string, name?: string): BotConfig {
  return {
    larkAppId,
    ...(name ? { name } : {}),
    cliId: 'claude-code',
    workingDir: '/tmp/workspace',
  } as BotConfig;
}

function fresh(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

function makeBaseFlow(runId = 'source-run', goal = 'write summary'): { dag: V3Dag; spec: Spec } {
  const dag: V3Dag = {
    schemaVersion: 2,
    runId,
    nodes: [{ id: 'work', type: 'goal', goal, depends: [], inputs: [] }],
  };
  const spec: Spec = {
    schemaVersion: 1,
    runId,
    title: '周报流程',
    requirement: 'generate weekly report',
    nodes: [{
      sketchId: 'work',
      goal,
      input_needs: [],
      expected_outputs: ['report.md'],
      acceptance: 'report exists',
      risk_gate: false,
      unknowns: [],
    }],
  };
  return { dag, spec };
}

function seedSucceededAdHocRun(
  base: string,
  runId = 'source-run',
  opts: {
    goal?: string;
    botSnapshotsRaw?: unknown;
    skipJournal?: boolean;
    skipBotSnapshots?: boolean;
  } = {},
): string {
  const runDir = join(base, runId);
  mkdirSync(runDir, { recursive: true });
  const { dag, spec } = makeBaseFlow(runId, opts.goal ?? 'write report');
  writeJson(join(runDir, 'dag.json'), dag);
  writeJson(join(runDir, 'spec.json'), spec);
  const defaultSnapshots = {
    '': { larkAppId: 'cli_test', cliId: 'claude-code', workingDir: '/source' },
  };
  if (opts.skipBotSnapshots) {
    const envelope = makeLegacyV3RunEnvelope({
      runId,
      createdAt: '2026-07-10T08:00:00.000Z',
      original: 'grill',
      basis: 'runtime_started',
      backfilledAt: '2026-07-10T08:01:00.000Z',
      chatBinding: BINDING,
      artifacts: {
        dag: artifactRef(runDir, 'dag.json'),
        spec: artifactRef(runDir, 'spec.json'),
      },
    });
    publishRunEnvelopeOnce(runDir, envelope);
  } else {
    writeJson(join(runDir, 'bots.snapshot.json'), opts.botSnapshotsRaw ?? defaultSnapshots);
    const envelope = makeAdHocRunEnvelope({
      runId,
      createdAt: '2026-07-10T08:00:00.000Z',
      authorizedAt: '2026-07-10T08:01:00.000Z',
      chatBinding: BINDING,
      artifacts: {
        dag: artifactRef(runDir, 'dag.json'),
        spec: artifactRef(runDir, 'spec.json'),
        botSnapshots: artifactRef(runDir, 'bots.snapshot.json'),
      },
    });
    publishRunEnvelopeOnce(runDir, envelope);
  }
  if (!opts.skipJournal) {
    const journal = join(runDir, 'journal.ndjson');
    appendEvent(journal, { type: 'runStarted', runId });
    appendEvent(journal, { type: 'runSucceeded' });
  }
  return runDir;
}

async function createPublishedGlobalWorkflow(root: string, mutateRevision?: (rev: ReturnType<typeof compileSavedWorkflowFromRun>['revision']) => void) {
  const sourceDir = seedSucceededAdHocRun(join(root, 'source'));
  const compiled = compileSavedWorkflowFromRun(sourceDir);
  mutateRevision?.(compiled.revision);
  return createSavedWorkflow(join(root, 'data'), {
    displayName: compiled.displayName,
    owner: OWNER,
    scope: { kind: 'global' },
    revision: compiled.revision,
    publish: true,
    workflowId: 'wf_aaaa1111bbbb2222cccc3333dddd4444',
    now: new Date('2026-07-10T09:00:00.000Z'),
  });
}

function prepareInPlaceRunDir(
  runDir: string,
  revision: Awaited<ReturnType<typeof createPublishedGlobalWorkflow>>['revision'],
  runId: string,
): { dagSha256: string; specSha256: string } {
  mkdirSync(runDir, { recursive: true });
  const { dag, spec } = savedWorkflowRunFlow(revision, runId);
  const dagBytes = `${JSON.stringify(dag, null, 2)}\n`;
  const specBytes = `${JSON.stringify(spec, null, 2)}\n`;
  writeFileSync(join(runDir, 'dag.json'), dagBytes, 'utf-8');
  writeFileSync(join(runDir, 'spec.json'), specBytes, 'utf-8');
  return {
    dagSha256: sha256Bytes(dagBytes),
    specSha256: sha256Bytes(specBytes),
  };
}

describe('V3 library materializer symlink, TOCTOU, and runId hardening', () => {
  it('refuses to overwrite an external victim file when bots.snapshot.json is a symlink', async () => {
    const root = fresh('v3-mat-symlink-write-');
    try {
      const created = await createPublishedGlobalWorkflow(root);
      const runId = 'prepared-run-001';
      const runDir = join(root, 'runs', runId);
      const expected = prepareInPlaceRunDir(runDir, created.revision, runId);
      const victimPath = join(root, 'victim.txt');
      writeFileSync(victimPath, 'KEEP-ME-UNTOUCHED\n', { mode: 0o644 });
      symlinkSync(victimPath, join(runDir, 'bots.snapshot.json'));

      expect(() => commitSavedWorkflowRunInPlace({
        runDir,
        metadata: created.metadata,
        revision: created.revision,
        rawParams: {},
        chatBinding: BINDING,
        initiator: INITIATOR,
        expected,
        bots: [makeBot('cli_test')],
      })).toThrow(/symlink|non-regular/i);

      expect(readFileSync(victimPath, 'utf-8')).toBe('KEEP-ME-UNTOUCHED\n');
      expect(statSync(victimPath).mode & 0o777).toBe(0o644);
      expect(existsSync(join(runDir, 'params.resolved.json'))).toBe(false);
      expect(existsSync(join(runDir, 'definition.snapshot.json'))).toBe(false);
      expect(existsSync(join(runDir, 'run.json'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects pre-planted symlinks at params.resolved.json, definition.snapshot.json, or dag.json before writing any artifact', async () => {
    const root = fresh('v3-mat-symlink-siblings-');
    try {
      const created = await createPublishedGlobalWorkflow(root);
      for (const targetName of ['params.resolved.json', 'definition.snapshot.json', 'run.json'] as const) {
        const runId = `prepared-${targetName.replace(/\./g, '-')}`;
        const runDir = join(root, 'runs', runId);
        const expected = prepareInPlaceRunDir(runDir, created.revision, runId);
        const victimPath = join(root, `victim-${targetName}`);
        writeFileSync(victimPath, 'ORIGINAL', 'utf-8');
        symlinkSync(victimPath, join(runDir, targetName));

        expect(() => commitSavedWorkflowRunInPlace({
          runDir,
          metadata: created.metadata,
          revision: created.revision,
          rawParams: {},
          chatBinding: BINDING,
          initiator: INITIATOR,
          expected,
          bots: [makeBot('cli_test')],
        })).toThrow(/symlink|non-regular|run\.json/i);

        expect(readFileSync(victimPath, 'utf-8')).toBe('ORIGINAL');
        expect(existsSync(join(runDir, 'bots.snapshot.json'))).toBe(false);
      }

      // Symlinked dag.json pointing to valid external dag.json must also be rejected.
      const dagLinkRunId = 'prepared-dag-symlink';
      const dagLinkRunDir = join(root, 'runs', dagLinkRunId);
      const expected = prepareInPlaceRunDir(dagLinkRunDir, created.revision, dagLinkRunId);
      const externalDag = join(root, 'external-dag.json');
      writeFileSync(externalDag, readFileSync(join(dagLinkRunDir, 'dag.json')));
      rmSync(join(dagLinkRunDir, 'dag.json'));
      symlinkSync(externalDag, join(dagLinkRunDir, 'dag.json'));

      expect(() => commitSavedWorkflowRunInPlace({
        runDir: dagLinkRunDir,
        metadata: created.metadata,
        revision: created.revision,
        rawParams: {},
        chatBinding: BINDING,
        initiator: INITIATOR,
        expected,
        bots: [makeBot('cli_test')],
      })).toThrow(/regular file/i);
      expect(existsSync(join(dagLinkRunDir, 'bots.snapshot.json'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects symlinked runDir and invalid runDir basename in commitSavedWorkflowRunInPlace and replaySavedWorkflowRunCommit', async () => {
    const root = fresh('v3-mat-rundir-guard-');
    try {
      const created = await createPublishedGlobalWorkflow(root);
      const realRunDir = join(root, 'real-target');
      const runId = 'valid-run-id';
      const expected = prepareInPlaceRunDir(realRunDir, created.revision, runId);
      const symlinkRunDir = join(root, 'runs', runId);
      mkdirSync(join(root, 'runs'), { recursive: true });
      symlinkSync(realRunDir, symlinkRunDir);

      expect(() => commitSavedWorkflowRunInPlace({
        runDir: symlinkRunDir,
        metadata: created.metadata,
        revision: created.revision,
        rawParams: {},
        chatBinding: BINDING,
        initiator: INITIATOR,
        expected,
        bots: [makeBot('cli_test')],
      })).toThrow(/real directory/i);
      expect(existsSync(join(realRunDir, 'bots.snapshot.json'))).toBe(false);

      expect(() => replaySavedWorkflowRunCommit(symlinkRunDir, {
        workflowId: created.metadata.workflowId,
        revisionId: created.revision.revisionId,
        contentHash: created.revision.contentHash,
        chatBinding: BINDING,
        initiatorOpenId: INITIATOR.openId,
      })).toThrow(SavedWorkflowRunReplayError);

      // Invalid runDir basename must fail before writing any files.
      const invalidRunDir = join(root, 'runs', 'invalid run id!');
      mkdirSync(invalidRunDir, { recursive: true });
      expect(() => commitSavedWorkflowRunInPlace({
        runDir: invalidRunDir,
        metadata: created.metadata,
        revision: created.revision,
        rawParams: {},
        chatBinding: BINDING,
        initiator: INITIATOR,
        expected,
        bots: [makeBot('cli_test')],
      })).toThrow(/invalid Saved Workflow runId/i);
      expect(existsSync(join(invalidRunDir, 'bots.snapshot.json'))).toBe(false);

      expect(() => replaySavedWorkflowRunCommit(invalidRunDir, {
        workflowId: created.metadata.workflowId,
        revisionId: created.revision.revisionId,
        contentHash: created.revision.contentHash,
        chatBinding: BINDING,
        initiatorOpenId: INITIATOR.openId,
      })).toThrow(SavedWorkflowRunReplayError);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects symlink baseDir and dangling symlink runId slot in materializeSavedWorkflowRun', async () => {
    const root = fresh('v3-mat-basedir-dangling-');
    try {
      const created = await createPublishedGlobalWorkflow(root);
      const realBase = join(root, 'real-runs');
      mkdirSync(realBase, { recursive: true });
      const linkedBase = join(root, 'linked-runs');
      symlinkSync(realBase, linkedBase);

      expect(() => materializeSavedWorkflowRun({
        metadata: created.metadata,
        revision: created.revision,
        context: { chatBinding: BINDING, initiatorOpenId: OWNER.openId },
        bots: [makeBot('cli_test')],
        baseDir: linkedBase,
        runId: 'run-under-symlink-base',
      })).toThrow(/real directory/i);
      expect(existsSync(join(realBase, 'run-under-symlink-base'))).toBe(false);

      // Dangling symlink at target runDir must be detected as occupied (not bypassed by existsSync).
      const danglingSlot = join(realBase, 'dangling-run');
      symlinkSync(join(root, 'does-not-exist-target'), danglingSlot);
      expect(existsSync(danglingSlot)).toBe(false);
      expect(lstatSync(danglingSlot).isSymbolicLink()).toBe(true);

      expect(() => materializeSavedWorkflowRun({
        metadata: created.metadata,
        revision: created.revision,
        context: { chatBinding: BINDING, initiatorOpenId: OWNER.openId },
        bots: [makeBot('cli_test')],
        baseDir: realBase,
        runId: 'dangling-run',
      })).toThrow(/v3 run already exists: dangling-run/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Prototype injection, spec bindings, and param schema enforcement', () => {
  it('rejects Object.prototype keys and unknown keys in resolveContext', () => {
    expect(resolveContext(['chatId', 'larkAppId'], { chatBinding: BINDING })).toEqual({
      chatId: 'oc_chat',
      larkAppId: 'cli_test',
    });
    for (const badKey of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf', 'notARef']) {
      expect(() => resolveContext([badKey as never], { chatBinding: BINDING })).toThrow(/unavailable|unsupported/i);
    }
  });

  it('validates specTemplate bindings and param schema during buildSavedWorkflowRevisionFromFlow', () => {
    const { dag, spec } = makeBaseFlow('run-spec-check');
    const snapshots = freezeDagBotSnapshots(dag, [makeBot('cli_test')]);

    // Malformed marker in specTemplate narrative
    expect(() => buildSavedWorkflowRevisionFromFlow({
      dag,
      spec: { ...spec, requirement: 'Read ${HOME}/.ssh/id_rsa' },
      snapshots,
    })).toThrow(/malformed\/unsupported spec marker/i);

    // Undeclared param in specTemplate
    expect(() => buildSavedWorkflowRevisionFromFlow({
      dag,
      spec: { ...spec, requirement: 'Report for ${params.undeclared}' },
      snapshots,
    })).toThrow(/undeclared parameter undeclared/i);

    // Undeclared context in specTemplate
    expect(() => buildSavedWorkflowRevisionFromFlow({
      dag,
      spec: { ...spec, title: 'Report for ${context.chatId}' },
      snapshots,
    })).toThrow(/undeclared context chatId/i);

    // Structural field marker in specTemplate (rejected by schema or spec binding guard)
    expect(() => buildSavedWorkflowRevisionFromFlow({
      dag,
      spec: {
        ...spec,
        nodes: [{ ...spec.nodes[0]!, sketchId: '${params.city}' }],
      },
      snapshots,
    }, { inputs: { city: { type: 'string' } } })).toThrow(/sketchId|not allowed in structural field/i);

    // Forbidden param name (__proto__ / constructor)
    const protoInputs = Object.create(null) as Record<string, { type: 'string' }>;
    protoInputs.__proto__ = { type: 'string' };
    expect(() => buildSavedWorkflowRevisionFromFlow({
      dag,
      spec,
      snapshots,
    }, { inputs: protoInputs })).toThrow(/非法|__proto__/);

    expect(() => buildSavedWorkflowRevisionFromFlow({
      dag,
      spec,
      snapshots,
    }, { inputs: { constructor: { type: 'string' } } })).toThrow(/非法|constructor/);

    // Sensitive parameter with plaintext default must fail closed at compile time
    expect(() => buildSavedWorkflowRevisionFromFlow({
      dag,
      spec,
      snapshots,
    }, {
      inputs: { apiToken: { type: 'string', sensitive: true, default: 'plain-secret' } },
    })).toThrow(/敏感参数|default/);
  });

  it('keeps materialize and in-place commit compatible with legacy revisions holding inert spec markers', async () => {
    const root = fresh('v3-mat-legacy-spec-');
    try {
      const created = await createPublishedGlobalWorkflow(root);
      // Historical revisions were accepted before spec binding validation was
      // added at write time; spec markers are documentation-only and never
      // interpolated, so upgrading must not make them unrunnable.
      for (const requirement of ['Leak ${HOME}/secrets', 'Report for ${params.legacy}']) {
        const legacyRevision = {
          ...created.revision,
          payload: {
            ...created.revision.payload,
            specTemplate: {
              ...created.revision.payload.specTemplate,
              requirement,
            },
          },
        };

        const runId = `legacy-materialize-${requirement.length}`;
        const materialized = materializeSavedWorkflowRun({
          metadata: created.metadata,
          revision: legacyRevision,
          context: { chatBinding: BINDING, initiatorOpenId: OWNER.openId },
          bots: [makeBot('cli_test')],
          baseDir: join(root, 'runs'),
          runId,
        });
        expect(existsSync(join(materialized.runDir, 'run.json'))).toBe(true);

        const inPlaceRunId = `legacy-commit-${requirement.length}`;
        const inPlaceDir = join(root, 'inplace', inPlaceRunId);
        const expected = prepareInPlaceRunDir(inPlaceDir, legacyRevision, inPlaceRunId);
        const envelope = commitSavedWorkflowRunInPlace({
          runDir: inPlaceDir,
          metadata: created.metadata,
          revision: legacyRevision,
          rawParams: {},
          chatBinding: BINDING,
          initiator: INITIATOR,
          expected,
          bots: [makeBot('cli_test')],
        });
        expect(envelope.source.kind).toBe('saved_definition');
        expect(existsSync(join(inPlaceDir, 'run.json'))).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Journal symlink/non-regular file defense on save compilers', () => {
  it('rejects symlinked journal.ndjson and non-regular journal entries in both compilers', () => {
    const root = fresh('v3-mat-journal-guard-');
    try {
      const fakeJournal = join(root, 'forged.ndjson');
      appendEvent(fakeJournal, { type: 'runStarted', runId: 'forged-run' });
      appendEvent(fakeJournal, { type: 'runSucceeded' });

      const runDir = seedSucceededAdHocRun(root, 'forged-run', { skipJournal: true });
      symlinkSync(fakeJournal, join(runDir, 'journal.ndjson'));

      expect(() => compileSavedWorkflowFromRun(runDir)).toThrow(/journal\.ndjson must be a regular file/);
      expect(() => compileDashboardSavedWorkflowFromRun(runDir)).toThrow(/journal\.ndjson must be a regular file/);

      // Directory masquerading as journal.ndjson
      rmSync(join(runDir, 'journal.ndjson'));
      mkdirSync(join(runDir, 'journal.ndjson'));
      expect(() => compileSavedWorkflowFromRun(runDir)).toThrow(/journal\.ndjson must be a regular file/);
      expect(() => compileDashboardSavedWorkflowFromRun(runDir)).toThrow(/journal\.ndjson must be a regular file/);

      // Missing journal still preserves the exact "source run has not started" contract
      rmSync(join(runDir, 'journal.ndjson'), { recursive: true });
      expect(() => compileSavedWorkflowFromRun(runDir)).toThrow('cannot save workflow: source run has not started');
      expect(() => compileDashboardSavedWorkflowFromRun(runDir)).toThrow('cannot save workflow: source run has not started');

      // Symlinked runDir itself is rejected
      const goodRunDir = seedSucceededAdHocRun(root, 'good-run');
      const symlinkRunDir = join(root, 'linked-run');
      symlinkSync(goodRunDir, symlinkRunDir);
      expect(() => compileSavedWorkflowFromRun(symlinkRunDir)).toThrow(/real directory/i);
      expect(() => compileDashboardSavedWorkflowFromRun(symlinkRunDir)).toThrow(/real directory/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads the journal through the verified fd and keeps corruption errors distinct from file-type errors', () => {
    const root = fresh('v3-mat-journal-corrupt-');
    try {
      const runDir = seedSucceededAdHocRun(root, 'corrupt-run', { skipJournal: true });
      writeFileSync(
        join(runDir, 'journal.ndjson'),
        `${JSON.stringify({ type: 'runStarted', runId: 'corrupt-run' })}\n{not json}\n`,
      );
      expect(() => compileSavedWorkflowFromRun(runDir)).toThrow(/v3 journal corrupted/);
      expect(() => compileDashboardSavedWorkflowFromRun(runDir)).toThrow(/v3 journal corrupted/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 源码结构护栏(K2)：check→read 的 TOCTOU 窗口没有确定性的行为 seam（同线程
  // 同步检查与读取之间无法注入替换），这里固定“日志字节必须来自已校验 fd”的调用
  // 形状——若实现退回按路径 readJournal(path) 重开，本用例必须变红。
  it('does not reopen journal.ndjson by path after validating it', () => {
    const root = fresh('v3-mat-journal-fd-read-');
    const runDir = seedSucceededAdHocRun(root, 'fd-read-run');
    journalCalls.readJournal = 0;
    try {
      compileSavedWorkflowFromRun(runDir);
      expect(journalCalls.readJournal).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Runtime-revised run botSnapshots validation', () => {
  function attachRuntimeRevision(runDir: string, runId: string, updatedGoal: string): void {
    const revPaths = v3RevisionFilePaths(runDir, 2);
    mkdirSync(join(runDir, 'dag-revisions'), { recursive: true });
    const revisedDag = {
      schemaVersion: 2,
      runId,
      nodes: [{ id: 'work', type: 'goal', goal: updatedGoal, depends: [], inputs: [] }],
    };
    const patch = {
      revision: 2,
      baseRevision: 1,
      ops: [{ op: 'updateNode', nodeId: 'work', set: { goal: updatedGoal } }],
    };
    const dagBytes = `${JSON.stringify(revisedDag, null, 2)}\n`;
    const patchBytes = `${JSON.stringify(patch, null, 2)}\n`;
    writeFileSync(revPaths.dag, dagBytes, 'utf-8');
    writeFileSync(revPaths.patch, patchBytes, 'utf-8');

    const journalPath = join(runDir, 'journal.ndjson');
    appendEvent(journalPath, { type: 'runStarted', runId });
    appendEvent(journalPath, {
      type: 'dagRevised',
      revision: 2,
      baseRevision: 1,
      sha256: v3RevisionDigest(dagBytes),
      patchSha256: v3RevisionDigest(patchBytes),
      summary: 'refine goal',
      by: OWNER.openId,
    });
    appendEvent(journalPath, { type: 'runSucceeded' });
  }

  it('fails with semantic snapshot validation error when effective.revision > 1 and bots.snapshot.json is a JSON array', () => {
    const root = fresh('v3-mat-revised-bad-snap-');
    try {
      const runId = 'revised-array-snap';
      const runDir = seedSucceededAdHocRun(root, runId, {
        botSnapshotsRaw: [],
        skipJournal: true,
      });
      attachRuntimeRevision(runDir, runId, 'write updated report');

      expect(() => compileSavedWorkflowFromRun(runDir)).toThrow(/bots\.snapshot\.json must be an object/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails with semantic missing-snapshot error (not TypeError) when effective.revision > 1 and bots.snapshot.json is absent', () => {
    const root = fresh('v3-mat-revised-missing-snap-');
    try {
      const runId = 'revised-missing-snap';
      const runDir = seedSucceededAdHocRun(root, runId, {
        skipBotSnapshots: true,
        skipJournal: true,
      });
      attachRuntimeRevision(runDir, runId, 'write updated report');

      let thrown: unknown;
      try {
        compileSavedWorkflowFromRun(runDir);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(TypeError);
      expect((thrown as Error).message).toContain('no pinned bots.snapshot.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Loop node canonicalization when loop.bot is omitted', () => {
  it('compiles a loop without loop.bot when body goals specify their own bots', () => {
    const dag = validateDag({
      schemaVersion: 2,
      runId: 'loop-save-run',
      nodes: [
        {
          id: 'refine',
          type: 'loop',
          depends: [],
          inputs: [],
          maxIterations: 2,
          body: {
            nodes: [
              { id: 'draft', type: 'goal', bot: 'writer', goal: 'draft text', depends: [], inputs: [] },
              {
                id: 'review',
                type: 'goal',
                bot: 'reviewer',
                goal: 'review draft',
                depends: ['draft'],
                inputs: [{ from: 'draft' }],
                resultSchema: {
                  type: 'object',
                  properties: { approved: { type: 'boolean' } },
                  required: ['approved'],
                },
              },
            ],
          },
          exit: { node: 'review', when: { path: 'result.approved', equals: true } },
          feedback: ['review.result'],
          output: { from: 'draft' },
        },
      ],
    });
    const spec: Spec = {
      schemaVersion: 1,
      runId: 'loop-save-run',
      title: '循环润色',
      requirement: 'draft and review in loop',
      nodes: [{
        sketchId: 'refine',
        goal: 'draft and review',
        input_needs: [],
        expected_outputs: ['draft.md'],
        acceptance: 'approved',
        risk_gate: false,
        unknowns: [],
      }],
    };
    const snapshots = freezeDagBotSnapshots(dag, [
      makeBot('cli_writer', 'writer'),
      makeBot('cli_reviewer', 'reviewer'),
    ]);
    // Confirm freezeDagBotSnapshots did not create a '' entry.
    expect(snapshots.has('')).toBe(false);

    const built = buildSavedWorkflowRevisionFromFlow({ dag, spec, snapshots });
    const loopNode = built.revision.dagTemplate.nodes[0]!;
    expect(loopNode.type).toBe('loop');
    expect(loopNode.bot).toBeUndefined();
    if (loopNode.type === 'loop') {
      expect(loopNode.body.nodes.map((n) => [n.id, n.bot])).toEqual([
        ['draft', 'cli_writer'],
        ['review', 'cli_reviewer'],
      ]);
    }
  });

  it('still fails closed when a loop without loop.bot has a body goal without bot and no default snapshot', () => {
    const dag = validateDag({
      schemaVersion: 2,
      runId: 'loop-missing-default',
      nodes: [
        {
          id: 'refine',
          type: 'loop',
          depends: [],
          inputs: [],
          maxIterations: 2,
          body: {
            nodes: [
              {
                id: 'draft',
                type: 'goal',
                goal: 'draft text',
                depends: [],
                inputs: [],
                resultSchema: {
                  type: 'object',
                  properties: { done: { type: 'boolean' } },
                  required: ['done'],
                },
              },
            ],
          },
          exit: { node: 'draft', when: { path: 'result.done', equals: true } },
        },
      ],
    });
    const spec: Spec = {
      schemaVersion: 1,
      runId: 'loop-missing-default',
      title: '循环润色',
      requirement: 'draft in loop',
      nodes: [{
        sketchId: 'refine',
        goal: 'draft',
        input_needs: [],
        expected_outputs: ['draft.md'],
        acceptance: 'done',
        risk_gate: false,
        unknowns: [],
      }],
    };
    const snapshots = new Map([
      ['writer', { larkAppId: 'cli_writer', cliId: 'claude-code' as const, workingDir: '/w' }],
    ]);
    expect(() => buildSavedWorkflowRevisionFromFlow({ dag, spec, snapshots }))
      .toThrow(/no frozen bot for selector "<default>" \(node draft\)/);
  });
});

describe('Reusable text lint hardening (cycles, depth, secrets, paths, inputs)', () => {
  it('handles cyclic objects and excessive nesting depth without RangeError', () => {
    const cyclic: Record<string, unknown> = { secret: '"api_key": "abcdef123456"' };
    cyclic.self = cyclic;
    const warnings: string[] = [];
    expect(() => collectSavedWorkflowReusableTextWarnings(cyclic, 'root', warnings)).not.toThrow();
    expect(warnings).toContain('root.secret looks like an embedded secret');

    let deep: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 80; i++) {
      deep = { next: deep };
    }
    const deepWarnings: string[] = [];
    expect(() => collectSavedWorkflowReusableTextWarnings(deep, 'deep', deepWarnings)).not.toThrow();
    expect(deepWarnings.some((w) => w.includes('exceeds maximum lint nesting depth'))).toBe(true);
  });

  it('detects quoted secrets, Bearer tokens, and assignment/backtick/file:// paths without false positives on https URLs', () => {
    const warnings: string[] = [];
    collectSavedWorkflowReusableTextWarnings({
      quotedSecret: '{"api_key": "abcdef123456"}',
      bearer: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123',
      eqPath: 'config=/Users/alice/.env',
      backtickPath: 'run `/tmp/script.sh` now',
      fileUrl: 'open file:///etc/hosts',
      httpsUrl: 'https://example.com/Users/alice/profile',
    }, 'payload', warnings);

    expect(warnings).toContain('payload.quotedSecret looks like an embedded secret');
    expect(warnings).toContain('payload.bearer looks like an embedded secret');
    expect(warnings).toContain('payload.eqPath contains an absolute machine-local path');
    expect(warnings).toContain('payload.backtickPath contains an absolute machine-local path');
    expect(warnings).toContain('payload.fileUrl contains an absolute machine-local path');
    expect(warnings.some((w) => w.startsWith('payload.httpsUrl'))).toBe(false);
  });

  it('scans inputs defaults and descriptions for secrets and machine-local paths during save compilation', () => {
    const root = fresh('v3-mat-inputs-lint-');
    try {
      const runDir = seedSucceededAdHocRun(root, 'inputs-lint-run', 'Use ${params.cfg}');
      expect(() => compileSavedWorkflowFromRun(runDir, {
        inputs: {
          cfg: {
            type: 'string',
            default: '/root/secret.txt',
            description: 'fallback "password": "supersecret99"',
          },
        },
      })).toThrow(SavedWorkflowUnsafeLiteralError);

      const compiled = compileSavedWorkflowFromRun(runDir, {
        acknowledgeUnsafeLiterals: true,
        inputs: {
          cfg: {
            type: 'string',
            default: '/root/secret.txt',
            description: 'fallback "password": "supersecret99"',
          },
        },
      });
      expect(compiled.lintWarnings).toEqual(expect.arrayContaining([
        'inputs.cfg.default contains an absolute machine-local path',
        'inputs.cfg.description looks like an embedded secret',
      ]));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
