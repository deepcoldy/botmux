import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { canonicalJsonStringify } from '../src/utils/canonical-json.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { appendEvent } from '../src/workflows/v3/journal.js';
import { writeGrillState } from '../src/workflows/v3/grill-state.js';
import {
  SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
  buildSavedWorkflowRevision,
  computeSavedWorkflowGateDigest,
  validateSavedWorkflowMetadata,
  type SavedWorkflowOwner,
  type SavedWorkflowRevisionDraft,
  type V3DagTemplate,
} from '../src/workflows/v3/library-schema.js';
import {
  SavedWorkflowConflictError,
  listSavedWorkflowRevisions,
  readSavedWorkflowMetadata,
  savedWorkflowDir,
  savedWorkflowMetadataPath,
  savedWorkflowRevisionPath,
  workflowLibraryRoot,
} from '../src/workflows/v3/library-store.js';
import {
  SavedWorkflowServiceError,
  commitDashboardSave,
  planDashboardRunSave,
  resolveOwnedTerminalRunDir,
  saveTerminalRunAsWorkflow,
  saveTerminalRunAsWorkflowIdempotent,
  savedWorkflowIdForSourceRun,
  type DashboardSavePlan,
} from '../src/workflows/v3/library-service.js';
import {
  artifactRef,
  loadAuthorizedV3Run,
  makeAdHocRunEnvelope,
  publishRunEnvelopeOnce,
} from '../src/workflows/v3/run-envelope.js';

const OWNER: SavedWorkflowOwner = { openId: 'ou_owner', larkAppId: 'cli_test' };
const OTHER: SavedWorkflowOwner = { openId: 'ou_other', larkAppId: 'cli_test' };

function actorContext(
  actor: SavedWorkflowOwner = OWNER,
  chatId = 'oc_a',
) {
  return {
    actor,
    chatId,
    chatType: 'group' as const,
    rootMessageId: 'om_root',
    sessionId: 'session-1',
  };
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf-8');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeDashboardRevision(
  runId: string,
  opts: { withProvenance?: boolean; goal?: string } = {},
): SavedWorkflowRevisionDraft {
  const dagTemplate: V3DagTemplate = {
    schemaVersion: 2,
    nodes: [{
      id: 'work',
      type: 'goal',
      goal: opts.goal ?? 'generate summary report',
      bot: 'cli_test',
      depends: [],
      inputs: [],
      humanGate: null,
    }],
  };
  return {
    sourceRunId: runId,
    inputs: {},
    contextRefs: [],
    specTemplate: {
      schemaVersion: 1,
      title: 'Dashboard Template',
      requirement: 'produce summary report',
      nodes: [{
        sketchId: 'work',
        goal: opts.goal ?? 'generate summary report',
        input_needs: [],
        expected_outputs: ['report.md'],
        acceptance: 'report ready',
        risk_gate: false,
        unknowns: [],
      }],
    },
    specStatus: 'current',
    dagTemplate,
    safety: {
      gateDigest: computeSavedWorkflowGateDigest(dagTemplate),
      sideEffects: [],
    },
    ...(opts.withProvenance === false
      ? {}
      : {
          provenance: {
            kind: 'dashboard_run' as const,
            runId,
            runtimeRevisions: 0,
            botChanges: [],
          },
        }),
  };
}

function makeDashboardPlan(
  runId = 'dash-run-001',
  opts: { publish?: boolean; withProvenance?: boolean; displayName?: string; goal?: string } = {},
): DashboardSavePlan {
  return {
    displayName: opts.displayName ?? 'Dashboard Template',
    revision: makeDashboardRevision(runId, {
      withProvenance: opts.withProvenance,
      goal: opts.goal,
    }),
    publish: opts.publish ?? true,
    sourceStatus: opts.publish === false ? 'failed' : 'succeeded',
    lintWarnings: [],
    runtimeRevisions: 0,
    botChanges: [],
  };
}

function seedTerminalRun(
  baseDir: string,
  opts: {
    runId: string;
    owner?: SavedWorkflowOwner;
    chatId?: string;
    title?: string;
    status?: 'succeeded' | 'failed' | 'blocked';
    sealed?: boolean;
  },
): string {
  const actor = opts.owner ?? OWNER;
  const runDir = join(baseDir, opts.runId);
  mkdirSync(runDir, { recursive: true });
  const dag = {
    schemaVersion: 2,
    runId: opts.runId,
    nodes: [{ id: 'work', type: 'goal', goal: 'write report', bot: actor.larkAppId, depends: [], inputs: [] }],
  };
  const spec = {
    schemaVersion: 1,
    runId: opts.runId,
    title: opts.title ?? '周报',
    requirement: 'write a report',
    nodes: [{
      sketchId: 'work',
      goal: 'write report',
      input_needs: [],
      expected_outputs: ['report.md'],
      acceptance: 'report exists',
      risk_gate: false,
      unknowns: [],
    }],
  };
  writeJson(join(runDir, 'dag.json'), dag);
  writeJson(join(runDir, 'spec.json'), spec);
  writeJson(join(runDir, 'bots.snapshot.json'), {
    [actor.larkAppId]: { larkAppId: actor.larkAppId, cliId: 'claude-code', workingDir: '/source' },
  });
  const binding = {
    larkAppId: actor.larkAppId,
    chatId: opts.chatId ?? 'oc_a',
    chatType: 'group' as const,
    rootMessageId: 'om_source',
    ownerOpenId: actor.openId,
  };
  if (opts.sealed !== false) {
    publishRunEnvelopeOnce(runDir, makeAdHocRunEnvelope({
      runId: opts.runId,
      createdAt: '2026-07-10T08:00:00.000Z',
      authorizedAt: '2026-07-10T08:01:00.000Z',
      chatBinding: binding,
      artifacts: {
        dag: artifactRef(runDir, 'dag.json'),
        spec: artifactRef(runDir, 'spec.json'),
        botSnapshots: artifactRef(runDir, 'bots.snapshot.json'),
      },
    }));
  } else {
    writeGrillState(runDir, {
      schemaVersion: 1,
      runId: opts.runId,
      goal: 'legacy report',
      status: 'dag_approved',
      createdAt: '2026-07-10T08:00:00.000Z',
      updatedAt: '2026-07-10T08:01:00.000Z',
      specPath: join(runDir, 'spec.md'),
      specJsonPath: join(runDir, 'spec.json'),
      dagPath: join(runDir, 'dag.json'),
      chatBinding: binding,
    });
  }
  const journal = join(runDir, 'journal.ndjson');
  appendEvent(journal, { type: 'runStarted', runId: opts.runId });
  const status = opts.status ?? 'succeeded';
  if (status === 'succeeded') appendEvent(journal, { type: 'runSucceeded' });
  else if (status === 'failed') appendEvent(journal, { type: 'runFailed', failedNodeId: 'work' });
  else appendEvent(journal, { type: 'runBlocked', blockedNodeId: 'work' });
  return runDir;
}

function writeCommittedWorkflowInPlace(input: {
  dataDir: string;
  workflowId: string;
  displayName: string;
  owner: SavedWorkflowOwner;
  scope: { kind: 'global' } | { kind: 'chat'; chatId: string };
  revision: SavedWorkflowRevisionDraft;
  publish: boolean;
  now: Date;
}): void {
  const dir = savedWorkflowDir(input.dataDir, input.workflowId);
  const revDir = join(dir, 'revisions');
  mkdirSync(revDir, { recursive: true, mode: 0o700 });
  const nowIso = input.now.toISOString();
  const stored = buildSavedWorkflowRevision({
    ...input.revision,
    workflowId: input.workflowId,
    humanVersion: 1,
    createdAt: nowIso,
    createdBy: input.owner,
  });
  const metadata = validateSavedWorkflowMetadata({
    schemaVersion: SAVED_WORKFLOW_METADATA_SCHEMA_VERSION,
    workflowId: input.workflowId,
    displayName: input.displayName,
    aliases: [],
    owner: input.owner,
    scope: input.scope,
    status: input.publish ? 'active' : 'draft',
    latestRevision: stored.revisionId,
    ...(input.publish ? { publishedRevision: stored.revisionId } : {}),
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  writeFileSync(
    savedWorkflowRevisionPath(input.dataDir, input.workflowId, stored.revisionId),
    `${canonicalJsonStringify(stored)}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    savedWorkflowMetadataPath(input.dataDir, input.workflowId),
    `${canonicalJsonStringify(metadata)}\n`,
    { mode: 0o600 },
  );
}

let root: string;
let dataDir: string;
let sourceDir: string;
let outsideDir: string;
const chmodRestore: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'v3-library-hardening-'));
  dataDir = join(root, 'data');
  sourceDir = join(root, 'source-runs');
  outsideDir = join(root, 'outside');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(sourceDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
});

afterEach(() => {
  for (const dir of chmodRestore.splice(0)) {
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
  }
  rmSync(root, { recursive: true, force: true });
});

describe('1. workflowId / newWorkflowId path traversal hardening', () => {
  it.each([
    '/../../escape',
    '../escape',
    'wf_short',
    '',
    'wf_1234567890abcdef1234567890abcdef/../escape',
  ])('commitDashboardSave rejects malformed newWorkflowId %j with invalid_context without creating any external lock', async (badId) => {
    const plan = makeDashboardPlan();
    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan,
      newWorkflowId: badId,
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'invalid_context',
    });

    const lockFilesInRoot = readdirSync(root).filter((name) => name.includes('.lock') || name.includes('escape'));
    const lockFilesInData = readdirSync(dataDir).filter((name) => name.includes('.lock') || name.includes('escape'));
    expect(lockFilesInRoot).toEqual([]);
    expect(lockFilesInData).toEqual([]);
    expect(existsSync(join(root, 'escape.lock'))).toBe(false);
    expect(existsSync(join(dataDir, 'escape.lock'))).toBe(false);
    expect(existsSync(workflowLibraryRoot(dataDir))).toBe(false);
  });

  it('saveTerminalRunAsWorkflow rejects malformed append workflowId with standardized not_found', async () => {
    const runDir = seedTerminalRun(sourceDir, { runId: 'run-append-invalid-id' });
    for (const badId of ['../escape', '/../../escape', 'wf_short', '']) {
      await expect(saveTerminalRunAsWorkflow({
        dataDir,
        runDir,
        context: actorContext(),
        workflowId: badId,
      })).rejects.toMatchObject({
        name: 'SavedWorkflowServiceError',
        code: 'not_found',
      });
    }
    expect(existsSync(join(root, 'escape.lock'))).toBe(false);
  });

  it('commitDashboardSave rejects malformed append workflowId with not_found and creates no lock files', async () => {
    const plan = makeDashboardPlan();
    for (const badId of ['../escape', '/../../escape', 'wf_short']) {
      await expect(commitDashboardSave({
        dataDir,
        actor: OWNER,
        plan,
        workflowId: badId,
      })).rejects.toMatchObject({
        name: 'SavedWorkflowServiceError',
        code: 'not_found',
      });
    }
    expect(readdirSync(root).filter((name) => name.includes('.lock'))).toEqual([]);
    expect(existsSync(workflowLibraryRoot(dataDir))).toBe(false);
  });
});

describe('2. cross-lock-domain rm race & symlink directory hardening', () => {
  it('commitDashboardSave waits for .mutation-<id> instead of rm-ing an active creator directory and converges idempotently', async () => {
    const workflowId = 'wf_11111111111111111111111111111111';
    const plan = makeDashboardPlan('dash-race-001');
    const now = new Date('2026-07-10T10:00:00.000Z');
    const libRoot = workflowLibraryRoot(dataDir);
    mkdirSync(libRoot, { recursive: true, mode: 0o700 });
    const dir = savedWorkflowDir(dataDir, workflowId);
    const sentinelPath = join(dir, 'revisions', '.in-progress-marker');

    let concurrentSavePromise!: Promise<Awaited<ReturnType<typeof commitDashboardSave>>>;
    let sentinelIntactWhileLocked = false;

    await withFileLock(join(libRoot, `.mutation-${workflowId}`), async () => {
      // Simulate process A inside createSavedWorkflow: directory created,
      // revision in progress, metadata.json not yet written.
      mkdirSync(join(dir, 'revisions'), { recursive: true, mode: 0o700 });
      writeFileSync(sentinelPath, 'active-writer', 'utf-8');

      // Process B enters commitDashboardSave concurrently.
      concurrentSavePromise = commitDashboardSave({
        dataDir,
        actor: OWNER,
        plan,
        newWorkflowId: workflowId,
        now,
      });

      // Give process B ample time to reach remnant cleanup. Without
      // .mutation-<id> synchronization it would immediately fs.rm(dir).
      await sleep(150);
      sentinelIntactWhileLocked = existsSync(dir) && existsSync(sentinelPath);

      // Process A finishes writing the canonical revision & metadata commit marker.
      unlinkSync(sentinelPath);
      writeCommittedWorkflowInPlace({
        dataDir,
        workflowId,
        displayName: plan.displayName,
        owner: OWNER,
        scope: { kind: 'global' },
        revision: plan.revision,
        publish: plan.publish,
        now,
      });
    });

    expect(sentinelIntactWhileLocked).toBe(true);
    const result = await concurrentSavePromise;
    expect(result.created).toBe(false);
    expect(result.metadata.workflowId).toBe(workflowId);
    expect(await listSavedWorkflowRevisions(dataDir, workflowId)).toHaveLength(1);
  });

  it('saveTerminalRunAsWorkflowIdempotent synchronizes remnant cleanup under .mutation-<id> and converges idempotently', async () => {
    const runDir = seedTerminalRun(sourceDir, { runId: 'terminal-race-001', title: '并发周报' });
    const loaded = loadAuthorizedV3Run(runDir);
    const workflowId = savedWorkflowIdForSourceRun(loaded);
    const now = new Date('2026-07-10T10:00:00.000Z');
    const libRoot = workflowLibraryRoot(dataDir);
    mkdirSync(libRoot, { recursive: true, mode: 0o700 });
    const dir = savedWorkflowDir(dataDir, workflowId);
    const sentinelPath = join(dir, 'revisions', '.in-progress-marker');

    // Compile the exact revision once via an isolated scratch dataDir so our
    // simulated creator writes byte-identical canonical content.
    const scratchData = join(root, 'scratch-data');
    mkdirSync(scratchData, { recursive: true });
    const reference = await saveTerminalRunAsWorkflowIdempotent({
      dataDir: scratchData,
      runDir,
      context: actorContext(),
      now,
    });
    const refPayload = reference.revision.payload;
    const expectedDraft: SavedWorkflowRevisionDraft = {
      ...(refPayload.sourceRunId ? { sourceRunId: refPayload.sourceRunId } : {}),
      inputs: refPayload.inputs,
      contextRefs: refPayload.contextRefs,
      specTemplate: refPayload.specTemplate,
      specStatus: refPayload.specStatus,
      dagTemplate: refPayload.dagTemplate,
      safety: refPayload.safety,
    };

    let concurrentSavePromise!: Promise<Awaited<ReturnType<typeof saveTerminalRunAsWorkflowIdempotent>>>;
    let sentinelIntactWhileLocked = false;

    await withFileLock(join(libRoot, `.mutation-${workflowId}`), async () => {
      mkdirSync(join(dir, 'revisions'), { recursive: true, mode: 0o700 });
      writeFileSync(sentinelPath, 'active-writer', 'utf-8');

      concurrentSavePromise = saveTerminalRunAsWorkflowIdempotent({
        dataDir,
        runDir,
        context: actorContext(),
        now,
      });

      await sleep(150);
      sentinelIntactWhileLocked = existsSync(dir) && existsSync(sentinelPath);

      unlinkSync(sentinelPath);
      writeCommittedWorkflowInPlace({
        dataDir,
        workflowId,
        displayName: reference.metadata.displayName,
        owner: OWNER,
        scope: { kind: 'chat', chatId: 'oc_a' },
        revision: expectedDraft,
        publish: true,
        now,
      });
    });

    expect(sentinelIntactWhileLocked).toBe(true);
    const result = await concurrentSavePromise;
    expect(result.created).toBe(false);
    expect(result.metadata.workflowId).toBe(workflowId);
  });

  it('safely cleans up an orphaned uncommitted directory when no creator holds .mutation-<id>', async () => {
    const workflowId = 'wf_22222222222222222222222222222222';
    const dir = savedWorkflowDir(dataDir, workflowId);
    mkdirSync(join(dir, 'revisions'), { recursive: true, mode: 0o700 });

    const written = await commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: makeDashboardPlan('dash-orphan-001'),
      newWorkflowId: workflowId,
    });
    expect(written.created).toBe(true);
    expect(written.metadata.workflowId).toBe(workflowId);
  });

  it('refuses dangling and external-target symlinks at workflow directory without deleting or following them', async () => {
    const libRoot = workflowLibraryRoot(dataDir);
    mkdirSync(libRoot, { recursive: true, mode: 0o700 });

    // (a) Dangling symlink
    const danglingId = 'wf_33333333333333333333333333333333';
    const danglingPath = savedWorkflowDir(dataDir, danglingId);
    symlinkSync(join(outsideDir, 'does-not-exist'), danglingPath);

    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: makeDashboardPlan('dash-dangling-001'),
      newWorkflowId: danglingId,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(lstatSync(danglingPath).isSymbolicLink()).toBe(true);

    // (b) Symlink pointing to an external directory containing files
    const externalTarget = join(outsideDir, 'precious-external-dir');
    mkdirSync(externalTarget, { recursive: true });
    writeFileSync(join(externalTarget, 'keep.txt'), 'do-not-delete', 'utf-8');
    const externalId = 'wf_44444444444444444444444444444444';
    const externalLink = savedWorkflowDir(dataDir, externalId);
    symlinkSync(externalTarget, externalLink);

    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: makeDashboardPlan('dash-ext-link-001'),
      newWorkflowId: externalId,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(lstatSync(externalLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(externalTarget, 'keep.txt'), 'utf-8')).toBe('do-not-delete');

    // (c) Symlink on terminal idempotent save path pointing to external dir
    const runDir = seedTerminalRun(sourceDir, { runId: 'terminal-symlink-001' });
    const termWfId = savedWorkflowIdForSourceRun(loadAuthorizedV3Run(runDir));
    const termLink = savedWorkflowDir(dataDir, termWfId);
    symlinkSync(externalTarget, termLink);

    await expect(saveTerminalRunAsWorkflowIdempotent({
      dataDir,
      runDir,
      context: actorContext(),
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
    expect(lstatSync(termLink).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(externalTarget, 'keep.txt'), 'utf-8')).toBe('do-not-delete');
  });
});

describe('3. runDir & artifact symlink escape + zero lock pollution on foreign runs', () => {
  it('blocks symlinked runDir escape in resolveOwnedTerminalRunDir, saveTerminalRunAsWorkflow, and planDashboardRunSave', async () => {
    const outsideRunId = 'escaped-run-001';
    const outsideRunDir = seedTerminalRun(outsideDir, { runId: outsideRunId });
    const linkedRunDir = join(sourceDir, outsideRunId);
    symlinkSync(outsideRunDir, linkedRunDir);

    await expect(resolveOwnedTerminalRunDir({
      baseDir: sourceDir,
      source: outsideRunId,
      context: actorContext(),
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'invalid_context',
    });

    await expect(resolveOwnedTerminalRunDir({
      baseDir: sourceDir,
      source: 'last',
      context: actorContext(),
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'not_found',
    });

    await expect(saveTerminalRunAsWorkflow({
      dataDir,
      runDir: linkedRunDir,
      context: actorContext(),
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'invalid_context',
    });

    expect(() => planDashboardRunSave({
      runDir: linkedRunDir,
      actor: OWNER,
    })).toThrow(SavedWorkflowServiceError);
    try {
      planDashboardRunSave({ runDir: linkedRunDir, actor: OWNER });
    } catch (err) {
      expect((err as SavedWorkflowServiceError).code).toBe('invalid_context');
    }
  });

  it('rejects symlinked artifacts during legacy sealing and wraps corrupt JSON as invalid_context', async () => {
    const runId = 'legacy-symlink-spec';
    const runDir = seedTerminalRun(sourceDir, { runId, sealed: false });
    const externalSpec = join(outsideDir, 'external-spec.json');
    writeFileSync(externalSpec, readFileSync(join(runDir, 'spec.json'), 'utf-8'), 'utf-8');
    unlinkSync(join(runDir, 'spec.json'));
    symlinkSync(externalSpec, join(runDir, 'spec.json'));

    await expect(resolveOwnedTerminalRunDir({
      baseDir: sourceDir,
      source: runId,
      context: actorContext(),
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'invalid_context',
    });
    expect(existsSync(join(runDir, 'run.json'))).toBe(false);

    // Corrupt JSON in spec.json must produce SavedWorkflowServiceError('invalid_context'),
    // not an unwrapped SyntaxError.
    const badJsonRunId = 'legacy-corrupt-json';
    const badJsonDir = seedTerminalRun(sourceDir, { runId: badJsonRunId, sealed: false });
    writeFileSync(join(badJsonDir, 'spec.json'), '{not-valid-json', 'utf-8');

    await expect(resolveOwnedTerminalRunDir({
      baseDir: sourceDir,
      source: badJsonRunId,
      context: actorContext(),
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'invalid_context',
    });
    expect(existsSync(join(badJsonDir, 'run.json'))).toBe(false);

    // Symlinked journal.ndjson on a sealed run must also be rejected.
    const journalLinkRunId = 'sealed-symlink-journal';
    const journalLinkDir = seedTerminalRun(sourceDir, { runId: journalLinkRunId, sealed: true });
    const externalJournal = join(outsideDir, 'ext-journal.ndjson');
    writeFileSync(externalJournal, readFileSync(join(journalLinkDir, 'journal.ndjson'), 'utf-8'), 'utf-8');
    unlinkSync(join(journalLinkDir, 'journal.ndjson'));
    symlinkSync(externalJournal, join(journalLinkDir, 'journal.ndjson'));

    expect(() => planDashboardRunSave({ runDir: journalLinkDir, actor: OWNER })).toThrow(SavedWorkflowServiceError);
    await expect(saveTerminalRunAsWorkflow({
      dataDir,
      runDir: journalLinkDir,
      context: actorContext(),
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'invalid_context',
    });
  });

  it('resolveOwnedTerminalRunDir("last") never creates locks or blocks on foreign unsealed run directories', async () => {
    const ownedDir = seedTerminalRun(sourceDir, { runId: 'a-owned-run', owner: OWNER, sealed: true });
    const lockedForeignDir = seedTerminalRun(sourceDir, { runId: 'z-foreign-locked', owner: OTHER, sealed: false });
    const readOnlyForeignDir = seedTerminalRun(sourceDir, { runId: 'z-foreign-ro', owner: OTHER, sealed: false });

    const beforeReadOnlyEntries = readdirSync(readOnlyForeignDir).sort();
    chmodSync(readOnlyForeignDir, 0o500);
    chmodRestore.push(readOnlyForeignDir);

    // Hold a live lock on the foreign directory's run.json. If `'last'` took
    // withFileLockSync before checking ownership, it would synchronously stall
    // the event loop for MAX_WAIT_MS (5000ms) on Atomics.wait.
    let resolvedDir = '';
    let elapsedMs = 0;
    await withFileLock(join(lockedForeignDir, 'run.json'), async () => {
      const start = Date.now();
      resolvedDir = await resolveOwnedTerminalRunDir({
        baseDir: sourceDir,
        source: 'last',
        context: actorContext(OWNER),
      });
      elapsedMs = Date.now() - start;
    });

    expect(resolvedDir).toBe(ownedDir);
    expect(elapsedMs).toBeLessThan(1_000);
    expect(existsSync(join(lockedForeignDir, 'run.json'))).toBe(false);
    expect(existsSync(join(readOnlyForeignDir, 'run.json'))).toBe(false);
    expect(existsSync(join(readOnlyForeignDir, 'run.json.lock'))).toBe(false);
    expect(readdirSync(readOnlyForeignDir).sort()).toEqual(beforeReadOnlyEntries);
  });
});

describe('4. Dashboard save/append idempotency & state-machine invariants', () => {
  it('fails closed with invalid_context when appendRequest is passed without revision provenance', async () => {
    const created = await commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: makeDashboardPlan('dash-init-001'),
    });

    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      workflowId: created.metadata.workflowId,
      plan: makeDashboardPlan('dash-no-prov-001', { withProvenance: false, goal: 'updated goal' }),
      appendRequest: { sourceKind: 'run', sourceId: 'dash-no-prov-001', requestKey: 'req-missing-prov' },
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'invalid_context',
    });

    expect(await listSavedWorkflowRevisions(dataDir, created.metadata.workflowId)).toHaveLength(1);
  });

  it('rejects newWorkflowId idempotent replay when existing workflow was archived, changed to chat scope, or differs in publish state', async () => {
    // (a) Archived workflow must not be returned as an idempotent create replay.
    const wfArchived = 'wf_55555555555555555555555555555555';
    const planA = makeDashboardPlan('dash-state-a', { publish: true });
    await commitDashboardSave({ dataDir, actor: OWNER, plan: planA, newWorkflowId: wfArchived });
    const metaA = await readSavedWorkflowMetadata(dataDir, wfArchived);
    writeFileSync(
      savedWorkflowMetadataPath(dataDir, wfArchived),
      `${canonicalJsonStringify({ ...metaA, status: 'archived' })}\n`,
    );
    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: planA,
      newWorkflowId: wfArchived,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // (b) Non-global (chat-scoped) workflow must not satisfy a global dashboard create replay.
    const wfChat = 'wf_66666666666666666666666666666666';
    const planB = makeDashboardPlan('dash-state-b', { publish: true });
    await commitDashboardSave({ dataDir, actor: OWNER, plan: planB, newWorkflowId: wfChat });
    const metaB = await readSavedWorkflowMetadata(dataDir, wfChat);
    writeFileSync(
      savedWorkflowMetadataPath(dataDir, wfChat),
      `${canonicalJsonStringify({ ...metaB, scope: { kind: 'chat', chatId: 'oc_other' } })}\n`,
    );
    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: planB,
      newWorkflowId: wfChat,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    // (c) Publish state mismatch (active vs draft in both directions).
    const wfActive = 'wf_77777777777777777777777777777777';
    const activePlan = makeDashboardPlan('dash-state-c', { publish: true });
    await commitDashboardSave({ dataDir, actor: OWNER, plan: activePlan, newWorkflowId: wfActive });
    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: { ...activePlan, publish: false },
      newWorkflowId: wfActive,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);

    const wfDraft = 'wf_88888888888888888888888888888888';
    const draftPlan = makeDashboardPlan('dash-state-d', { publish: false });
    const createdDraft = await commitDashboardSave({ dataDir, actor: OWNER, plan: draftPlan, newWorkflowId: wfDraft });
    expect(createdDraft.created).toBe(true);
    expect(createdDraft.metadata.status).toBe('draft');
    // Same publish=false retries cleanly.
    const replayedDraft = await commitDashboardSave({ dataDir, actor: OWNER, plan: draftPlan, newWorkflowId: wfDraft });
    expect(replayedDraft.created).toBe(false);
    // Switching to publish=true conflicts instead of silently returning draft.
    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: { ...draftPlan, publish: true },
      newWorkflowId: wfDraft,
    })).rejects.toBeInstanceOf(SavedWorkflowConflictError);
  });

  it('rejects append replay after archive or scope change, including inside the append-lock TOCTOU window', async () => {
    const created = await commitDashboardSave({
      dataDir,
      actor: OWNER,
      plan: makeDashboardPlan('dash-append-base'),
    });
    const workflowId = created.metadata.workflowId;
    const appendPlan = makeDashboardPlan('dash-append-v2', { goal: 'v2 goal' });
    const appendRequest = { sourceKind: 'run' as const, sourceId: 'dash-append-v2', requestKey: 'req-append-toctou' };

    const appended = await commitDashboardSave({
      dataDir,
      actor: OWNER,
      workflowId,
      plan: appendPlan,
      appendRequest,
    });
    expect(appended.created).toBe(false);
    expect(appended.revision.payload.humanVersion).toBe(2);

    // Sanity check: while active & global, retry replays cleanly.
    const replay = await commitDashboardSave({
      dataDir,
      actor: OWNER,
      workflowId,
      plan: appendPlan,
      appendRequest,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.revision.revisionId).toBe(appended.revision.revisionId);

    // Direct replay rejection when scope switched to chat.
    const activeMeta = await readSavedWorkflowMetadata(dataDir, workflowId);
    writeFileSync(
      savedWorkflowMetadataPath(dataDir, workflowId),
      `${canonicalJsonStringify({ ...activeMeta, scope: { kind: 'chat', chatId: 'oc_chat' } })}\n`,
    );
    await expect(commitDashboardSave({
      dataDir,
      actor: OWNER,
      workflowId,
      plan: appendPlan,
      appendRequest,
    })).rejects.toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'scope_mismatch',
    });

    // Restore global + active, then exercise the real in-lock TOCTOU window:
    // hold .dashboard-append-<id> while the caller passes the pre-lock
    // loadDashboardAppendTarget check, flip scope to chat under the lock, and
    // verify the in-lock recheck rejects replay AND rejects non-idempotent append.
    writeFileSync(
      savedWorkflowMetadataPath(dataDir, workflowId),
      `${canonicalJsonStringify(activeMeta)}\n`,
    );
    const appendLockPath = join(workflowLibraryRoot(dataDir), `.dashboard-append-${workflowId}`);
    let toctouReplayErr!: Promise<unknown>;
    let toctouPlainAppendErr!: Promise<unknown>;

    await withFileLock(appendLockPath, async () => {
      toctouReplayErr = commitDashboardSave({
        dataDir,
        actor: OWNER,
        workflowId,
        plan: appendPlan,
        appendRequest,
      }).then(() => undefined, (err) => err);
      toctouPlainAppendErr = commitDashboardSave({
        dataDir,
        actor: OWNER,
        workflowId,
        plan: makeDashboardPlan('dash-append-v3', { goal: 'v3 goal' }),
      }).then(() => undefined, (err) => err);

      // Allow both calls to complete preflight loadDashboardAppendTarget and
      // park on .dashboard-append-<id>.
      await sleep(120);

      writeFileSync(
        savedWorkflowMetadataPath(dataDir, workflowId),
        `${canonicalJsonStringify({ ...activeMeta, scope: { kind: 'chat', chatId: 'oc_chat' } })}\n`,
      );
    });

    expect(await toctouReplayErr).toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'scope_mismatch',
    });
    expect(await toctouPlainAppendErr).toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'scope_mismatch',
    });
    expect(await listSavedWorkflowRevisions(dataDir, workflowId)).toHaveLength(2);

    // Same in-lock TOCTOU check for archiving during replay.
    writeFileSync(
      savedWorkflowMetadataPath(dataDir, workflowId),
      `${canonicalJsonStringify(activeMeta)}\n`,
    );
    let toctouArchiveErr!: Promise<unknown>;
    await withFileLock(appendLockPath, async () => {
      toctouArchiveErr = commitDashboardSave({
        dataDir,
        actor: OWNER,
        workflowId,
        plan: appendPlan,
        appendRequest,
      }).then(() => undefined, (err) => err);
      await sleep(120);
      writeFileSync(
        savedWorkflowMetadataPath(dataDir, workflowId),
        `${canonicalJsonStringify({ ...activeMeta, status: 'archived' })}\n`,
      );
    });

    expect(await toctouArchiveErr).toMatchObject({
      name: 'SavedWorkflowServiceError',
      code: 'not_found',
    });
    expect(await listSavedWorkflowRevisions(dataDir, workflowId)).toHaveLength(2);
  });
});
