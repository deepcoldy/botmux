import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { canonicalJsonStringify } from '../src/utils/canonical-json.js';
import {
  V2RunArchiveError,
  commitV2RunArchive,
  planV2RunArchive,
  retireV2RunSource,
  verifyV2RunArchive,
} from '../src/workflows/migration/v2-run-archive.js';
import {
  V2_RUN_ARCHIVE_COMMIT_SCHEMA_VERSION,
  V2_RUN_ARCHIVE_KIND,
  V2_RUN_ARCHIVE_SCHEMA_VERSION,
  archiveDirectoryName,
  sha256Ref,
  v2RunArchiveId,
  type V2RunArchiveContent,
  type V2RunArchiveManifest,
} from '../src/workflows/migration/v2-run-archive-schema.js';

const SHA = `sha256:${'b'.repeat(64)}`;
const OUTPUT_REF = { outputHash: SHA, outputBytes: 0, outputSchemaVersion: 1 };

function seedTerminalRun(
  targetRunsDir: string,
  runId = 'run-ok',
  options?: { extraInitiator?: string; extraEvents?: number },
): string {
  const runDir = join(targetRunsDir, runId);
  mkdirSync(join(runDir, 'blobs'), { recursive: true });
  writeFileSync(join(runDir, 'workflow.json'), '{"legacyFixture":true}\n', 'utf-8');

  const events: Array<Record<string, unknown>> = [
    {
      eventId: `${runId}-1`,
      runId,
      timestamp: 1,
      schemaVersion: 1,
      actor: 'scheduler',
      type: 'runCreated',
      payload: {
        workflowId: 'archive-demo',
        revisionId: 'rev-fixture',
        inputRef: OUTPUT_REF,
        initiator: options?.extraInitiator ?? 'ou_test',
      },
    },
  ];

  const extraEvents = options?.extraEvents ?? 0;
  for (let i = 0; i < extraEvents; i++) {
    events.push({
      eventId: `${runId}-${events.length + 1}`,
      runId,
      timestamp: events.length + 1,
      schemaVersion: 1,
      actor: 'scheduler',
      type: 'nodeSkipped',
      payload: {
        nodeId: `node-${i}-中文边界🚀`,
        conditionEventId: `${runId}-1-${'界'.repeat(40)}`,
      },
    });
  }

  events.push({
    eventId: `${runId}-${events.length + 1}`,
    runId,
    timestamp: events.length + 1,
    schemaVersion: 1,
    actor: 'scheduler',
    type: 'runSucceeded',
    payload: { outputRef: OUTPUT_REF },
  });

  writeFileSync(
    join(runDir, 'events.ndjson'),
    `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    'utf-8',
  );
  return runDir;
}

function buildCraftedArchive(
  archiveBaseDir: string,
  content: V2RunArchiveContent,
  files: Record<string, Buffer>,
  sourceRunsDir: string,
): string {
  const archiveId = v2RunArchiveId(content);
  const archiveDir = join(archiveBaseDir, archiveDirectoryName(archiveId));
  mkdirSync(archiveBaseDir, { recursive: true, mode: 0o700 });
  chmodSync(archiveBaseDir, 0o700);
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  chmodSync(archiveDir, 0o700);

  for (const dir of content.payloadDirectories) {
    const abs = join(archiveDir, ...dir.split('/'));
    mkdirSync(abs, { recursive: true, mode: 0o700 });
    chmodSync(abs, 0o700);
  }
  for (const [relPath, bytes] of Object.entries(files)) {
    const abs = join(archiveDir, ...relPath.split('/'));
    writeFileSync(abs, bytes, { mode: 0o600 });
    chmodSync(abs, 0o600);
  }

  const manifest: V2RunArchiveManifest = {
    schemaVersion: V2_RUN_ARCHIVE_SCHEMA_VERSION,
    kind: V2_RUN_ARCHIVE_KIND,
    archiveId,
    createdAt: '2026-07-11T00:00:00.000Z',
    sourceRunsDir,
    containsSensitiveData: true,
    content,
  };
  const manifestBytes = Buffer.from(`${canonicalJsonStringify(manifest)}\n`, 'utf-8');
  const manifestPath = join(archiveDir, 'manifest.json');
  writeFileSync(manifestPath, manifestBytes, { mode: 0o600 });
  chmodSync(manifestPath, 0o600);

  const commitMarker = {
    schemaVersion: V2_RUN_ARCHIVE_COMMIT_SCHEMA_VERSION,
    archiveId,
    manifestSha256: sha256Ref(manifestBytes),
  };
  const commitPath = join(archiveDir, 'COMMITTED');
  writeFileSync(commitPath, `${canonicalJsonStringify(commitMarker)}\n`, { mode: 0o600 });
  chmodSync(commitPath, 0o600);

  return archiveDir;
}

describe('v2 workflow-run archive hardening', () => {
  let root: string;
  let runsDir: string;
  let archiveBaseDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-v2-archive-hardening-'));
    runsDir = join(root, 'workflow-runs');
    archiveBaseDir = join(root, 'archives');
    mkdirSync(runsDir, { recursive: true });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  describe('staging crash recovery and empty-shell reclamation', () => {
    it('reclaims empty staging directories left by crashes before stage.json or rmdir', async () => {
      seedTerminalRun(runsDir);
      mkdirSync(archiveBaseDir, { recursive: true, mode: 0o700 });
      chmodSync(archiveBaseDir, 0o700);
      const emptyShell = join(archiveBaseDir, '.staging-v2-run-archive-99999-deadbeef');
      mkdirSync(emptyShell, { mode: 0o700 });
      chmodSync(emptyShell, 0o700);

      const committed = await commitV2RunArchive({ runsDir, archiveBaseDir });
      expect(committed.reused).toBe(false);
      expect(committed.verification.staticVerified).toBe(true);
      expect(existsSync(emptyShell)).toBe(false);
      expect(readdirSync(archiveBaseDir).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    });

    it('still refuses non-empty staging directories lacking a valid ownership marker', async () => {
      seedTerminalRun(runsDir);
      mkdirSync(archiveBaseDir, { recursive: true, mode: 0o700 });
      chmodSync(archiveBaseDir, 0o700);
      const foreignStage = join(archiveBaseDir, '.staging-v2-run-archive-foreign');
      mkdirSync(foreignStage, { mode: 0o700 });
      chmodSync(foreignStage, 0o700);
      const foreignFile = join(foreignStage, 'unknown.txt');
      writeFileSync(foreignFile, 'do not delete', { mode: 0o600 });

      await expect(commitV2RunArchive({ runsDir, archiveBaseDir }))
        .rejects.toMatchObject({ code: 'UNKNOWN_STAGING_ENTRY' });
      expect(existsSync(foreignFile)).toBe(true);
    });

    it('reclaims owned staging directories after mid-commit crash and cleans staging cleanly on commit', async () => {
      seedTerminalRun(runsDir);
      await expect(commitV2RunArchive({
        runsDir,
        archiveBaseDir,
        onPhase(phase) {
          if (phase === 'after-copy') throw new Error('simulated-copy-crash');
        },
      })).rejects.toThrow('simulated-copy-crash');

      const stranded = readdirSync(archiveBaseDir).filter((name) => name.startsWith('.staging-'));
      expect(stranded.length).toBe(1);
      expect(existsSync(join(archiveBaseDir, stranded[0]!, 'stage.json'))).toBe(true);

      const committed = await commitV2RunArchive({ runsDir, archiveBaseDir });
      expect(committed.reused).toBe(false);
      expect(readdirSync(archiveBaseDir).filter((name) => name.startsWith('.staging-'))).toEqual([]);
    });
  });

  describe('pre-existing target protection and reuse source validation', () => {
    it('fails closed instead of overwriting an existing empty or manifest-less archive target directory', async () => {
      seedTerminalRun(runsDir);
      const plan = await planV2RunArchive({ runsDir });
      const targetDir = join(archiveBaseDir, archiveDirectoryName(v2RunArchiveId(plan.content)));
      mkdirSync(archiveBaseDir, { recursive: true, mode: 0o700 });
      chmodSync(archiveBaseDir, 0o700);

      // Case 1: existing empty directory at target content-address path
      mkdirSync(targetDir, { mode: 0o700 });
      chmodSync(targetDir, 0o700);
      await expect(commitV2RunArchive({ runsDir, archiveBaseDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_MANIFEST_UNREADABLE' });
      expect(readdirSync(targetDir)).toEqual([]);

      // Case 2: existing non-empty directory missing manifest.json
      const sentinel = join(targetDir, 'sentinel.txt');
      writeFileSync(sentinel, 'untouched', { mode: 0o600 });
      await expect(commitV2RunArchive({ runsDir, archiveBaseDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_MANIFEST_UNREADABLE' });
      expect(readFileSync(sentinel, 'utf-8')).toBe('untouched');
    });

    it('rejects reusing an uncommitted archive from a different sourceRunsDir before writing COMMITTED', async () => {
      const runsA = join(root, 'runs-a');
      const runsB = join(root, 'runs-b');
      mkdirSync(runsA, { recursive: true });
      mkdirSync(runsB, { recursive: true });
      seedTerminalRun(runsA);
      seedTerminalRun(runsB);

      await expect(commitV2RunArchive({
        runsDir: runsA,
        archiveBaseDir,
        onPhase(phase) {
          if (phase === 'after-publish') throw new Error('crash-before-committed');
        },
      })).rejects.toThrow('crash-before-committed');

      const publishedName = readdirSync(archiveBaseDir).find((name) => name.startsWith('sha256-'));
      expect(publishedName).toBeTruthy();
      const publishedDir = join(archiveBaseDir, publishedName!);
      expect(existsSync(join(publishedDir, 'COMMITTED'))).toBe(false);

      await expect(commitV2RunArchive({ runsDir: runsB, archiveBaseDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_SOURCE_MISMATCH' });
      expect(existsSync(join(publishedDir, 'COMMITTED'))).toBe(false);
    });
  });

  describe('symlink-ancestor retirement recovery and symlink chmod prevention', () => {
    it('recovers crash-after-rename and replays idempotently when runsDir and archiveBaseDir have symlink ancestors', async () => {
      const physicalRoot = join(root, 'physical');
      const aliasRoot = join(root, 'alias');
      mkdirSync(physicalRoot, { recursive: true });
      symlinkSync(physicalRoot, aliasRoot, 'dir');

      const aliasRunsDir = join(aliasRoot, 'workflow-runs');
      const aliasArchiveBaseDir = join(aliasRoot, 'archives');
      mkdirSync(aliasRunsDir, { recursive: true });
      seedTerminalRun(aliasRunsDir);

      const committed = await commitV2RunArchive({
        runsDir: aliasRunsDir,
        archiveBaseDir: aliasArchiveBaseDir,
      });

      await expect(retireV2RunSource({
        runsDir: aliasRunsDir,
        archiveBaseDir: aliasArchiveBaseDir,
        archiveDir: committed.archiveDir,
        daemonStoppedAcknowledged: true,
        onPhase(phase) {
          if (phase === 'after-source-rename') throw new Error('crash-after-symlink-ancestor-rename');
        },
      })).rejects.toThrow('crash-after-symlink-ancestor-rename');

      const recovered = await retireV2RunSource({
        runsDir: aliasRunsDir,
        archiveBaseDir: aliasArchiveBaseDir,
        archiveDir: committed.archiveDir,
        daemonStoppedAcknowledged: true,
      });
      expect(recovered).toMatchObject({ status: 'retired' });
      if (recovered.status === 'nothing_to_retire') throw new Error('expected retired');
      expect(lstatSync(recovered.quarantineDir).mode & 0o777).toBe(0o700);
      expect(existsSync(recovered.receiptPath)).toBe(true);

      const replayed = await retireV2RunSource({
        runsDir: aliasRunsDir,
        archiveBaseDir: aliasArchiveBaseDir,
        archiveDir: committed.archiveDir,
        daemonStoppedAcknowledged: true,
      });
      expect(replayed).toMatchObject({
        status: 'already_retired',
        quarantineDir: recovered.quarantineDir,
        receiptPath: recovered.receiptPath,
      });
    });

    it('refuses symlink swap of quarantineDir after rename without modifying external target permissions', async () => {
      seedTerminalRun(runsDir);
      const committed = await commitV2RunArchive({ runsDir, archiveBaseDir });

      const victimFile = join(root, 'victim-file.txt');
      writeFileSync(victimFile, 'sensitive', { mode: 0o644 });
      chmodSync(victimFile, 0o644);

      await expect(retireV2RunSource({
        runsDir,
        archiveBaseDir,
        archiveDir: committed.archiveDir,
        daemonStoppedAcknowledged: true,
        onPhase(phase) {
          if (phase !== 'after-source-rename') return;
          const quarantine = readdirSync(root).find((name) => name.startsWith('.workflow-runs.retired-'));
          if (!quarantine) throw new Error('expected quarantine directory');
          const quarantinePath = join(root, quarantine);
          rmSync(quarantinePath, { recursive: true, force: true });
          symlinkSync(victimFile, quarantinePath);
        },
      })).rejects.toMatchObject({ code: 'UNSAFE_DIRECTORY' });

      expect(lstatSync(victimFile).mode & 0o777).toBe(0o644);
    });

    it('refuses symlink swap of quarantineDir pointing to an external directory without chmodding it', async () => {
      seedTerminalRun(runsDir);
      const committed = await commitV2RunArchive({ runsDir, archiveBaseDir });

      const victimDir = join(root, 'victim-dir');
      mkdirSync(victimDir, { mode: 0o755 });
      chmodSync(victimDir, 0o755);

      await expect(retireV2RunSource({
        runsDir,
        archiveBaseDir,
        archiveDir: committed.archiveDir,
        daemonStoppedAcknowledged: true,
        onPhase(phase) {
          if (phase !== 'after-source-rename') return;
          const quarantine = readdirSync(root).find((name) => name.startsWith('.workflow-runs.retired-'));
          if (!quarantine) throw new Error('expected quarantine directory');
          const quarantinePath = join(root, quarantine);
          rmSync(quarantinePath, { recursive: true, force: true });
          symlinkSync(victimDir, quarantinePath, 'dir');
        },
      })).rejects.toMatchObject({ code: 'UNSAFE_DIRECTORY' });

      expect(lstatSync(victimDir).mode & 0o777).toBe(0o755);
    });
  });

  describe('streaming journal validation, metadata size bounds, and tree depth guard', () => {
    it('streams multi-chunk events.ndjson across 64 KiB and multi-byte UTF-8 boundaries accurately', async () => {
      // Single event crossing the 64 KiB boundary with multi-byte UTF-8 + hundreds of subsequent events (> 130 KiB total)
      const longUtf8Initiator = `ou_${'汉'.repeat(23_000)}_🚀`;
      seedTerminalRun(runsDir, 'run-streaming', {
        extraInitiator: longUtf8Initiator,
        extraEvents: 250,
      });

      const journalBytes = lstatSync(join(runsDir, 'run-streaming', 'events.ndjson')).size;
      expect(journalBytes).toBeGreaterThan(128 * 1024);

      const plan = await planV2RunArchive({ runsDir });
      expect(plan.runCount).toBe(1);
      expect(plan.content.runs[0]?.verdict.lastSeq).toBe(252);

      const committed = await commitV2RunArchive({ runsDir, archiveBaseDir });
      expect(committed.verification).toMatchObject({ staticVerified: true, sourceVerified: true });
      expect(committed.manifest.content.runs[0]?.verdict.lastSeq).toBe(252);
    });

    it('rejects oversized manifest.json, COMMITTED, stage.json, retirement receipt, and journal lines', async () => {
      seedTerminalRun(runsDir);
      const committed = await commitV2RunArchive({ runsDir, archiveBaseDir });

      // 1. Oversized COMMITTED (> 1 MiB sparse file)
      const commitPath = join(committed.archiveDir, 'COMMITTED');
      const originalCommit = readFileSync(commitPath);
      truncateSync(commitPath, 2 * 1024 * 1024);
      chmodSync(commitPath, 0o600);
      await expect(verifyV2RunArchive({ archiveDir: committed.archiveDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_FILE_TOO_LARGE' });
      writeFileSync(commitPath, originalCommit, { mode: 0o600 });
      chmodSync(commitPath, 0o600);

      // 2. Oversized manifest.json (> 64 MiB sparse file)
      const manifestPath = join(committed.archiveDir, 'manifest.json');
      const originalManifest = readFileSync(manifestPath);
      truncateSync(manifestPath, 65 * 1024 * 1024);
      chmodSync(manifestPath, 0o600);
      await expect(verifyV2RunArchive({ archiveDir: committed.archiveDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_FILE_TOO_LARGE' });
      writeFileSync(manifestPath, originalManifest, { mode: 0o600 });
      chmodSync(manifestPath, 0o600);

      // 3. Oversized stage.json (> 1 MiB sparse file)
      const stageDir = join(archiveBaseDir, '.staging-v2-run-archive-oversized');
      mkdirSync(stageDir, { mode: 0o700 });
      chmodSync(stageDir, 0o700);
      const stageMarker = join(stageDir, 'stage.json');
      writeFileSync(stageMarker, '', { mode: 0o600 });
      truncateSync(stageMarker, 2 * 1024 * 1024);
      chmodSync(stageMarker, 0o600);
      await expect(commitV2RunArchive({ runsDir, archiveBaseDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_FILE_TOO_LARGE' });
      rmSync(stageDir, { recursive: true, force: true });

      // 4. Oversized retirement receipt (> 1 MiB sparse file)
      const retired = await retireV2RunSource({
        runsDir,
        archiveBaseDir,
        archiveDir: committed.archiveDir,
        daemonStoppedAcknowledged: true,
      });
      if (retired.status === 'nothing_to_retire') throw new Error('expected retired');
      truncateSync(retired.receiptPath, 2 * 1024 * 1024);
      chmodSync(retired.receiptPath, 0o600);
      await expect(retireV2RunSource({
        runsDir,
        archiveBaseDir,
        archiveDir: committed.archiveDir,
        daemonStoppedAcknowledged: true,
      })).rejects.toMatchObject({ code: 'ARCHIVE_FILE_TOO_LARGE' });

      // 5. Unbounded single journal line (> 16 MiB without newline)
      const oversizedRunsDir = join(root, 'oversized-line-runs');
      const oversizedRunDir = join(oversizedRunsDir, 'run-huge-line');
      mkdirSync(oversizedRunDir, { recursive: true });
      writeFileSync(join(oversizedRunDir, 'events.ndjson'), Buffer.alloc(17 * 1024 * 1024, 0x61));
      await expect(planV2RunArchive({ runsDir: oversizedRunsDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_FILE_TOO_LARGE' });
    });

    it('rejects source and archive directory trees exceeding the maximum nesting depth', async () => {
      // Deep source tree (> 64 levels)
      const deepSourceRunsDir = join(root, 'deep-runs');
      let cursor = join(deepSourceRunsDir, 'residual-deep');
      mkdirSync(cursor, { recursive: true });
      for (let depth = 0; depth < 66; depth++) {
        cursor = join(cursor, `d${depth}`);
        mkdirSync(cursor);
      }
      writeFileSync(join(cursor, 'leaf.txt'), 'deep', 'utf-8');
      await expect(planV2RunArchive({ runsDir: deepSourceRunsDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_TREE_DEPTH_EXCEEDED' });

      // Deep archive tree (> 64 levels)
      seedTerminalRun(runsDir);
      const committed = await commitV2RunArchive({ runsDir, archiveBaseDir });
      let archiveCursor = committed.archiveDir;
      for (let depth = 0; depth < 66; depth++) {
        archiveCursor = join(archiveCursor, `a${depth}`);
        mkdirSync(archiveCursor, { mode: 0o700 });
        chmodSync(archiveCursor, 0o700);
      }
      await expect(verifyV2RunArchive({ archiveDir: committed.archiveDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_TREE_DEPTH_EXCEEDED' });
    });
  });

  describe('manifest and projection static validation hardening', () => {
    it('throws V2RunArchiveError instead of TypeError when projection.json is null or missing run object', async () => {
      for (const badJson of ['null\n', '{}\n', '{"run":null}\n', '[]\n']) {
        const caseBase = join(root, `proj-case-${Buffer.from(badJson).toString('hex')}`);
        const projBytes = Buffer.from(badJson, 'utf-8');
        const projSha = sha256Ref(projBytes);
        const content: V2RunArchiveContent = {
          runs: [
            {
              runId: 'run-bad-proj',
              rawRoot: 'runs/run-bad-proj/raw',
              projectionPath: 'runs/run-bad-proj/projection.json',
              projectionSha256: projSha,
              presence: {
                workflowJson: false,
                chatBindingJson: false,
                attemptsDir: false,
                blobsDir: false,
              },
              missingOptional: ['chat-binding.json', 'attempts'],
              warnings: [],
              verdict: {
                status: 'succeeded',
                workflowId: 'demo',
                lastSeq: 2,
                updatedAt: 2,
                dangling: { activities: 0, effectAttempted: 0, waits: 0, cancels: 0 },
                liveTerminalSidecars: 0,
              },
            },
          ],
          residuals: [],
          payloadDirectories: ['runs', 'runs/run-bad-proj', 'runs/run-bad-proj/raw'],
          payloadFiles: [
            {
              path: 'runs/run-bad-proj/projection.json',
              bytes: projBytes.length,
              sha256: projSha,
            },
          ],
        };
        const craftedDir = buildCraftedArchive(
          caseBase,
          content,
          { 'runs/run-bad-proj/projection.json': projBytes },
          runsDir,
        );

        let caught: unknown;
        try {
          await verifyV2RunArchive({ archiveDir: craftedDir });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(V2RunArchiveError);
        expect((caught as V2RunArchiveError).code).toBe('ARCHIVE_PROJECTION_INVALID');
      }
    });

    it('rejects tampered manifests with unsafe runId, mismatched rawRoot/projectionPath, or traversal residual name', async () => {
      const validProjection = Buffer.from(
        `${canonicalJsonStringify({
          runId: 'run-ok',
          run: { runId: 'run-ok', status: 'succeeded', workflowId: 'demo' },
          lastSeq: 2,
          updatedAt: 2,
        })}\n`,
        'utf-8',
      );
      const projSha = sha256Ref(validProjection);

      // 1. Unsafe runId with path traversal
      const unsafeRunIdContent: V2RunArchiveContent = {
        runs: [
          {
            runId: '../escape',
            rawRoot: 'runs/safe/raw',
            projectionPath: 'runs/safe/projection.json',
            projectionSha256: projSha,
            presence: { workflowJson: false, chatBindingJson: false, attemptsDir: false, blobsDir: false },
            missingOptional: ['chat-binding.json', 'attempts'],
            warnings: [],
            verdict: {
              status: 'succeeded',
              workflowId: 'demo',
              lastSeq: 2,
              updatedAt: 2,
              dangling: { activities: 0, effectAttempted: 0, waits: 0, cancels: 0 },
              liveTerminalSidecars: 0,
            },
          },
        ],
        residuals: [],
        payloadDirectories: ['runs', 'runs/safe', 'runs/safe/raw'],
        payloadFiles: [{ path: 'runs/safe/projection.json', bytes: validProjection.length, sha256: projSha }],
      };
      const unsafeRunDir = buildCraftedArchive(
        join(root, 'case-unsafe-runid'),
        unsafeRunIdContent,
        { 'runs/safe/projection.json': validProjection },
        runsDir,
      );
      await expect(verifyV2RunArchive({ archiveDir: unsafeRunDir }))
        .rejects.toMatchObject({ code: 'INVALID_RUN_ID' });

      // 2. Mismatched run.rawRoot
      const badRawRootContent: V2RunArchiveContent = {
        runs: [
          {
            runId: 'run-ok',
            rawRoot: 'runs/other/raw',
            projectionPath: 'runs/run-ok/projection.json',
            projectionSha256: projSha,
            presence: { workflowJson: false, chatBindingJson: false, attemptsDir: false, blobsDir: false },
            missingOptional: ['chat-binding.json', 'attempts'],
            warnings: [],
            verdict: {
              status: 'succeeded',
              workflowId: 'demo',
              lastSeq: 2,
              updatedAt: 2,
              dangling: { activities: 0, effectAttempted: 0, waits: 0, cancels: 0 },
              liveTerminalSidecars: 0,
            },
          },
        ],
        residuals: [],
        payloadDirectories: ['runs', 'runs/other', 'runs/other/raw', 'runs/run-ok'],
        payloadFiles: [{ path: 'runs/run-ok/projection.json', bytes: validProjection.length, sha256: projSha }],
      };
      const badRawRootDir = buildCraftedArchive(
        join(root, 'case-bad-rawroot'),
        badRawRootContent,
        { 'runs/run-ok/projection.json': validProjection },
        runsDir,
      );
      await expect(verifyV2RunArchive({ archiveDir: badRawRootDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_MANIFEST_INVALID' });

      // 3. Unsafe residual.name containing traversal
      const unsafeResidualContent: V2RunArchiveContent = {
        runs: [],
        residuals: [
          {
            name: '../escape',
            sourceType: 'directory',
            reason: 'directory-without-events',
            rawRoot: 'residual/safe/raw',
            fileCount: 0,
            totalBytes: 0,
            treeSha256: SHA,
          },
        ],
        payloadDirectories: ['residual', 'residual/safe', 'residual/safe/raw'],
        payloadFiles: [],
      };
      const unsafeResidualDir = buildCraftedArchive(
        join(root, 'case-unsafe-residual'),
        unsafeResidualContent,
        {},
        runsDir,
      );
      await expect(verifyV2RunArchive({ archiveDir: unsafeResidualDir }))
        .rejects.toMatchObject({ code: 'ARCHIVE_MANIFEST_INVALID' });
    });
  });
});
