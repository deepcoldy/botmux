import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { fsyncRegularFileSync } from '../src/utils/fs-durability.js';
import { v3FlowSummarySha256, type V3FlowSummary } from '../src/workflows/v3/flow-summary.js';
import {
  RunEnvelopeConflictError,
  RunEnvelopeIntegrityError,
  V3_RUN_ENVELOPE_FILE,
  artifactRef,
  loadAuthorizedV3Run,
  makeAdHocRunEnvelope,
  makeSavedDefinitionRunEnvelope,
  publishRunEnvelopeOnce,
  readRunEnvelope,
  serializeRunEnvelope,
  type V3AdHocRunEnvelope,
  type V3FlowConfirmation,
  type V3RunEnvelope,
} from '../src/workflows/v3/run-envelope.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

const CREATED_AT = '2026-11-05T08:00:00.000Z';
const AUTHORIZED_AT = '2026-11-05T08:01:00.000Z';
const CONFIRMED_AT = '2026-11-05T08:00:30.000Z';
const FLOW_CONFIRMED_AT = '2026-11-05T08:00:20.000Z';
const WORKFLOW_ID = 'wf_11111111111111111111111111111111';
const REVISION_ID = `rev_${'a'.repeat(64)}`;
const OWNER_OPEN_ID = 'ou_owner_hardening';

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function freshBase(prefix = 'v3-envelope-harden-'): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(base);
  return base;
}

function freshRun(runId = 'run-harden-001'): { base: string; runDir: string; runId: string } {
  const base = freshBase();
  const runDir = join(base, runId);
  mkdirSync(runDir, { recursive: true });
  return { base, runDir, runId };
}

function makeDag(runId: string) {
  return {
    runId,
    nodes: [
      { id: 'work', type: 'goal', goal: 'complete task', depends: [], inputs: [] },
    ],
  };
}

function makeSpec(runId: string) {
  return {
    schemaVersion: 1,
    runId,
    title: 'Hardening test flow',
    requirement: 'verify run envelope security boundaries',
    nodes: [
      {
        sketchId: 'work',
        goal: 'complete task',
        input_needs: [],
        expected_outputs: ['report'],
        acceptance: 'report exists',
        risk_gate: false,
        unknowns: [],
      },
    ],
  };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

function seedAdHocArtifacts(runDir: string, runId: string): V3AdHocRunEnvelope['artifacts'] {
  writeJson(join(runDir, 'dag.json'), makeDag(runId));
  writeJson(join(runDir, 'spec.json'), makeSpec(runId));
  writeJson(join(runDir, 'bots.snapshot.json'), {
    '': { larkAppId: 'cli_test', cliId: 'codex', workingDir: '/work' },
  });
  return {
    dag: artifactRef(runDir, 'dag.json'),
    spec: artifactRef(runDir, 'spec.json'),
    botSnapshots: artifactRef(runDir, 'bots.snapshot.json'),
  };
}

function buildAdHocEnvelope(runDir: string, runId: string): V3AdHocRunEnvelope {
  return makeAdHocRunEnvelope({
    runId,
    createdAt: CREATED_AT,
    authorizedAt: AUTHORIZED_AT,
    authorizedByOpenId: OWNER_OPEN_ID,
    chatBinding: {
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      ownerOpenId: OWNER_OPEN_ID,
    },
    artifacts: seedAdHocArtifacts(runDir, runId),
  });
}

function validFlowSummary(): V3FlowSummary {
  return {
    version: 1,
    nodes: [{ nodeId: 'work', larkAppId: 'cli_test', cli: 'codex' }],
    unplacedAssignees: [],
    sideEffects: [],
    gateDigest: `sha256:${'b'.repeat(64)}`,
  };
}

function validFlowConfirmation(): V3FlowConfirmation {
  const flowSummary = validFlowSummary();
  return {
    confirmedByOpenId: OWNER_OPEN_ID,
    confirmedAt: CONFIRMED_AT,
    flowSummary,
    flowSummarySha256: v3FlowSummarySha256(flowSummary),
  };
}

function seedSavedDefinitionRun(opts: {
  runId?: string;
  definitionSnapshotRaw?: string;
  definitionSnapshotObj?: unknown;
  flowConfirmation?: V3FlowConfirmation;
}): { base: string; runDir: string; runId: string } {
  const { base, runDir, runId } = freshRun(opts.runId ?? 'saved-harden-001');
  const ordinary = seedAdHocArtifacts(runDir, runId);
  writeJson(join(runDir, 'params.resolved.json'), { params: {}, context: {} });
  if (opts.definitionSnapshotRaw !== undefined) {
    writeFileSync(join(runDir, 'definition.snapshot.json'), opts.definitionSnapshotRaw, 'utf-8');
  } else {
    writeJson(join(runDir, 'definition.snapshot.json'), opts.definitionSnapshotObj);
  }
  const envelope = makeSavedDefinitionRunEnvelope({
    runId,
    workflowId: WORKFLOW_ID,
    revisionId: REVISION_ID,
    humanVersion: 1,
    createdAt: CREATED_AT,
    authorizedAt: AUTHORIZED_AT,
    ...(opts.flowConfirmation ? { flowConfirmation: opts.flowConfirmation } : {}),
    artifacts: {
      ...ordinary,
      resolvedParams: artifactRef(runDir, 'params.resolved.json'),
      definitionSnapshot: artifactRef(runDir, 'definition.snapshot.json'),
    },
  });
  publishRunEnvelopeOnce(runDir, envelope);
  return { base, runDir, runId };
}

function runInlineSubprocess(code: string): string {
  const { command, prefixArgs } = tsRunnerPrefix();
  return execFileSync(command, [...prefixArgs, '-e', code], {
    timeout: 10_000,
    encoding: 'utf-8',
  });
}

describe('v3 run envelope hardening — runDir symlink & directory boundary', () => {
  it('rejects a symlinked runDir (with and without trailing slash) during read and load', () => {
    const base = freshBase();
    const runId = 'run-symlink-target';
    const externalDir = join(base, 'external', runId);
    mkdirSync(externalDir, { recursive: true });
    const envelope = buildAdHocEnvelope(externalDir, runId);
    publishRunEnvelopeOnce(externalDir, envelope);

    const linkedRunDir = join(base, runId);
    symlinkSync(externalDir, linkedRunDir);

    for (const candidate of [linkedRunDir, `${linkedRunDir}/`, `${linkedRunDir}///`]) {
      const read = readRunEnvelope(candidate, runId);
      expect(read.kind).toBe('invalid');
      if (read.kind === 'invalid') {
        expect(read.problems.join(' ')).toMatch(/symbolic link/i);
      }

      expect(() => loadAuthorizedV3Run(candidate, { expectedRunId: runId })).toThrowError(
        expect.objectContaining({
          name: 'RunEnvelopeIntegrityError',
          code: 'envelope_invalid',
        }),
      );
    }
  });

  it('treats a dangling symlink runDir (with and without trailing slash) as invalid, never missing', () => {
    const base = freshBase();
    const danglingRunDir = join(base, 'run-dangling-dir');
    symlinkSync(join(base, 'nonexistent-target'), danglingRunDir);

    for (const candidate of [danglingRunDir, `${danglingRunDir}/`]) {
      const read = readRunEnvelope(candidate);
      expect(read.kind).toBe('invalid');
      if (read.kind === 'invalid') {
        expect(read.problems.join(' ')).toMatch(/symbolic link/i);
      }
      expect(() => loadAuthorizedV3Run(candidate)).toThrowError(
        expect.objectContaining({
          name: 'RunEnvelopeIntegrityError',
          code: 'envelope_invalid',
        }),
      );
    }
  });

  it('rejects non-directory and NUL-byte runDir paths as invalid while keeping missing runDir as missing', () => {
    const base = freshBase();
    const absentRunDir = join(base, 'run-never-created');
    expect(readRunEnvelope(absentRunDir)).toMatchObject({ kind: 'missing' });

    const regularFileAsRunDir = join(base, 'run-file-not-dir');
    writeFileSync(regularFileAsRunDir, 'not a dir\n', 'utf-8');
    const fileRead = readRunEnvelope(regularFileAsRunDir);
    expect(fileRead.kind).toBe('invalid');
    if (fileRead.kind === 'invalid') {
      expect(fileRead.problems.join(' ')).toMatch(/real directory/i);
    }

    const nulRead = readRunEnvelope(`${base}/run-nul\0bad`);
    expect(nulRead.kind).toBe('invalid');
    if (nulRead.kind === 'invalid') {
      expect(nulRead.problems.join(' ')).toMatch(/NUL/i);
    }
  });

  it('refuses to publish through a symlinked, dangling, non-directory, or NUL runDir with zero external writes', () => {
    const base = freshBase();
    const runId = 'run-publish-escape';
    const seedDir = join(base, 'seed', runId);
    mkdirSync(seedDir, { recursive: true });
    const envelope = buildAdHocEnvelope(seedDir, runId);

    const externalTarget = join(base, 'external-writable');
    mkdirSync(externalTarget, { recursive: true });
    const symlinkRunDir = join(base, runId);
    symlinkSync(externalTarget, symlinkRunDir);

    expect(() => publishRunEnvelopeOnce(symlinkRunDir, envelope)).toThrow(RunEnvelopeConflictError);
    expect(() => publishRunEnvelopeOnce(`${symlinkRunDir}/`, envelope)).toThrow(RunEnvelopeConflictError);
    expect(readdirSync(externalTarget)).toEqual([]);

    const danglingRunDir = join(base, 'dangling-pub');
    symlinkSync(join(base, 'does-not-exist'), danglingRunDir);
    const danglingEnv = { ...envelope, runId: 'dangling-pub' };
    expect(() => publishRunEnvelopeOnce(danglingRunDir, danglingEnv)).toThrow(RunEnvelopeConflictError);

    const fileRunDir = join(base, 'file-pub');
    writeFileSync(fileRunDir, 'file', 'utf-8');
    const fileEnv = { ...envelope, runId: 'file-pub' };
    expect(() => publishRunEnvelopeOnce(fileRunDir, fileEnv)).toThrow(RunEnvelopeConflictError);

    expect(() => publishRunEnvelopeOnce(`${base}/bad\0dir`, envelope)).toThrow(RunEnvelopeConflictError);
  });

  it('classifies non-ENOENT artifact path errors (symlink runDir, ENOTDIR, ELOOP) as artifact_not_regular_file', () => {
    const base = freshBase();
    const runId = 'run-artifact-err';
    const realDir = join(base, 'real', runId);
    mkdirSync(realDir, { recursive: true });
    seedAdHocArtifacts(realDir, runId);

    const symlinkDir = join(base, 'link-dir');
    symlinkSync(realDir, symlinkDir);
    expect(() => artifactRef(symlinkDir, 'dag.json')).toThrowError(
      expect.objectContaining({
        name: 'RunEnvelopeIntegrityError',
        code: 'artifact_not_regular_file',
        artifact: 'dag.json',
      }),
    );

    // ENOTDIR: parent component is a regular file.
    const parentFile = join(base, 'parent-is-file');
    writeFileSync(parentFile, 'x', 'utf-8');
    expect(() => artifactRef(join(parentFile, 'child'), 'dag.json')).toThrowError(
      expect.objectContaining({
        name: 'RunEnvelopeIntegrityError',
        code: 'artifact_not_regular_file',
        artifact: 'dag.json',
      }),
    );

    // Non-ENOENT on artifact itself: ELOOP via circular symlink chain inside runDir.
    const loopDir = join(base, 'loop-run');
    mkdirSync(loopDir, { recursive: true });
    symlinkSync(join(loopDir, 'loop-b'), join(loopDir, 'loop-a'));
    symlinkSync(join(loopDir, 'loop-a'), join(loopDir, 'loop-b'));
    // lstat on a symlink itself reports isSymbolicLink() -> artifact_not_regular_file.
    symlinkSync(join(loopDir, 'loop-a'), join(loopDir, 'dag.json'));
    expect(() => artifactRef(loopDir, 'dag.json')).toThrowError(
      expect.objectContaining({
        name: 'RunEnvelopeIntegrityError',
        code: 'artifact_not_regular_file',
        artifact: 'dag.json',
      }),
    );
  });
});

describe('v3 run envelope hardening — bounded reads & OOM protection', () => {
  it('fails closed without allocating oversized buffers for a sparse run.json exceeding the byte cap', () => {
    const { runDir } = freshRun('run-sparse-envelope');
    const envelopePath = join(runDir, V3_RUN_ENVELOPE_FILE);
    writeFileSync(envelopePath, '');
    // 5 MiB sparse file > 4 MiB envelope limit.
    truncateSync(envelopePath, 5 * 1024 * 1024);

    const read = readRunEnvelope(runDir);
    expect(read.kind).toBe('invalid');
    if (read.kind === 'invalid') {
      expect(read.problems.join(' ')).toMatch(/exceeds maximum allowed size/i);
    }

    expect(() => loadAuthorizedV3Run(runDir)).toThrowError(
      expect.objectContaining({
        name: 'RunEnvelopeIntegrityError',
        code: 'envelope_invalid',
      }),
    );
  });

  it('fails closed without OOM for a sparse artifact exceeding the artifact byte cap', () => {
    const { runDir, runId } = freshRun('run-sparse-artifact');
    const envelope = buildAdHocEnvelope(runDir, runId);
    publishRunEnvelopeOnce(runDir, envelope);

    const dagPath = join(runDir, 'dag.json');
    writeFileSync(dagPath, '');
    // 33 MiB sparse file > 32 MiB artifact limit.
    truncateSync(dagPath, 33 * 1024 * 1024);

    expect(() => artifactRef(runDir, 'dag.json')).toThrowError(
      expect.objectContaining({
        name: 'RunEnvelopeIntegrityError',
        code: 'artifact_invalid_content',
        artifact: 'dag.json',
      }),
    );
    expect(() => loadAuthorizedV3Run(runDir)).toThrowError(
      expect.objectContaining({
        name: 'RunEnvelopeIntegrityError',
        code: 'artifact_invalid_content',
        artifact: 'dag.json',
      }),
    );
  });

  it('reads and verifies multi-chunk regular artifacts faithfully across 64 KiB read boundaries', () => {
    const { runDir, runId } = freshRun('run-multi-chunk');
    const largeGoal = 'x'.repeat(200_000); // > 3 * 64 KiB chunks
    writeJson(join(runDir, 'dag.json'), {
      runId,
      nodes: [{ id: 'work', type: 'goal', goal: largeGoal, depends: [], inputs: [] }],
    });
    writeJson(join(runDir, 'spec.json'), makeSpec(runId));
    writeJson(join(runDir, 'bots.snapshot.json'), {
      '': { larkAppId: 'cli_test', cliId: 'codex', workingDir: '/work' },
    });
    const envelope = makeAdHocRunEnvelope({
      runId,
      createdAt: CREATED_AT,
      authorizedAt: AUTHORIZED_AT,
      artifacts: {
        dag: artifactRef(runDir, 'dag.json'),
        spec: artifactRef(runDir, 'spec.json'),
        botSnapshots: artifactRef(runDir, 'bots.snapshot.json'),
      },
    });
    publishRunEnvelopeOnce(runDir, envelope);
    const loaded = loadAuthorizedV3Run(runDir);
    expect(loaded.dag.nodes[0]).toMatchObject({ id: 'work', goal: largeGoal });
    expect(loaded.bytes.dag.equals(readFileSync(join(runDir, 'dag.json')))).toBe(true);
  });
});

describe('v3 run envelope hardening — prototype-safe & depth-bounded canonicalize', () => {
  it('preserves own __proto__ keys without mutating Object.prototype and detects __proto__ tampering', () => {
    const rawA = JSON.parse('{"a":1,"__proto__":{"polluted":true,"v":1}}') as unknown as V3RunEnvelope;
    const rawB = JSON.parse('{"a":1,"__proto__":{"polluted":true,"v":2}}') as unknown as V3RunEnvelope;
    const rawWithoutProto = JSON.parse('{"a":1}') as unknown as V3RunEnvelope;

    const serA = serializeRunEnvelope(rawA);
    const serB = serializeRunEnvelope(rawB);
    const serNoProto = serializeRunEnvelope(rawWithoutProto);

    // Must never pollute Object.prototype.
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    // Own "__proto__" key must be retained and compared rather than silently dropped.
    expect(serA).toContain('"__proto__"');
    expect(serA).not.toBe(serNoProto);
    expect(serA).not.toBe(serB);
  });

  it('rejects excessively nested structures with a controlled error rather than uncaught RangeError', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 500; i++) {
      deep = { nested: deep };
    }

    let thrown: unknown;
    try {
      serializeRunEnvelope(deep as unknown as V3RunEnvelope);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(RangeError);
    expect((thrown as Error).message).toMatch(/nesting depth/i);

    const { runDir } = seedSavedDefinitionRun({
      runId: 'saved-deep-500',
      definitionSnapshotObj: {
        schemaVersion: 1,
        workflowId: WORKFLOW_ID,
        revisionId: REVISION_ID,
        humanVersion: 1,
        definition: {
          extra: deep,
        },
      },
    });

    let loadThrown: unknown;
    try {
      loadAuthorizedV3Run(runDir);
    } catch (err) {
      loadThrown = err;
    }
    expect(loadThrown).toBeInstanceOf(RunEnvelopeIntegrityError);
    expect(loadThrown).not.toBeInstanceOf(RangeError);
    expect(loadThrown).toMatchObject({
      code: 'artifact_invalid_content',
      artifact: 'definition.snapshot.json',
    });
  });
});

describe('v3 run envelope hardening — saved_definition provenance fail-closed validation', () => {
  it('loads valid saved_definition snapshots with dashboard_draft confirmation (including flowConfirmedAt) and dashboard_run', () => {
    const confirmation = validFlowConfirmation();
    const draftRun = seedSavedDefinitionRun({
      runId: 'saved-valid-draft',
      flowConfirmation: confirmation,
      definitionSnapshotObj: {
        schemaVersion: 1,
        workflowId: WORKFLOW_ID,
        revisionId: REVISION_ID,
        humanVersion: 1,
        definition: {
          provenance: {
            kind: 'dashboard_draft',
            draftRunId: 'draft-001',
            confirmation: {
              ...confirmation,
              flowConfirmedAt: FLOW_CONFIRMED_AT,
            },
          },
        },
      },
    });
    const loadedDraft = loadAuthorizedV3Run(draftRun.runDir);
    expect((loadedDraft.envelope.authorization as { flowConfirmation?: V3FlowConfirmation }).flowConfirmation)
      .toEqual(confirmation);

    const runProvenance = seedSavedDefinitionRun({
      runId: 'saved-valid-run-prov',
      definitionSnapshotObj: {
        schemaVersion: 1,
        workflowId: WORKFLOW_ID,
        revisionId: REVISION_ID,
        humanVersion: 1,
        definition: {
          provenance: {
            kind: 'dashboard_run',
            runId: 'source-run-001',
            runtimeRevisions: 0,
            botChanges: [],
          },
        },
      },
    });
    expect(loadAuthorizedV3Run(runProvenance.runDir).envelope.source.kind).toBe('saved_definition');
  });

  it.each<[string, unknown]>([
    ['dashboard_draft with confirmation: null', { provenance: { kind: 'dashboard_draft', confirmation: null } }],
    ['dashboard_draft with missing confirmation', { provenance: { kind: 'dashboard_draft' } }],
    ['dashboard_draft with confirmation: false', { provenance: { kind: 'dashboard_draft', confirmation: false } }],
    ['dashboard_draft with confirmation array', { provenance: { kind: 'dashboard_draft', confirmation: [] } }],
    ['dashboard_draft missing confirmedByOpenId', {
      provenance: {
        kind: 'dashboard_draft',
        confirmation: {
          confirmedAt: CONFIRMED_AT,
          flowSummary: validFlowSummary(),
          flowSummarySha256: v3FlowSummarySha256(validFlowSummary()),
        },
      },
    }],
    ['dashboard_draft with unknown extra key in confirmation', {
      provenance: {
        kind: 'dashboard_draft',
        confirmation: {
          ...validFlowConfirmation(),
          injectedExtra: 'unexpected',
        },
      },
    }],
    ['dashboard_draft with mismatched flowSummarySha256', {
      provenance: {
        kind: 'dashboard_draft',
        confirmation: {
          ...validFlowConfirmation(),
          flowSummarySha256: `sha256:${'f'.repeat(64)}`,
        },
      },
    }],
    ['definition is null', null],
    ['definition is an array', []],
    ['definition is a primitive string', 'invalid'],
    ['provenance is null', { provenance: null }],
    ['provenance is an array', { provenance: [] }],
    ['provenance has unknown kind', { provenance: { kind: 'forged_source' } }],
  ])('fails closed when definition.snapshot.json has %s', (_label, malformedDefinition) => {
    const { runDir } = seedSavedDefinitionRun({
      runId: 'saved-malformed-prov',
      definitionSnapshotObj: {
        schemaVersion: 1,
        workflowId: WORKFLOW_ID,
        revisionId: REVISION_ID,
        humanVersion: 1,
        definition: malformedDefinition,
      },
    });

    expect(() => loadAuthorizedV3Run(runDir)).toThrowError(
      expect.objectContaining({
        name: 'RunEnvelopeIntegrityError',
        code: 'artifact_invalid_content',
        artifact: 'definition.snapshot.json',
      }),
    );
  });

  it('rejects a dashboard_draft confirmation carrying an own __proto__ property in JSON', () => {
    const confirmation = validFlowConfirmation();
    const rawSnapshot = JSON.stringify({
      schemaVersion: 1,
      workflowId: WORKFLOW_ID,
      revisionId: REVISION_ID,
      humanVersion: 1,
      definition: {
        provenance: {
          kind: 'dashboard_draft',
          draftRunId: 'draft-proto',
          confirmation: '__PROTO_PLACEHOLDER__',
        },
      },
    }).replace(
      '"__PROTO_PLACEHOLDER__"',
      `{"__proto__":{"bypass":true},"confirmedByOpenId":${JSON.stringify(confirmation.confirmedByOpenId)},"confirmedAt":${JSON.stringify(confirmation.confirmedAt)},"flowSummary":${JSON.stringify(confirmation.flowSummary)},"flowSummarySha256":${JSON.stringify(confirmation.flowSummarySha256)}}`,
    );

    const { runDir } = seedSavedDefinitionRun({
      runId: 'saved-proto-conf',
      flowConfirmation: confirmation,
      definitionSnapshotRaw: rawSnapshot,
    });

    expect(() => loadAuthorizedV3Run(runDir)).toThrowError(
      expect.objectContaining({
        name: 'RunEnvelopeIntegrityError',
        code: 'artifact_invalid_content',
        artifact: 'definition.snapshot.json',
      }),
    );
  });
});

describe('v3 run envelope hardening — atomic publication & fsync TOCTOU/FIFO safety', () => {
  it('refuses to publish when a referenced artifact is replaced by a symlink', () => {
    const { base, runDir, runId } = freshRun('run-symlink-artifact');
    const envelope = buildAdHocEnvelope(runDir, runId);

    const outside = join(base, 'outside-dag.json');
    writeFileSync(outside, readFileSync(join(runDir, 'dag.json')));
    rmSync(join(runDir, 'dag.json'));
    symlinkSync(outside, join(runDir, 'dag.json'));

    expect(() => publishRunEnvelopeOnce(runDir, envelope)).toThrow(/regular file/i);
    expect(existsSync(join(runDir, V3_RUN_ENVELOPE_FILE))).toBe(false);
  });

  it('preserves inode on idempotent retry, rejects tampered artifact on retry, and rejects conflicting content', () => {
    const { base, runDir, runId } = freshRun('run-retry-inode');
    const envelope = buildAdHocEnvelope(runDir, runId);

    const first = publishRunEnvelopeOnce(runDir, envelope);
    expect(first.created).toBe(true);
    const originalStat = statSync(first.path);

    const retry = publishRunEnvelopeOnce(runDir, JSON.parse(JSON.stringify(envelope)) as V3AdHocRunEnvelope);
    expect(retry.created).toBe(false);
    expect(statSync(first.path).ino).toBe(originalStat.ino);
    expect(readdirSync(runDir).filter((name) => name.includes('.tmp'))).toEqual([]);

    const conflict = makeAdHocRunEnvelope({
      runId,
      createdAt: CREATED_AT,
      authorizedAt: '2026-11-05T09:00:00.000Z',
      authorizedByOpenId: OWNER_OPEN_ID,
      artifacts: envelope.artifacts,
    });
    expect(() => publishRunEnvelopeOnce(runDir, conflict)).toThrow(RunEnvelopeConflictError);
    expect(statSync(first.path).ino).toBe(originalStat.ino);

    // If an artifact is swapped to a symlink before an idempotent retry, the
    // durability heal must reject it instead of following the symlink.
    const outside = join(base, 'outside-spec.json');
    writeFileSync(outside, readFileSync(join(runDir, 'spec.json')));
    rmSync(join(runDir, 'spec.json'));
    symlinkSync(outside, join(runDir, 'spec.json'));
    expect(() => publishRunEnvelopeOnce(runDir, envelope)).toThrow(/regular file/i);
  });

  it('fsyncRegularFileSync rejects symlinks and directories', () => {
    const base = freshBase('fs-durability-harden-');
    const realFile = join(base, 'real.json');
    writeFileSync(realFile, '{}\n', 'utf-8');
    const linkFile = join(base, 'link.json');
    symlinkSync(realFile, linkFile);
    expect(lstatSync(linkFile).isSymbolicLink()).toBe(true);

    expect(() => fsyncRegularFileSync(realFile)).not.toThrow();
    expect(() => fsyncRegularFileSync(linkFile)).toThrow(/regular file/i);
    expect(() => fsyncRegularFileSync(base)).toThrow(/regular file/i);
  });

  it.runIf(process.platform !== 'win32')(
    'rejects a writerless FIFO in fsyncRegularFileSync and publishRunEnvelopeOnce immediately without blocking',
    () => {
      const { runDir, runId } = freshRun('run-fifo-publish');
      const envelope = buildAdHocEnvelope(runDir, runId);
      const dagPath = join(runDir, 'dag.json');
      rmSync(dagPath);
      execFileSync('mkfifo', [dagPath]);

      const durabilityOut = runInlineSubprocess(`
        import { fsyncRegularFileSync } from './src/utils/fs-durability.js';
        try {
          fsyncRegularFileSync(${JSON.stringify(dagPath)});
          console.log(JSON.stringify({ threw: false }));
        } catch (err) {
          console.log(JSON.stringify({ threw: true, message: err instanceof Error ? err.message : String(err) }));
        }
      `);
      expect(JSON.parse(durabilityOut.trim().split('\n').pop()!)).toMatchObject({
        threw: true,
        message: expect.stringMatching(/regular file/i),
      });

      const publishOut = runInlineSubprocess(`
        import { publishRunEnvelopeOnce } from './src/workflows/v3/run-envelope.js';
        try {
          publishRunEnvelopeOnce(${JSON.stringify(runDir)}, ${JSON.stringify(envelope)});
          console.log(JSON.stringify({ threw: false }));
        } catch (err) {
          console.log(JSON.stringify({ threw: true, message: err instanceof Error ? err.message : String(err) }));
        }
      `);
      expect(JSON.parse(publishOut.trim().split('\n').pop()!)).toMatchObject({
        threw: true,
        message: expect.stringMatching(/regular file/i),
      });
      expect(existsSync(join(runDir, V3_RUN_ENVELOPE_FILE))).toBe(false);
    },
    30_000,
  );
});
