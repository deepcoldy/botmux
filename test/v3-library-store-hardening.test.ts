import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  promises as fsPromises,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MAX_SAVED_WORKFLOW_METADATA_BYTES,
  MAX_SAVED_WORKFLOW_REVISION_BYTES,
  SavedWorkflowConflictError,
  SavedWorkflowNotFoundError,
  SavedWorkflowPermissionError,
  appendSavedWorkflowRevision,
  createOrRecoverExactSavedWorkflow,
  createSavedWorkflow,
  listSavedWorkflowCatalog,
  listSavedWorkflowRevisions,
  listSavedWorkflows,
  publishLatestSavedWorkflow,
  readSavedWorkflowMetadata,
  readSavedWorkflowMetadataSync,
  readSavedWorkflowRevision,
  savedWorkflowDir,
  savedWorkflowMetadataPath,
  savedWorkflowRevisionPath,
  verifyExactSavedWorkflowOrigin,
  workflowLibraryRoot,
} from '../src/workflows/v3/library-store.js';
import {
  SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
  buildSavedWorkflowRevision,
  canonicalJsonStringify,
  computeSavedWorkflowGateDigest,
  type SavedWorkflowMetadata,
  type SavedWorkflowOwner,
  type SavedWorkflowRevisionDraft,
  type StoredSavedWorkflowRevision,
  type V3DagTemplate,
} from '../src/workflows/v3/library-schema.js';

const OWNER: SavedWorkflowOwner = { openId: 'ou_owner', larkAppId: 'cli_owner' };

const IDS = {
  one: 'wf_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  two: 'wf_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  three: 'wf_cccccccccccccccccccccccccccccccc',
  four: 'wf_dddddddddddddddddddddddddddddddd',
};

function revisionDraft(goal = '汇总分析并生成报告', sourceRunId = 'source-run-1'): SavedWorkflowRevisionDraft {
  const dagTemplate: V3DagTemplate = {
    schemaVersion: 2,
    nodes: [{
      id: 'analyze',
      type: 'goal',
      goal,
      bot: 'cli_worker',
      depends: [],
      inputs: [],
      humanGate: null,
    }],
  };
  return {
    sourceRunId,
    inputs: { topic: { type: 'string', required: true } },
    contextRefs: ['chatId', 'initiatorOpenId'],
    specTemplate: {
      schemaVersion: 1,
      title: '分析报告',
      requirement: goal,
      nodes: [{
        sketchId: 'analyze',
        goal,
        input_needs: [],
        expected_outputs: ['报告'],
        acceptance: '完整准确',
        risk_gate: false,
        unknowns: [],
      }],
    },
    specStatus: 'current',
    dagTemplate,
    safety: { gateDigest: computeSavedWorkflowGateDigest(dagTemplate), sideEffects: [] },
  };
}

function buildCanonicalRevision(
  workflowId: string,
  humanVersion: number,
  createdAt: string,
  goal: string,
  sourceRunId = `run-${humanVersion}`,
): StoredSavedWorkflowRevision {
  return buildSavedWorkflowRevision({
    ...revisionDraft(goal, sourceRunId),
    workflowId,
    humanVersion,
    createdAt,
    createdBy: OWNER,
  });
}

const EXACT_TIME = '2026-08-01T00:00:00.000Z';

function exactMetadataFor(
  workflowId: string,
  revision: StoredSavedWorkflowRevision,
): SavedWorkflowMetadata {
  return {
    schemaVersion: SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
    workflowId,
    displayName: 'boundary',
    aliases: [],
    owner: OWNER,
    scope: { kind: 'global' },
    status: 'active',
    latestRevision: revision.revisionId,
    publishedRevision: revision.revisionId,
    createdAt: EXACT_TIME,
    updatedAt: EXACT_TIME,
  };
}

function encodedSize(value: unknown): number {
  return Buffer.byteLength(`${canonicalJsonStringify(value)}\n`, 'utf8');
}

function exactMetadataAtSize(
  workflowId: string,
  revision: StoredSavedWorkflowRevision,
  targetBytes: number,
): SavedWorkflowMetadata {
  const base = exactMetadataFor(workflowId, revision);
  const fixed = Array.from(
    { length: 2400 },
    (_, index) => `a${String(index).padStart(4, '0')}${'x'.repeat(115)}`,
  );
  let low = 0;
  let high = fixed.length;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const aliases = fixed.slice(0, count);
    const remaining = targetBytes - encodedSize({ ...base, aliases });
    const lastLength = remaining - 3; // comma + two quotes + string bytes
    if (lastLength < 1) {
      high = count - 1;
      continue;
    }
    if (lastLength > 128) {
      low = count + 1;
      continue;
    }
    const candidate = { ...base, aliases: [...aliases, 'z'.repeat(lastLength)] };
    if (encodedSize(candidate) === targetBytes) return candidate;
    throw new Error(`metadata size arithmetic drifted at ${lastLength}`);
  }
  throw new Error(`cannot construct metadata at ${targetBytes} bytes`);
}

function buildRevisionAtSize(workflowId: string, targetBytes: number): StoredSavedWorkflowRevision {
  let low = 1;
  let high = targetBytes;
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const revision = buildCanonicalRevision(
      workflowId,
      1,
      EXACT_TIME,
      'boundary',
      'r'.repeat(length),
    );
    const size = encodedSize(revision);
    if (size === targetBytes) return revision;
    if (size < targetBytes) low = length + 1;
    else high = length - 1;
  }
  throw new Error(`cannot construct revision at ${targetBytes} bytes`);
}

let workspaceDir: string;
let dataDir: string;
let outsideDir: string;

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), 'botmux-v3-lib-hardening-'));
  dataDir = join(workspaceDir, 'data');
  outsideDir = join(workspaceDir, 'outside');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(workspaceDir, { recursive: true, force: true });
});

describe('v3 library-store hardening: symlink escape & path validation', () => {
  it('rejects empty, whitespace-only, and NUL-byte dataDir values', () => {
    expect(() => workflowLibraryRoot('')).toThrow(/dataDir is required/);
    expect(() => workflowLibraryRoot('   \t\n ')).toThrow(/dataDir is required/);
    expect(() => workflowLibraryRoot(`${dataDir}\0suffix`)).toThrow(/NUL/);
  });

  it('allows a symlinked dataDir or symlinked ancestor directory while hardening managed paths beneath it', async () => {
    const symlinkedDataDir = join(workspaceDir, 'data-link');
    symlinkSync(dataDir, symlinkedDataDir);

    const created = await createSavedWorkflow(symlinkedDataDir, {
      workflowId: IDS.one,
      displayName: '软链根目录兼容',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    const readBack = await readSavedWorkflowMetadata(symlinkedDataDir, IDS.one);
    expect(readBack.workflowId).toBe(IDS.one);
    expect(readSavedWorkflowMetadataSync(symlinkedDataDir, IDS.one).latestRevision)
      .toBe(created.metadata.latestRevision);

    const appended = await appendSavedWorkflowRevision(symlinkedDataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'source-run-2'),
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    });
    expect(appended.revision.payload.humanVersion).toBe(2);

    const listed = await listSavedWorkflows(symlinkedDataDir, { actor: OWNER });
    expect(listed.entries.map((entry) => entry.workflowId)).toEqual([IDS.one]);
    expect(listed.invalid).toEqual([]);
  });

  it('blocks metadata.json symlink on write without overwriting or chmodding the external sentinel file', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '防写穿',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      publish: false,
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    const sentinelPath = join(outsideDir, 'sentinel.txt');
    const sentinelContent = 'DO_NOT_OVERWRITE_SENTINEL\n';
    writeFileSync(sentinelPath, sentinelContent, { mode: 0o644 });
    if (process.platform !== 'win32') chmodSync(sentinelPath, 0o644);

    const metaPath = savedWorkflowMetadataPath(dataDir, IDS.one);
    unlinkSync(metaPath);
    symlinkSync(sentinelPath, metaPath);

    await expect(publishLatestSavedWorkflow(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    expect(readFileSync(sentinelPath, 'utf8')).toBe(sentinelContent);
    if (process.platform !== 'win32') {
      expect(statSync(sentinelPath).mode & 0o777).toBe(0o644);
    }
  });

  it('blocks symlinked metadata.json, revision files, workflow dirs, and revisions dirs on reads and isolates them during listing', async () => {
    const healthy = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '健康模板',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('healthy'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });
    const symlinkMetaWf = await createSavedWorkflow(dataDir, {
      workflowId: IDS.two,
      displayName: '软链元数据',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('sym-meta'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    // External valid metadata file pointed to via symlink
    const externalMeta = join(outsideDir, 'external-metadata.json');
    writeFileSync(externalMeta, readFileSync(savedWorkflowMetadataPath(dataDir, IDS.two), 'utf8'));
    unlinkSync(savedWorkflowMetadataPath(dataDir, IDS.two));
    symlinkSync(externalMeta, savedWorkflowMetadataPath(dataDir, IDS.two));

    await expect(readSavedWorkflowMetadata(dataDir, IDS.two))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(() => readSavedWorkflowMetadataSync(dataDir, IDS.two))
      .toThrow(SavedWorkflowConflictError);

    // Symlinked revision file
    const revPath = savedWorkflowRevisionPath(dataDir, IDS.two, symlinkMetaWf.revision.revisionId);
    const externalRev = join(outsideDir, 'external-rev.json');
    writeFileSync(externalRev, readFileSync(revPath, 'utf8'));
    unlinkSync(revPath);
    symlinkSync(externalRev, revPath);
    await expect(readSavedWorkflowRevision(dataDir, IDS.two, symlinkMetaWf.revision.revisionId))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    await expect(listSavedWorkflowRevisions(dataDir, IDS.two))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // Symlinked workflow directory
    const externalWfDir = join(outsideDir, 'external-wf');
    mkdirSync(externalWfDir, { recursive: true });
    writeFileSync(
      join(externalWfDir, 'metadata.json'),
      readFileSync(savedWorkflowMetadataPath(dataDir, IDS.one), 'utf8'),
    );
    symlinkSync(externalWfDir, savedWorkflowDir(dataDir, IDS.three));

    await expect(readSavedWorkflowMetadata(dataDir, IDS.three))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(() => readSavedWorkflowMetadataSync(dataDir, IDS.three))
      .toThrow(SavedWorkflowConflictError);

    // Symlinked revisions directory
    const revDirWf = await createSavedWorkflow(dataDir, {
      workflowId: IDS.four,
      displayName: '软链版本目录',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('sym-revdir'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });
    const externalRevsDir = join(outsideDir, 'external-revs');
    mkdirSync(externalRevsDir, { recursive: true });
    const revFileName = `${revDirWf.revision.revisionId}.json`;
    writeFileSync(
      join(externalRevsDir, revFileName),
      readFileSync(savedWorkflowRevisionPath(dataDir, IDS.four, revDirWf.revision.revisionId), 'utf8'),
    );
    rmSync(join(savedWorkflowDir(dataDir, IDS.four), 'revisions'), { recursive: true, force: true });
    symlinkSync(externalRevsDir, join(savedWorkflowDir(dataDir, IDS.four), 'revisions'));

    await expect(readSavedWorkflowRevision(dataDir, IDS.four, revDirWf.revision.revisionId))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    await expect(listSavedWorkflowRevisions(dataDir, IDS.four))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // Listing isolates symlinked workflow dir and symlinked metadata.json while keeping healthy workflows
    const listed = await listSavedWorkflows(dataDir, { actor: OWNER });
    expect(listed.entries.map((entry) => entry.workflowId).sort()).toEqual([healthy.metadata.workflowId, IDS.four].sort());
    expect(listed.invalid.map((item) => item.workflowId).sort()).toEqual([IDS.two, IDS.three].sort());

    const catalog = await listSavedWorkflowCatalog(dataDir);
    expect(catalog.entries.map((entry) => entry.workflowId).sort()).toEqual([healthy.metadata.workflowId, IDS.four].sort());
    expect(catalog.invalid.map((item) => item.workflowId).sort()).toEqual([IDS.two, IDS.three].sort());
  });

  it('fails closed when workflow-library root itself is a symlink across list, read, and write APIs', async () => {
    const externalRoot = join(outsideDir, 'stolen-library');
    mkdirSync(externalRoot, { recursive: true });
    symlinkSync(externalRoot, workflowLibraryRoot(dataDir));

    await expect(listSavedWorkflows(dataDir, { actor: OWNER }))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    await expect(listSavedWorkflowCatalog(dataDir))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    await expect(readSavedWorkflowMetadata(dataDir, IDS.one))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(() => readSavedWorkflowMetadataSync(dataDir, IDS.one))
      .toThrow(SavedWorkflowConflictError);
    await expect(createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '不应落盘外部',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('escape'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    const exactRev = buildCanonicalRevision(IDS.one, 1, '2026-08-01T00:00:00.000Z', 'exact');
    const exactMeta: SavedWorkflowMetadata = {
      schemaVersion: SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
      workflowId: IDS.one,
      displayName: '精确发布不应落盘外部',
      aliases: [],
      owner: OWNER,
      scope: { kind: 'global' },
      status: 'active',
      latestRevision: exactRev.revisionId,
      publishedRevision: exactRev.revisionId,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    };
    await expect(createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: exactMeta,
      expectedRevision: exactRev,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // Ensure nothing (not even lock files) was created in externalRoot
    expect(readdirSync(externalRoot)).toEqual([]);
  });
});

describe('v3 library-store hardening: unbounded & non-regular file DoS protection', () => {
  it('rejects oversized metadata.json and revision files and isolates oversized metadata in listing', async () => {
    const healthy = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '正常模板',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });
    const bloated = await createSavedWorkflow(dataDir, {
      workflowId: IDS.two,
      displayName: '超大模板',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('bloated'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    const oversizedMeta = `${' '.repeat(MAX_SAVED_WORKFLOW_METADATA_BYTES + 128)}{}`;
    writeFileSync(savedWorkflowMetadataPath(dataDir, IDS.two), oversizedMeta, 'utf8');

    await expect(readSavedWorkflowMetadata(dataDir, IDS.two))
      .rejects.toThrow(/exceeds maximum size/);
    expect(() => readSavedWorkflowMetadataSync(dataDir, IDS.two))
      .toThrow(/exceeds maximum size/);

    const listed = await listSavedWorkflows(dataDir, { actor: OWNER });
    expect(listed.entries.map((entry) => entry.workflowId)).toEqual([healthy.metadata.workflowId]);
    expect(listed.invalid).toEqual([
      expect.objectContaining({
        workflowId: IDS.two,
        error: expect.stringMatching(/exceeds maximum size/),
      }),
    ]);

    const catalog = await listSavedWorkflowCatalog(dataDir);
    expect(catalog.entries.map((entry) => entry.workflowId)).toEqual([healthy.metadata.workflowId]);
    expect(catalog.invalid).toEqual([
      expect.objectContaining({
        workflowId: IDS.two,
        error: expect.stringMatching(/exceeds maximum size/),
      }),
    ]);

    const revPath = savedWorkflowRevisionPath(dataDir, IDS.two, bloated.revision.revisionId);
    const oversizedRev = Buffer.alloc(MAX_SAVED_WORKFLOW_REVISION_BYTES + 64, 0x20);
    writeFileSync(revPath, oversizedRev);
    await expect(readSavedWorkflowRevision(dataDir, IDS.two, bloated.revision.revisionId))
      .rejects.toThrow(/exceeds maximum size/);
    await expect(listSavedWorkflowRevisions(dataDir, IDS.two))
      .rejects.toThrow(/exceeds maximum size/);
  });

  it('rejects non-regular files (directories and POSIX FIFOs) without blocking', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '正常',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });
    const dirTarget = await createSavedWorkflow(dataDir, {
      workflowId: IDS.two,
      displayName: '目录伪装',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1-dir'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    // Replace metadata.json with a directory
    const dirMetaPath = savedWorkflowMetadataPath(dataDir, IDS.two);
    unlinkSync(dirMetaPath);
    mkdirSync(dirMetaPath);
    await expect(readSavedWorkflowMetadata(dataDir, IDS.two))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(() => readSavedWorkflowMetadataSync(dataDir, IDS.two))
      .toThrow(SavedWorkflowConflictError);

    // Replace revision file with a directory
    const dirRevPath = savedWorkflowRevisionPath(dataDir, IDS.two, dirTarget.revision.revisionId);
    unlinkSync(dirRevPath);
    mkdirSync(dirRevPath);
    await expect(readSavedWorkflowRevision(dataDir, IDS.two, dirTarget.revision.revisionId))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);

    if (process.platform !== 'win32') {
      const fifoWf = await createSavedWorkflow(dataDir, {
        workflowId: IDS.three,
        displayName: 'FIFO 测试',
        owner: OWNER,
        scope: { kind: 'global' },
        revision: revisionDraft('v1-fifo'),
        now: new Date('2026-08-01T00:00:00.000Z'),
      });
      const fifoMetaPath = savedWorkflowMetadataPath(dataDir, IDS.three);
      unlinkSync(fifoMetaPath);
      const mkfifoMeta = spawnSync('mkfifo', [fifoMetaPath]);
      if (mkfifoMeta.status === 0) {
        const started = Date.now();
        await expect(readSavedWorkflowMetadata(dataDir, IDS.three))
          .rejects.toBeInstanceOf(SavedWorkflowConflictError);
        expect(() => readSavedWorkflowMetadataSync(dataDir, IDS.three))
          .toThrow(SavedWorkflowConflictError);
        const listed = await listSavedWorkflows(dataDir, { actor: OWNER });
        expect(listed.entries.map((entry) => entry.workflowId)).toEqual([created.metadata.workflowId]);
        expect(listed.invalid.map((item) => item.workflowId).sort()).toEqual([IDS.two, IDS.three].sort());
        expect(Date.now() - started).toBeLessThan(5000);
      }

      const fifoRevPath = savedWorkflowRevisionPath(dataDir, IDS.three, fifoWf.revision.revisionId);
      unlinkSync(fifoRevPath);
      const mkfifoRev = spawnSync('mkfifo', [fifoRevPath]);
      if (mkfifoRev.status === 0) {
        const started = Date.now();
        await expect(readSavedWorkflowRevision(dataDir, IDS.three, fifoWf.revision.revisionId))
          .rejects.toBeInstanceOf(SavedWorkflowConflictError);
        expect(Date.now() - started).toBeLessThan(5000);
      }
    }
  });
});

describe('v3 library-store hardening: CAS bypass, orphan revision prevention & timestamp/version guards', () => {
  it('rejects empty string expectedLatestRevision in append and publish instead of bypassing CAS', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: 'CAS 校验',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      publish: false,
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: '',
      revision: revisionDraft('v2', 'run-2'),
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    await expect(publishLatestSavedWorkflow(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: '',
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    const after = await readSavedWorkflowMetadata(dataDir, IDS.one);
    expect(after.latestRevision).toBe(created.metadata.latestRevision);
    expect(after.status).toBe('draft');
    expect(after.publishedRevision).toBeUndefined();
  });

  it('writes zero orphan revision files when append fails timestamp monotonicity, keeping exact origin recovery intact', async () => {
    const originTime = '2026-08-10T10:00:00.000Z';
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '无孤儿版本',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(originTime),
    });
    const expectedRevision = JSON.parse(readFileSync(
      savedWorkflowRevisionPath(dataDir, IDS.one, created.revision.revisionId),
      'utf8',
    )) as StoredSavedWorkflowRevision;
    const revDir = join(savedWorkflowDir(dataDir, IDS.one), 'revisions');
    const beforeRevs = readdirSync(revDir).sort();

    // Earlier than createdAt / updatedAt
    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2-backwards', 'run-2'),
      now: new Date('2026-08-09T00:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // Invalid Date
    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2-invalid-date', 'run-3'),
      now: new Date('not-a-date'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // No orphan revision file was written
    expect(readdirSync(revDir).sort()).toEqual(beforeRevs);

    // Exact origin verification still passes cleanly
    await expect(verifyExactSavedWorkflowOrigin(dataDir, {
      expectedMetadata: created.metadata,
      expectedRevision,
      createIfMissing: false,
    })).resolves.toMatchObject({ metadata: { workflowId: IDS.one } });

    // Publish also rejects backwards and invalid dates
    await expect(publishLatestSavedWorkflow(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      now: new Date('2026-08-09T00:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    await expect(publishLatestSavedWorkflow(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      now: new Date(Number.NaN),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // Create rejects invalid Date without touching disk
    await expect(createSavedWorkflow(dataDir, {
      workflowId: IDS.two,
      displayName: '非法时间',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date('invalid'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(readdirSync(workflowLibraryRoot(dataDir))).not.toContain(IDS.two);
  });

  it('clamps omitted input.now to >= metadata.updatedAt and rejects humanVersion safe integer overflow', async () => {
    const futureTime = '2099-01-01T00:00:00.000Z';
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '未来时间钳位',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(futureTime),
    });

    const appended = await appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
    });
    expect(Date.parse(appended.metadata.updatedAt)).toBeGreaterThanOrEqual(Date.parse(futureTime));

    // Plant a valid revision at Number.MAX_SAFE_INTEGER and verify append rejects without orphan file
    const maxRev = buildCanonicalRevision(
      IDS.two,
      Number.MAX_SAFE_INTEGER,
      '2026-08-01T00:00:00.000Z',
      'max-safe',
      'run-max',
    );
    const maxMeta: SavedWorkflowMetadata = {
      schemaVersion: SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
      workflowId: IDS.two,
      displayName: '版本上界',
      aliases: [],
      owner: OWNER,
      scope: { kind: 'global' },
      status: 'active',
      latestRevision: maxRev.revisionId,
      publishedRevision: maxRev.revisionId,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    };
    await createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: maxMeta,
      expectedRevision: maxRev,
    });
    const revDir = join(savedWorkflowDir(dataDir, IDS.two), 'revisions');
    const beforeFiles = readdirSync(revDir).sort();

    await expect(appendSavedWorkflowRevision(dataDir, IDS.two, {
      actor: OWNER,
      expectedLatestRevision: maxRev.revisionId,
      revision: revisionDraft('overflow', 'run-overflow'),
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(readdirSync(revDir).sort()).toEqual(beforeFiles);
  });
});

describe('v3 library-store hardening: prototype pollution, revision top-level keys & own-property auth', () => {
  it('rejects persisted metadata.json and valid-hash revision JSON containing __proto__/constructor/prototype or extra top-level keys', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '正常模板',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });
    const poisonedMetaWf = await createSavedWorkflow(dataDir, {
      workflowId: IDS.two,
      displayName: '污染元数据',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1-two'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    // Inject "__proto__" into metadata.json
    const metaPath = savedWorkflowMetadataPath(dataDir, IDS.two);
    const metaRaw = readFileSync(metaPath, 'utf8').trim();
    const pollutedMetaRaw = `${metaRaw.slice(0, -1)},"__proto__":{"polluted":true}}\n`;
    writeFileSync(metaPath, pollutedMetaRaw, 'utf8');

    await expect(readSavedWorkflowMetadata(dataDir, IDS.two))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(() => readSavedWorkflowMetadataSync(dataDir, IDS.two))
      .toThrow(SavedWorkflowConflictError);

    const listed = await listSavedWorkflows(dataDir, { actor: OWNER });
    expect(listed.entries.map((entry) => entry.workflowId)).toEqual([created.metadata.workflowId]);
    expect(listed.invalid.map((item) => item.workflowId)).toEqual([IDS.two]);

    // Inject "__proto__" at top level of a revision file whose contentHash & revisionId remain completely valid!
    const revPath = savedWorkflowRevisionPath(dataDir, IDS.two, poisonedMetaWf.revision.revisionId);
    const revRaw = readFileSync(revPath, 'utf8').trim();
    const pollutedRevRaw = `${revRaw.slice(0, -1)},"__proto__":{"isAdmin":true}}\n`;
    writeFileSync(revPath, pollutedRevRaw, 'utf8');
    await expect(readSavedWorkflowRevision(dataDir, IDS.two, poisonedMetaWf.revision.revisionId))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // Inject an unsigned extra top-level field on a revision whose contentHash & revisionId remain valid
    const extraFieldRevRaw = `${revRaw.slice(0, -1)},"injectedField":"evil"}\n`;
    writeFileSync(revPath, extraFieldRevRaw, 'utf8');
    await expect(readSavedWorkflowRevision(dataDir, IDS.two, poisonedMetaWf.revision.revisionId))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
    await expect(listSavedWorkflowRevisions(dataDir, IDS.two))
      .rejects.toBeInstanceOf(SavedWorkflowConflictError);
  });

  it('rejects dangerous own keys in create/append inputs and rejects prototype-inherited actor/chatId', async () => {
    const pollutedDraft = revisionDraft('v1');
    Object.defineProperty(pollutedDraft, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });
    await expect(createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '污染草稿',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: pollutedDraft,
      now: new Date('2026-08-01T00:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '权限隔离',
      owner: OWNER,
      scope: { kind: 'chat', chatId: 'oc_secret' },
      revision: revisionDraft('v1'),
      publish: false,
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    // Prototype-inherited actor cannot mutate or publish
    const inheritedActor = Object.create(OWNER) as SavedWorkflowOwner;
    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: inheritedActor,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('hijack', 'run-hijack'),
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowPermissionError);

    await expect(publishLatestSavedWorkflow(dataDir, IDS.one, {
      actor: inheritedActor,
      expectedLatestRevision: created.metadata.latestRevision,
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowPermissionError);

    // Prototype-inherited actor or chatId cannot see workflows in listSavedWorkflows
    const listedInheritedActor = await listSavedWorkflows(dataDir, {
      actor: inheritedActor,
      chatId: 'oc_secret',
    });
    expect(listedInheritedActor.entries).toEqual([]);

    const inheritedOpts = Object.create({ actor: OWNER, chatId: 'oc_secret' });
    const listedInheritedOpts = await listSavedWorkflows(dataDir, inheritedOpts);
    expect(listedInheritedOpts.entries).toEqual([]);
  });
});

describe('v3 library-store hardening: immutable revision EEXIST & exact create conflict handling', () => {
  it('rejects pre-planted hardlink alias, symlink, or loose-mode file on immutable revision EEXIST', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '不可变版本防篡改',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });

    if (process.platform !== 'win32') {
      expect(lstatSync(savedWorkflowDir(dataDir, IDS.one)).mode & 0o777).toBe(0o700);
      expect(lstatSync(join(savedWorkflowDir(dataDir, IDS.one), 'revisions')).mode & 0o777).toBe(0o700);
    }

    const v2Time = '2026-08-01T01:00:00.000Z';
    const v2Draft = revisionDraft('v2-planted', 'run-2');
    const precomputedV2 = buildCanonicalRevision(IDS.one, 2, v2Time, 'v2-planted', 'run-2');
    const encodedV2 = `${canonicalJsonStringify(precomputedV2)}\n`;
    const targetRevPath = savedWorkflowRevisionPath(dataDir, IDS.one, precomputedV2.revisionId);

    // 1) Pre-planted symlink with identical bytes must be rejected
    const externalV2 = join(outsideDir, 'external-v2.json');
    writeFileSync(externalV2, encodedV2, { mode: 0o600 });
    symlinkSync(externalV2, targetRevPath);

    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: v2Draft,
      now: new Date(v2Time),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    unlinkSync(targetRevPath);

    // 2) Pre-planted hardlink (nlink >= 2) with identical bytes must be rejected on POSIX
    if (process.platform !== 'win32') {
      chmodSync(externalV2, 0o600);
      linkSync(externalV2, targetRevPath);
      await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
        actor: OWNER,
        expectedLatestRevision: created.metadata.latestRevision,
        revision: v2Draft,
        now: new Date(v2Time),
      })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
      unlinkSync(targetRevPath);

      // 3) Pre-planted file with loose permissions (0o644) and identical bytes must be rejected
      writeFileSync(targetRevPath, encodedV2, { mode: 0o644 });
      chmodSync(targetRevPath, 0o644);
      await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
        actor: OWNER,
        expectedLatestRevision: created.metadata.latestRevision,
        revision: v2Draft,
        now: new Date(v2Time),
      })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
      unlinkSync(targetRevPath);
    }
  });

  it('maps incomplete or foreign existing targets during createOrRecoverExactSavedWorkflow to SavedWorkflowConflictError', async () => {
    const exactRev = buildCanonicalRevision(IDS.one, 1, '2026-08-01T00:00:00.000Z', 'exact-v1');
    const exactMeta: SavedWorkflowMetadata = {
      schemaVersion: SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
      workflowId: IDS.one,
      displayName: '并发目录冲突',
      aliases: [],
      owner: OWNER,
      scope: { kind: 'global' },
      status: 'active',
      latestRevision: exactRev.revisionId,
      publishedRevision: exactRev.revisionId,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:00:00.000Z',
    };

    mkdirSync(savedWorkflowDir(dataDir, IDS.one), { recursive: true });
    writeFileSync(join(savedWorkflowDir(dataDir, IDS.one), 'partial.tmp'), 'foreign');

    await expect(createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: exactMeta,
      expectedRevision: exactRev,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
  });
});

describe('v3 library-store hardening: verifyExactSavedWorkflowOrigin lineage DoS & lower-bound checks', () => {
  it('fast-fails on a huge humanVersion gap without O(maxVersion) CPU DoS', async () => {
    const originTime = '2026-08-01T00:00:00.000Z';
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '谱系防 DoS',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(originTime),
    });
    const expectedRevision = JSON.parse(readFileSync(
      savedWorkflowRevisionPath(dataDir, IDS.one, created.revision.revisionId),
      'utf8',
    )) as StoredSavedWorkflowRevision;

    // Plant a valid canonical revision with humanVersion = 1_000_000_000
    const giantRev = buildCanonicalRevision(
      IDS.one,
      1_000_000_000,
      '2026-08-01T01:00:00.000Z',
      'giant-gap',
      'run-giant',
    );
    const giantPath = savedWorkflowRevisionPath(dataDir, IDS.one, giantRev.revisionId);
    writeFileSync(giantPath, `${canonicalJsonStringify(giantRev)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(giantPath, 0o600);

    const started = Date.now();
    await expect(verifyExactSavedWorkflowOrigin(dataDir, {
      expectedMetadata: created.metadata,
      expectedRevision,
      createIfMissing: false,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('rejects forged revisions with humanVersion lower than the expected origin version', async () => {
    const v2Rev = buildCanonicalRevision(IDS.two, 2, '2026-08-01T01:00:00.000Z', 'origin-v2', 'run-2');
    const v2Meta: SavedWorkflowMetadata = {
      schemaVersion: SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
      workflowId: IDS.two,
      displayName: '防注入前置版本',
      aliases: [],
      owner: OWNER,
      scope: { kind: 'global' },
      status: 'active',
      latestRevision: v2Rev.revisionId,
      publishedRevision: v2Rev.revisionId,
      createdAt: '2026-08-01T01:00:00.000Z',
      updatedAt: '2026-08-01T01:00:00.000Z',
    };
    await createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: v2Meta,
      expectedRevision: v2Rev,
    });

    // Plant a forged canonical v1 revision below origin v2
    const forgedV1 = buildCanonicalRevision(IDS.two, 1, '2026-08-01T00:00:00.000Z', 'forged-v1', 'run-1');
    const forgedPath = savedWorkflowRevisionPath(dataDir, IDS.two, forgedV1.revisionId);
    writeFileSync(forgedPath, `${canonicalJsonStringify(forgedV1)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(forgedPath, 0o600);

    await expect(verifyExactSavedWorkflowOrigin(dataDir, {
      expectedMetadata: v2Meta,
      expectedRevision: v2Rev,
      createIfMissing: false,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // Even when a gap above (v4 without v3) makes actualMax - minVersion + 1 === versions.size (4 - 2 + 1 === 3),
    // actualMin !== minVersion must still reject the forged pre-origin v1!
    const v4Rev = buildCanonicalRevision(IDS.two, 4, '2026-08-01T03:00:00.000Z', 'gap-v4', 'run-4');
    const v4Path = savedWorkflowRevisionPath(dataDir, IDS.two, v4Rev.revisionId);
    writeFileSync(v4Path, `${canonicalJsonStringify(v4Rev)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(v4Path, 0o600);
    const v4Meta: SavedWorkflowMetadata = {
      ...v2Meta,
      latestRevision: v4Rev.revisionId,
      publishedRevision: v4Rev.revisionId,
      updatedAt: '2026-08-01T03:00:00.000Z',
    };
    writeFileSync(savedWorkflowMetadataPath(dataDir, IDS.two), `${canonicalJsonStringify(v4Meta)}\n`, { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(savedWorkflowMetadataPath(dataDir, IDS.two), 0o600);

    await expect(verifyExactSavedWorkflowOrigin(dataDir, {
      expectedMetadata: v2Meta,
      expectedRevision: v2Rev,
      createIfMissing: false,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
  });

  it('accepts valid contiguous multi-version lineage in verifyExactSavedWorkflowOrigin', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.three,
      displayName: '合法多版本',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date('2026-08-01T00:00:00.000Z'),
    });
    const expectedRevision = JSON.parse(readFileSync(
      savedWorkflowRevisionPath(dataDir, IDS.three, created.revision.revisionId),
      'utf8',
    )) as StoredSavedWorkflowRevision;

    const v2 = await appendSavedWorkflowRevision(dataDir, IDS.three, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    });
    const v3 = await appendSavedWorkflowRevision(dataDir, IDS.three, {
      actor: OWNER,
      expectedLatestRevision: v2.revision.revisionId,
      revision: revisionDraft('v3', 'run-3'),
      publish: true,
      now: new Date('2026-08-01T02:00:00.000Z'),
    });

    const verified = await verifyExactSavedWorkflowOrigin(dataDir, {
      expectedMetadata: created.metadata,
      expectedRevision,
      createIfMissing: false,
    });
    expect(verified.metadata.latestRevision).toBe(v3.revision.revisionId);
    expect(verified.revision.revisionId).toBe(created.revision.revisionId);
  });
});

describe('v3 library-store follow-up: descriptor-anchored writes', () => {
  it.skipIf(process.platform === 'win32')('does not follow a revisions symlink swapped in before tmp write or advance metadata', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '锚定写',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const workflowDir = savedWorkflowDir(dataDir, IDS.one);
    const revisionsDir = join(workflowDir, 'revisions');
    const originalRevisions = join(workflowDir, 'revisions-original');
    const external = join(outsideDir, 'escaped-revisions');
    mkdirSync(external, { recursive: true });
    const expected = buildCanonicalRevision(IDS.one, 2, '2026-08-01T01:00:00.000Z', 'v2', 'run-2');
    const originalWrite = fsPromises.writeFile.bind(fsPromises);
    let swapped = false;
    vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (path: any, ...rest: any[]) => {
      if (!swapped && String(path).endsWith('.tmp')) {
        swapped = true;
        renameSync(revisionsDir, originalRevisions);
        symlinkSync(external, revisionsDir);
      }
      return (originalWrite as any)(path, ...rest);
    });

    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    expect(swapped).toBe(true);
    expect(readdirSync(external)).toEqual([]);
    expect(readFileSync(join(originalRevisions, `${expected.revisionId}.json`), 'utf8'))
      .toBe(`${canonicalJsonStringify(expected)}\n`);
    expect((await readSavedWorkflowMetadata(dataDir, IDS.one)).latestRevision)
      .toBe(created.metadata.latestRevision);
  });

  it.skipIf(process.platform === 'win32')('keeps exact staging and final rename inside the pinned library root during a root swap', async () => {
    const expectedRevision = buildCanonicalRevision(IDS.one, 1, EXACT_TIME, 'exact');
    const expectedMetadata = exactMetadataFor(IDS.one, expectedRevision);
    const root = workflowLibraryRoot(dataDir);
    const originalRoot = join(dataDir, 'library-original');
    const external = join(outsideDir, 'escaped-library');
    mkdirSync(external, { recursive: true });
    const originalWrite = fsPromises.writeFile.bind(fsPromises);
    let swapped = false;
    vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (path: any, ...rest: any[]) => {
      if (!swapped && String(path).endsWith('/metadata.json')) {
        swapped = true;
        renameSync(root, originalRoot);
        symlinkSync(external, root);
      }
      return (originalWrite as any)(path, ...rest);
    });

    await expect(createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata,
      expectedRevision,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    expect(swapped).toBe(true);
    expect(readdirSync(external)).toEqual([]);
    // The root identity check refuses the final rename; owned staging has
    // already been cleaned, and no final workflow directory was committed.
    expect(readdirSync(originalRoot)).not.toContain(IDS.one);
  });
});

describe('v3 library-store follow-up: preflight encoded write limits', () => {
  it('rejects oversized create and append before creating a directory, orphan revision, or pointer update', async () => {
    const aliases = Array.from(
      { length: 2600 },
      (_, index) => `alias-${String(index).padStart(5, '0')}-${'a'.repeat(110)}`,
    );
    await expect(createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '超限元数据',
      aliases,
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    })).rejects.toThrow(/exceeds maximum size/);
    expect(readdirSync(dataDir)).toEqual([]);

    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '不留下孤儿',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const revisionsDir = join(savedWorkflowDir(dataDir, IDS.one), 'revisions');
    const before = readdirSync(revisionsDir).sort();
    const oversized = revisionDraft('oversized', 'run-big');
    oversized.inputs = {
      big: { type: 'string', description: 'x'.repeat(MAX_SAVED_WORKFLOW_REVISION_BYTES + 1024) },
    };
    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: oversized,
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toThrow(/exceeds maximum size/);
    expect(readdirSync(revisionsDir).sort()).toEqual(before);
    const metadata = await readSavedWorkflowMetadata(dataDir, IDS.one);
    expect(metadata.latestRevision).toBe(created.metadata.latestRevision);
    expect(metadata.publishedRevision).toBe(created.metadata.publishedRevision);
  });

  it('accepts metadata exactly at cap and rejects cap+1 before exact create', async () => {
    const atCapRevision = buildCanonicalRevision(IDS.one, 1, EXACT_TIME, 'small');
    const atCapMetadata = exactMetadataAtSize(IDS.one, atCapRevision, MAX_SAVED_WORKFLOW_METADATA_BYTES);
    expect(encodedSize(atCapMetadata)).toBe(MAX_SAVED_WORKFLOW_METADATA_BYTES);
    await createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: atCapMetadata,
      expectedRevision: atCapRevision,
    });
    await expect(verifyExactSavedWorkflowOrigin(dataDir, {
      expectedMetadata: atCapMetadata,
      expectedRevision: atCapRevision,
      createIfMissing: false,
    })).resolves.toMatchObject({ metadata: { workflowId: IDS.one } });

    const overRevision = buildCanonicalRevision(IDS.two, 1, EXACT_TIME, 'small');
    const overMetadata = exactMetadataAtSize(IDS.two, overRevision, MAX_SAVED_WORKFLOW_METADATA_BYTES + 1);
    expect(encodedSize(overMetadata)).toBe(MAX_SAVED_WORKFLOW_METADATA_BYTES + 1);
    await expect(createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: overMetadata,
      expectedRevision: overRevision,
    })).rejects.toThrow(/exceeds maximum size/);
    expect(() => lstatSync(savedWorkflowDir(dataDir, IDS.two))).toThrow(/ENOENT/);
  });

  it('accepts a revision exactly at cap and rejects cap+1 before exact create', async () => {
    const atCapRevision = buildRevisionAtSize(IDS.one, MAX_SAVED_WORKFLOW_REVISION_BYTES);
    expect(encodedSize(atCapRevision)).toBe(MAX_SAVED_WORKFLOW_REVISION_BYTES);
    await createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: exactMetadataFor(IDS.one, atCapRevision),
      expectedRevision: atCapRevision,
    });
    await expect(verifyExactSavedWorkflowOrigin(dataDir, {
      expectedMetadata: exactMetadataFor(IDS.one, atCapRevision),
      expectedRevision: atCapRevision,
      createIfMissing: false,
    })).resolves.toMatchObject({ metadata: { workflowId: IDS.one } });

    const overRevision = buildRevisionAtSize(IDS.two, MAX_SAVED_WORKFLOW_REVISION_BYTES + 1);
    expect(encodedSize(overRevision)).toBe(MAX_SAVED_WORKFLOW_REVISION_BYTES + 1);
    await expect(createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: exactMetadataFor(IDS.two, overRevision),
      expectedRevision: overRevision,
    })).rejects.toThrow(/exceeds maximum size/);
    expect(() => lstatSync(savedWorkflowDir(dataDir, IDS.two))).toThrow(/ENOENT/);
  });
});

describe('v3 library-store follow-up: owned crash remnant recovery', () => {
  it.skipIf(process.platform === 'win32')('cleans byte-identical owned linked and pre-link temps before enforcing nlink=1', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '崩溃恢复',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const expected = buildCanonicalRevision(IDS.one, 2, '2026-08-01T01:00:00.000Z', 'v2', 'run-2');
    const target = savedWorkflowRevisionPath(dataDir, IDS.one, expected.revisionId);
    const leftover = `${target}.${process.pid}.${randomUUID()}.tmp`;
    const preLinkLeftover = `${target}.${process.pid}.${randomUUID()}.tmp`;
    const encoded = `${canonicalJsonStringify(expected)}\n`;
    writeFileSync(leftover, encoded, { mode: 0o600 });
    chmodSync(leftover, 0o600);
    linkSync(leftover, target);
    writeFileSync(preLinkLeftover, encoded, { mode: 0o600 });
    chmodSync(preLinkLeftover, 0o600);
    expect(lstatSync(target).nlink).toBe(2);
    expect(lstatSync(preLinkLeftover).nlink).toBe(1);

    const recovered = await appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    });
    expect(recovered.revision.revisionId).toBe(expected.revisionId);
    expect(recovered.metadata.latestRevision).toBe(expected.revisionId);
    expect(lstatSync(target).nlink).toBe(1);
    expect(() => lstatSync(leftover)).toThrow(/ENOENT/);
    expect(() => lstatSync(preLinkLeftover)).toThrow(/ENOENT/);
    expect(readdirSync(join(savedWorkflowDir(dataDir, IDS.one), 'revisions')).sort())
      .toEqual([created.revision.revisionId, expected.revisionId].map((id) => `${id}.json`).sort());
  });

  it.skipIf(process.platform === 'win32')('cleans a validated pre-link temp after a successful install', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: 'pre-link 恢复',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const expected = buildCanonicalRevision(IDS.one, 2, '2026-08-01T01:00:00.000Z', 'v2', 'run-2');
    const target = savedWorkflowRevisionPath(dataDir, IDS.one, expected.revisionId);
    const preLinkLeftover = `${target}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(preLinkLeftover, `${canonicalJsonStringify(expected)}\n`, { mode: 0o600 });
    chmodSync(preLinkLeftover, 0o600);
    expect(lstatSync(preLinkLeftover).nlink).toBe(1);

    const recovered = await appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    });
    expect(recovered.metadata.latestRevision).toBe(expected.revisionId);
    expect(() => lstatSync(preLinkLeftover)).toThrow(/ENOENT/);
    expect(lstatSync(target).nlink).toBe(1);
  });

  it.skipIf(process.platform === 'win32')('cleans truncated private pre-link temps with and without a linked target', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '半写恢复',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const originRevision = JSON.parse(readFileSync(
      savedWorkflowRevisionPath(dataDir, IDS.one, created.revision.revisionId),
      'utf8',
    )) as StoredSavedWorkflowRevision;

    const v2 = buildCanonicalRevision(IDS.one, 2, '2026-08-01T01:00:00.000Z', 'v2', 'run-2');
    const v2Target = savedWorkflowRevisionPath(dataDir, IDS.one, v2.revisionId);
    const v2Encoded = `${canonicalJsonStringify(v2)}\n`;
    const v2Partial = `${v2Target}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(v2Partial, v2Encoded.slice(0, Math.floor(v2Encoded.length / 2)), { mode: 0o600 });
    chmodSync(v2Partial, 0o600);
    const v2Recovered = await appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    });
    expect(v2Recovered.metadata.latestRevision).toBe(v2.revisionId);
    expect(() => lstatSync(v2Partial)).toThrow(/ENOENT/);
    expect(lstatSync(v2Target).nlink).toBe(1);

    const v3 = buildCanonicalRevision(IDS.one, 3, '2026-08-01T02:00:00.000Z', 'v3', 'run-3');
    const v3Target = savedWorkflowRevisionPath(dataDir, IDS.one, v3.revisionId);
    const v3Encoded = `${canonicalJsonStringify(v3)}\n`;
    const v3Linked = `${v3Target}.${process.pid}.${randomUUID()}.tmp`;
    const v3Partial = `${v3Target}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(v3Linked, v3Encoded, { mode: 0o600 });
    chmodSync(v3Linked, 0o600);
    linkSync(v3Linked, v3Target);
    writeFileSync(v3Partial, v3Encoded.slice(0, Math.floor(v3Encoded.length / 2)), { mode: 0o600 });
    chmodSync(v3Partial, 0o600);
    expect(lstatSync(v3Target).nlink).toBe(2);
    const v3Recovered = await appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: v2.revisionId,
      revision: revisionDraft('v3', 'run-3'),
      publish: true,
      now: new Date('2026-08-01T02:00:00.000Z'),
    });
    expect(v3Recovered.metadata.latestRevision).toBe(v3.revisionId);
    expect(() => lstatSync(v3Linked)).toThrow(/ENOENT/);
    expect(() => lstatSync(v3Partial)).toThrow(/ENOENT/);
    expect(lstatSync(v3Target).nlink).toBe(1);
    await expect(verifyExactSavedWorkflowOrigin(dataDir, {
      expectedMetadata: created.metadata,
      expectedRevision: originRevision,
      createIfMissing: false,
    })).resolves.toMatchObject({ metadata: { latestRevision: v3.revisionId } });
  });

  it.skipIf(process.platform === 'win32')('rejects a foreign hardlink added after successful link without advancing metadata', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: 'link 后硬链',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const expected = buildCanonicalRevision(IDS.one, 2, '2026-08-01T01:00:00.000Z', 'v2', 'run-2');
    const target = savedWorkflowRevisionPath(dataDir, IDS.one, expected.revisionId);
    const outsideAlias = join(outsideDir, 'foreign-alias.json');
    const originalLink = fsPromises.link.bind(fsPromises);
    let injected = false;
    vi.spyOn(fsPromises, 'link').mockImplementation(async (existing: any, newPath: any) => {
      const result = await originalLink(existing, newPath);
      if (!injected && String(newPath).endsWith(`${expected.revisionId}.json`)) {
        injected = true;
        linkSync(target, outsideAlias);
      }
      return result;
    });

    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(injected).toBe(true);
    expect(lstatSync(target).nlink).toBe(2);
    expect(lstatSync(outsideAlias).ino).toBe(lstatSync(target).ino);
    expect((await readSavedWorkflowMetadata(dataDir, IDS.one)).latestRevision)
      .toBe(created.metadata.latestRevision);
  });

  it.skipIf(process.platform === 'win32')('fails a temp unlink error and recovers it on the next deterministic retry', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: 'unlink 失败恢复',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const expected = buildCanonicalRevision(IDS.one, 2, '2026-08-01T01:00:00.000Z', 'v2', 'run-2');
    const target = savedWorkflowRevisionPath(dataDir, IDS.one, expected.revisionId);
    const originalUnlink = fsPromises.unlink.bind(fsPromises);
    let failOnce = true;
    vi.spyOn(fsPromises, 'unlink').mockImplementation(async (path: any) => {
      if (failOnce && String(path).endsWith('.tmp')) {
        failOnce = false;
        const error = new Error('injected unlink EIO') as NodeJS.ErrnoException;
        error.code = 'EIO';
        throw error;
      }
      return (originalUnlink as any)(path);
    });
    const input = {
      actor: OWNER,
      expectedLatestRevision: created.metadata.latestRevision,
      revision: revisionDraft('v2', 'run-2'),
      publish: true,
      now: new Date('2026-08-01T01:00:00.000Z'),
    };
    await expect(appendSavedWorkflowRevision(dataDir, IDS.one, input))
      .rejects.toThrow(/injected unlink EIO/);
    expect(lstatSync(target).nlink).toBe(2);
    expect((await readSavedWorkflowMetadata(dataDir, IDS.one)).latestRevision)
      .toBe(created.metadata.latestRevision);

    const recovered = await appendSavedWorkflowRevision(dataDir, IDS.one, input);
    expect(recovered.metadata.latestRevision).toBe(expected.revisionId);
    expect(lstatSync(target).nlink).toBe(1);
  });
});

describe('v3 library-store follow-up: JSON data and dirent compatibility', () => {
  it('preserves constructor/prototype/__proto__ inside ordinary JSON defaults without polluting globals', async () => {
    const defaultValue = JSON.parse(`{
      "constructor": {"nested": "ordinary"},
      "prototype": {"nested": "ordinary"},
      "__proto__": {"nested": "ordinary"},
      "safe": 1
    }`);
    const revision = revisionDraft('json-default');
    revision.inputs = { config: { type: 'object', default: defaultValue } };
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: '历史 JSON 默认值',
      owner: OWNER,
      scope: { kind: 'global' },
      revision,
      now: new Date(EXACT_TIME),
    });
    const loaded = await readSavedWorkflowRevision(dataDir, IDS.one, created.revision.revisionId);
    const storedDefault = loaded.payload.inputs.config.default as Record<string, unknown>;
    for (const key of ['constructor', 'prototype', '__proto__']) {
      expect(Object.hasOwn(storedDefault, key)).toBe(true);
    }
    expect(storedDefault.safe).toBe(1);
    expect(({} as Record<string, unknown>).nested).toBeUndefined();
    const canonical = buildSavedWorkflowRevision(loaded.payload);
    expect(canonical.revisionId).toBe(created.revision.revisionId);
    expect(readFileSync(savedWorkflowRevisionPath(dataDir, IDS.one, created.revision.revisionId), 'utf8'))
      .toBe(`${canonicalJsonStringify(canonical)}\n`);
  });

  it('falls back to managed-path lstat checks for unknown dirent types', async () => {
    const created = await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: 'unknown dirent',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const realReaddir = fsPromises.readdir.bind(fsPromises);
    vi.spyOn(fsPromises, 'readdir').mockImplementation(async (path: any, options?: any) => {
      const entries = await (realReaddir as any)(path, options);
      if (!options?.withFileTypes) return entries;
      return entries.map((entry: any) => ({
        name: entry.name,
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFile: () => false,
      }));
    });

    const listed = await listSavedWorkflows(dataDir, { actor: OWNER });
    expect(listed.entries.map((entry) => entry.workflowId)).toEqual([IDS.one]);
    expect(listed.invalid).toEqual([]);
    const catalog = await listSavedWorkflowCatalog(dataDir);
    expect(catalog.entries.map((entry) => entry.workflowId)).toEqual([IDS.one]);
    expect(catalog.invalid).toEqual([]);
    const revisions = await listSavedWorkflowRevisions(dataDir, IDS.one);
    expect(revisions.map((entry) => entry.revisionId)).toEqual([created.revision.revisionId]);
    expect((await readSavedWorkflowMetadata(dataDir, IDS.one)).workflowId).toBe(IDS.one);
  });
});

describe('v3 library-store follow-up: P3 validation edges', () => {
  it('rejects unsafe exact humanVersion before creating the final directory', async () => {
    const revision = buildCanonicalRevision(
      IDS.one,
      Number.MAX_SAFE_INTEGER + 1,
      EXACT_TIME,
      'unsafe-version',
    );
    await expect(createOrRecoverExactSavedWorkflow(dataDir, {
      expectedMetadata: exactMetadataFor(IDS.one, revision),
      expectedRevision: revision,
    })).rejects.toThrow(/safe integer range/);
    expect(() => lstatSync(savedWorkflowDir(dataDir, IDS.one))).toThrow(/ENOENT/);
  });

  it('maps a workflow directory disappearing before final realpath to typed not-found', async () => {
    await createSavedWorkflow(dataDir, {
      workflowId: IDS.one,
      displayName: 'realpath race',
      owner: OWNER,
      scope: { kind: 'global' },
      revision: revisionDraft('v1'),
      now: new Date(EXACT_TIME),
    });
    const workflowDir = savedWorkflowDir(dataDir, IDS.one);
    const originalRealpath = fsPromises.realpath.bind(fsPromises);
    let removed = false;
    vi.spyOn(fsPromises, 'realpath').mockImplementation(async (path: any) => {
      if (!removed && String(path) === workflowDir) {
        removed = true;
        rmSync(workflowDir, { recursive: true, force: true });
      }
      return (originalRealpath as any)(path);
    });
    await expect(readSavedWorkflowMetadata(dataDir, IDS.one))
      .rejects.toBeInstanceOf(SavedWorkflowNotFoundError);
    expect(removed).toBe(true);
  });
});
