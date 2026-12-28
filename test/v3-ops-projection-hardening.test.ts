import { describe, it, expect } from 'vitest';
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { appendEvent } from '../src/workflows/v3/journal.js';
import { v3RevisionDigest, v3RevisionFilePaths } from '../src/workflows/v3/dag-revision.js';
import {
  listRuns,
  liveV3TerminalPortForSession,
  openPtyLogFor,
  projectRun,
  projectRunById,
} from '../src/workflows/v3/ops-projection.js';

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeJournalLines(runDir: string, lines: Array<Record<string, unknown> | string>): void {
  const body = lines
    .map((line) => (typeof line === 'string' ? line : JSON.stringify(line)))
    .join('\n') + '\n';
  writeFileSync(join(runDir, 'journal.ndjson'), body, 'utf-8');
}

function seedBasicRun(
  runsDir: string,
  runId: string,
  nodes: Array<Record<string, unknown>> = [{ id: 'a', type: 'goal', goal: 'do a', depends: [], inputs: [] }],
): string {
  const runDir = join(runsDir, runId);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify({ runId, nodes }), 'utf-8');
  return runDir;
}

function ptyLogPathFor(runsDir: string, runId: string, nodeId: string): string | undefined {
  const opened = openPtyLogFor(runsDir, runId, nodeId);
  if (!opened) return undefined;
  closeSync(opened.fd);
  return opened.path;
}

describe('v3 ops-projection hardening — 1. path & symlink containment', () => {
  it('ptyLogPathFor rejects symlink escape, intra-run symlink, symlink parent dir, directory, abs===runDir, relative escape, non-string, and symlinked runDir', () => {
    withTempDir('v3-hardening-sym-', (root) => {
      const runsDir = join(root, 'runs');
      mkdirSync(runsDir, { recursive: true });
      const outsideSecret = join(root, 'outside-secret.txt');
      writeFileSync(outsideSecret, 'TOP_SECRET_BYTES\n', 'utf-8');
      const outsideDir = join(root, 'outside-dir');
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(outsideDir, 'stolen.log'), 'STOLEN\n', 'utf-8');

      const runId = 'sym-261201-0001';
      const runDir = seedBasicRun(runsDir, runId);
      const ptyDir = join(runDir, 'pty');
      mkdirSync(ptyDir, { recursive: true });

      const validLog = join(ptyDir, 'valid.log');
      writeFileSync(validLog, 'ok-bytes\n', 'utf-8');

      // 1) Leaf symlink escaping runDir
      const escapeLink = join(ptyDir, 'escape.log');
      symlinkSync(outsideSecret, escapeLink);

      // 2) Intra-runDir symlink (still rejected: only regular files allowed)
      const intraLink = join(ptyDir, 'intra.log');
      symlinkSync(validLog, intraLink);

      // 3) Intermediate directory symlink escaping runDir
      const dirLink = join(runDir, 'linked-dir');
      symlinkSync(outsideDir, dirLink);

      // 4) Subdirectory inside runDir
      const subDir = join(ptyDir, 'subdir');
      mkdirSync(subDir, { recursive: true });

      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        { ts: 2, type: 'nodeSessionReady', nodeId: 'escape', attemptId: '1', sessionInfo: { sessionId: 's1', webPort: 5101 }, ptyLogPath: escapeLink },
        { ts: 3, type: 'nodeSessionReady', nodeId: 'intra', attemptId: '1', sessionInfo: { sessionId: 's2', webPort: 5102 }, ptyLogPath: intraLink },
        { ts: 4, type: 'nodeSessionReady', nodeId: 'parentEscape', attemptId: '1', sessionInfo: { sessionId: 's3', webPort: 5103 }, ptyLogPath: join(dirLink, 'stolen.log') },
        { ts: 5, type: 'nodeSessionReady', nodeId: 'selfDir', attemptId: '1', sessionInfo: { sessionId: 's4', webPort: 5104 }, ptyLogPath: runDir },
        { ts: 6, type: 'nodeSessionReady', nodeId: 'subDir', attemptId: '1', sessionInfo: { sessionId: 's5', webPort: 5105 }, ptyLogPath: subDir },
        { ts: 7, type: 'nodeSessionReady', nodeId: 'relEscape', attemptId: '1', sessionInfo: { sessionId: 's6', webPort: 5106 }, ptyLogPath: '../outside-secret.txt' },
        { ts: 8, type: 'nodeSessionReady', nodeId: 'nonString', attemptId: '1', sessionInfo: { sessionId: 's7', webPort: 5107 }, ptyLogPath: 12345 },
        { ts: 9, type: 'nodeSessionReady', nodeId: 'relValid', attemptId: '1', sessionInfo: { sessionId: 's8', webPort: 5108 }, ptyLogPath: 'pty/valid.log' },
        { ts: 10, type: 'nodeSessionReady', nodeId: 'absValid', attemptId: '1', sessionInfo: { sessionId: 's9', webPort: 5109 }, ptyLogPath: validLog },
      ]);

      expect(ptyLogPathFor(runsDir, runId, 'escape')).toBeUndefined();
      expect(ptyLogPathFor(runsDir, runId, 'intra')).toBeUndefined();
      expect(ptyLogPathFor(runsDir, runId, 'parentEscape')).toBeUndefined();
      expect(ptyLogPathFor(runsDir, runId, 'selfDir')).toBeUndefined();
      expect(ptyLogPathFor(runsDir, runId, 'subDir')).toBeUndefined();
      expect(ptyLogPathFor(runsDir, runId, 'relEscape')).toBeUndefined();
      expect(ptyLogPathFor(runsDir, runId, 'nonString')).toBeUndefined();

      // Relative path resolves against runDir (not process.cwd()) and valid abs path stays compatible
      expect(ptyLogPathFor(runsDir, runId, 'relValid')).toBe(validLog);
      expect(ptyLogPathFor(runsDir, runId, 'absValid')).toBe(validLog);

      // Symlinked runDir pointing outside runsDir is rejected across all entrypoints
      const externalRun = join(root, 'external-run');
      mkdirSync(externalRun, { recursive: true });
      writeFileSync(join(externalRun, 'pty.log'), 'external-pty\n', 'utf-8');
      writeJournalLines(externalRun, [
        { ts: 1, type: 'runStarted', runId: 'linked-run' },
        { ts: 2, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
        {
          ts: 3,
          type: 'nodeSessionReady',
          nodeId: 'a',
          attemptId: 'a/001',
          sessionInfo: { sessionId: 'sess-linked', webPort: 5199, viewToken: 'vt-1' },
          ptyLogPath: join(externalRun, 'pty.log'),
        },
      ]);
      symlinkSync(externalRun, join(runsDir, 'linked-run'));

      expect(projectRunById(runsDir, 'linked-run')).toBeUndefined();
      expect(ptyLogPathFor(runsDir, 'linked-run', 'a')).toBeUndefined();
      expect(liveV3TerminalPortForSession(runsDir, 'sess-linked')).toBeUndefined();
      expect(listRuns(runsDir).map((r) => r.runId)).toEqual([runId]);

      // Non-directory file masquerading as a runId is also rejected
      writeFileSync(join(runsDir, 'not-a-dir'), 'hi', 'utf-8');
      expect(projectRunById(runsDir, 'not-a-dir')).toBeUndefined();
    });
  });

  it('ptyLogPathFor rejects FIFO named pipes so replay cannot block the HTTP server', () => {
    if (process.platform === 'win32') return;
    withTempDir('v3-hardening-fifo-', (root) => {
      const runsDir = join(root, 'runs');
      mkdirSync(runsDir, { recursive: true });
      const runId = 'fifo-261201-0001';
      const runDir = seedBasicRun(runsDir, runId);
      const fifoPath = join(runDir, 'stream.fifo');
      const mk = spawnSync('mkfifo', [fifoPath]);
      if (mk.status !== 0) return;

      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        {
          ts: 2,
          type: 'nodeSessionReady',
          nodeId: 'a',
          attemptId: 'a/001',
          sessionInfo: { sessionId: 's-fifo', webPort: 5150 },
          ptyLogPath: fifoPath,
        },
      ]);

      expect(ptyLogPathFor(runsDir, runId, 'a')).toBeUndefined();
    });
  });
});

describe('v3 ops-projection hardening — 2. read-only redaction & field boundaries', () => {
  it('redacts open_ids, credentials, and host absolute paths in errorCode, interventions, revisions, and handoff title while preserving normal text', () => {
    withTempDir('v3-hardening-redact-', (root) => {
      const runId = 'redact-261201-0001';
      const runDir = seedBasicRun(root, runId, [
        { id: 'a', type: 'goal', goal: 'step a', placement: 'main', depends: [], inputs: [] },
        { id: 'b', type: 'goal', goal: 'step b', depends: ['a'], inputs: [] },
      ]);

      // spec.json with sensitive title content
      writeFileSync(
        join(runDir, 'spec.json'),
        JSON.stringify({
          title: '发布任务 Bearer eyJhbGciOiJIUzI1NiJ9 路径 /Users/example-host/repo 触发人 ou_1234567890abcdef',
        }),
        'utf-8',
      );

      // Prepare a valid revision 2 file so revision history projects `reason`
      const revDagBytes = Buffer.from(
        JSON.stringify({
          runId,
          nodes: [
            { id: 'a', type: 'goal', goal: 'step a', placement: 'main', depends: [], inputs: [] },
            { id: 'b', type: 'goal', goal: 'step b v2', depends: ['a'], inputs: [] },
          ],
        }),
        'utf-8',
      );
      const revPaths = v3RevisionFilePaths(runDir, 2);
      const revPatchBytes = Buffer.from(JSON.stringify({ ops: [] }));
      mkdirSync(join(runDir, 'dag-revisions'), { recursive: true });
      writeFileSync(revPaths.dag, revDagBytes);
      writeFileSync(revPaths.patch, revPatchBytes);

      const longSuffix = 'X'.repeat(600);
      const dirtyErrorCode =
        'ERR at /etc/passwd by ou_9876543210fedcba\nBearer secretTok123456 sk-live1234567890 ' +
        longSuffix;
      const dirtyReason =
        `请核查 api_key=topsecret999 与 C:\\Users\\admin\\keys.pem 以及 ou_1122334455aabbcc ${longSuffix}`;
      const cleanReason = '该接口涉及线上数据修改，需要人工确认。';

      writeJournalLines(runDir, [
        { ts: 1_000, type: 'runStarted', runId, nodeExecutor: 'bot' },
        { ts: 1_100, type: 'nodeDispatched', nodeId: 'a', instanceId: 'a#001', attemptId: 'a#001/attempts/001', nodeExecutor: 'bot' },
        {
          ts: 1_200,
          type: 'nodeHandoffPrepared',
          nodeId: 'a',
          instanceId: 'a#001',
          attemptId: 'a#001/attempts/001',
          targetLarkAppId: 'cli_bot',
          placement: 'main',
          revision: 1,
          idempotency: { handoff: 'h1' },
          preparedAt: 1_200,
        },
        {
          ts: 1_300,
          type: 'nodeHandoffSent',
          nodeId: 'a',
          instanceId: 'a#001',
          attemptId: 'a#001/attempts/001',
          handoffMessageId: 'om_msg_1',
          sentAt: 1_300,
          acceptDeadlineAt: 2_300,
        },
        {
          ts: 1_400,
          type: 'nodeHandedToHuman',
          nodeId: 'a',
          instanceId: 'a#001',
          attemptId: 'a#001/attempts/001',
          by: 'main_bot',
          reason: dirtyReason,
        },
        {
          ts: 1_450,
          type: 'nodeHandedToHuman',
          nodeId: 'a',
          instanceId: 'a#001',
          attemptId: 'a#001/attempts/001',
          by: 'main_bot',
          reason: cleanReason,
        },
        {
          ts: 1_500,
          type: 'nodeBlocked',
          nodeId: 'a',
          instanceId: 'a#001',
          attemptId: 'a#001/attempts/001',
          errorClass: 'workerError\n/Users/example-host/private',
          errorCode: dirtyErrorCode,
        },
        {
          ts: 1_600,
          type: 'dagRevised',
          revision: 2,
          baseRevision: 1,
          sha256: v3RevisionDigest(revDagBytes),
          patchSha256: v3RevisionDigest(revPatchBytes),
          summary: '修改 b',
          by: 'main_bot',
          auto: { reason: '同步 token=ghp_1234567890abcdef123456 到 /private/var/run/app.sock' },
        },
        { ts: 1_700, type: 'nodeDispatched', nodeId: 'b', instanceId: 'b#001', attemptId: 'b#001/attempts/001' },
        {
          ts: 1_800,
          type: 'nodeFailed',
          nodeId: 'b',
          instanceId: 'b#001',
          attemptId: 'b#001/attempts/001',
          errorClass: 'workerError',
          errorCode: 'AUTH_REQUIRED',
        },
      ]);

      const view = projectRun(runId, runDir);
      const serialized = JSON.stringify(view);

      // No sensitive artifacts anywhere in the serialized public DTO
      for (const secret of [
        'ou_1234567890abcdef',
        'ou_9876543210fedcba',
        'ou_1122334455aabbcc',
        'eyJhbGciOiJIUzI1NiJ9',
        'secretTok123456',
        'sk-live1234567890',
        'topsecret999',
        'ghp_1234567890abcdef123456',
        '/etc/passwd',
        '/Users/example-host',
        '/private/var/run/app.sock',
        'C:\\Users\\admin\\keys.pem',
      ]) {
        expect(serialized).not.toContain(secret);
      }

      const nodeA = view.nodes.find((n) => n.id === 'a')!;
      expect(nodeA.errorCode).toBeDefined();
      expect(nodeA.errorCode!.length).toBeLessThanOrEqual(64);
      expect(nodeA.errorCode).not.toContain('\n');
      expect(nodeA.errorCode).toContain('[REDACTED]');
      expect(nodeA.errorClass).not.toContain('\n');
      expect(nodeA.errorClass).toContain('[REDACTED]');
      expect(nodeA.attempts[0]!.errorCode).toBe(nodeA.errorCode);

      expect(nodeA.interventions).toHaveLength(2);
      expect(nodeA.interventions![0]!.reason.length).toBeLessThanOrEqual(512);
      expect(nodeA.interventions![0]!.reason).toContain('[REDACTED]');
      // Normal Chinese/English copy stays intact
      expect(nodeA.interventions![1]!.reason).toBe(cleanReason);

      expect(nodeA.handoff?.title).toBeDefined();
      expect(nodeA.handoff!.title).toContain('[REDACTED]');
      expect(nodeA.handoff!.title).toContain('发布任务');

      expect(view.revision?.history[0]?.reason).toContain('[REDACTED]');

      // Clean errorCode on node b stays completely untouched
      const nodeB = view.nodes.find((n) => n.id === 'b')!;
      expect(nodeB.errorClass).toBe('workerError');
      expect(nodeB.errorCode).toBe('AUTH_REQUIRED');
    });
  });

  it('strips viewToken/extra sessionInfo fields and validates sessionId & webPort bounds', () => {
    withTempDir('v3-hardening-session-', (root) => {
      const runId = 'sess-261201-0001';
      const runDir = seedBasicRun(root, runId, [
        { id: 'badPort', type: 'goal', goal: 'bad port', depends: [], inputs: [] },
        { id: 'emptySess', type: 'goal', goal: 'empty sess', depends: [], inputs: [] },
        { id: 'goodSess', type: 'goal', goal: 'good sess', depends: [], inputs: [] },
      ]);

      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        { ts: 2, type: 'nodeDispatched', nodeId: 'badPort', attemptId: 'bp/001' },
        {
          ts: 3,
          type: 'nodeSessionReady',
          nodeId: 'badPort',
          attemptId: 'bp/001',
          sessionInfo: { sessionId: 'sess-bp', webPort: 99_999, viewToken: 'vt-secret-1', extraSecret: 'leak' },
        },
        { ts: 4, type: 'nodeDispatched', nodeId: 'emptySess', attemptId: 'es/001' },
        {
          ts: 5,
          type: 'nodeSessionReady',
          nodeId: 'emptySess',
          attemptId: 'es/001',
          sessionInfo: { sessionId: '   ', webPort: 5100, viewToken: 'vt-secret-2' },
        },
        { ts: 6, type: 'nodeDispatched', nodeId: 'goodSess', attemptId: 'gs/001' },
        {
          ts: 7,
          type: 'nodeSessionReady',
          nodeId: 'goodSess',
          attemptId: 'gs/001',
          sessionInfo: { sessionId: 'sess-good', webPort: 5123, viewToken: 'vt-secret-3', writeToken: 'wt-secret' },
        },
      ]);

      const view = projectRun(runId, runDir);
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain('vt-secret');
      expect(serialized).not.toContain('wt-secret');
      expect(serialized).not.toContain('extraSecret');

      const badPortNode = view.nodes.find((n) => n.id === 'badPort')!;
      expect(badPortNode.webTerminal).toEqual({ sessionId: 'sess-bp', status: 'live' });

      const emptySessNode = view.nodes.find((n) => n.id === 'emptySess')!;
      expect(emptySessNode.webTerminal).toBeUndefined();

      const goodSessNode = view.nodes.find((n) => n.id === 'goodSess')!;
      expect(goodSessNode.webTerminal).toEqual({ sessionId: 'sess-good', webPort: 5123, status: 'live' });
    });
  });

  it('redacts credentials behind quoted JSON keys and camelCase key names', () => {
    withTempDir('v3-hardening-quoted-kv-', (root) => {
      const runId = 'quotedkv-261201-0001';
      const runDir = seedBasicRun(root, runId);
      const dirtyCode = [
        'config={"api_key":"topsecret999"}',
        '"password": "hunter2secret"',
        "{'token': 'singlequoteSecret'}",
        'secretAccessKey=awssecretvalue',
      ].join(' | ');

      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        { ts: 2, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
        {
          ts: 3,
          type: 'nodeFailed',
          nodeId: 'a',
          attemptId: 'a/001',
          errorClass: 'workerError',
          errorCode: dirtyCode,
        },
      ]);

      const serialized = JSON.stringify(projectRun(runId, runDir));
      for (const secret of ['topsecret999', 'hunter2secret', 'singlequoteSecret', 'awssecretvalue']) {
        expect(serialized).not.toContain(secret);
      }
    });
  });

  it('drops an over-long sessionId from the projected webTerminal and still matches trimmed ids', () => {
    withTempDir('v3-hardening-sesslen-', (root) => {
      const runsDir = join(root, 'runs');
      mkdirSync(runsDir, { recursive: true });
      const runId = 'sesslen-261201-0001';
      const runDir = seedBasicRun(runsDir, runId, [
        { id: 'long', type: 'goal', goal: 'long', depends: [], inputs: [] },
        { id: 'trimmed', type: 'goal', goal: 'trimmed', depends: [], inputs: [] },
      ]);
      const longId = `s${'x'.repeat(257)}`;

      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        { ts: 2, type: 'nodeDispatched', nodeId: 'long', attemptId: 'long/001' },
        {
          ts: 3,
          type: 'nodeSessionReady',
          nodeId: 'long',
          attemptId: 'long/001',
          sessionInfo: { sessionId: longId, webPort: 5201, viewToken: 'vt-long' },
        },
        { ts: 4, type: 'nodeDispatched', nodeId: 'trimmed', attemptId: 'trimmed/001' },
        {
          ts: 5,
          type: 'nodeSessionReady',
          nodeId: 'trimmed',
          attemptId: 'trimmed/001',
          sessionInfo: { sessionId: '  sess-trim  ', webPort: 5202, viewToken: 'vt-trim' },
        },
      ]);

      const view = projectRun(runId, runDir);
      const longNode = view.nodes.find((n) => n.id === 'long')!;
      expect(longNode.webTerminal).toBeUndefined();
      const trimmedNode = view.nodes.find((n) => n.id === 'trimmed')!;
      expect(trimmedNode.webTerminal?.sessionId).toBe('sess-trim');

      // Trimmed event id still resolves through the live lookup; the over-long
      // id is rejected by the lookup input bound.
      expect(liveV3TerminalPortForSession(runsDir, 'sess-trim')).toBe(5202);
      expect(liveV3TerminalPortForSession(runsDir, longId)).toBeUndefined();
    });
  });
});

describe('v3 ops-projection hardening — 3. bounded scans, size caps & per-run fault isolation', () => {
  it('isolates malformed JSON events, missing sessionInfo, and malformed revision bots snapshots without breaking healthy runs', () => {
    withTempDir('v3-hardening-fault-', (root) => {
      const runsDir = join(root, 'runs');
      mkdirSync(runsDir, { recursive: true });

      // Bad run: valid JSON lines that have null, arrays, missing sessionInfo, and malformed revision bots.json
      const badId = 'z-bad-261201-9999';
      const badDir = seedBasicRun(runsDir, badId);
      const revDagBytes = Buffer.from(JSON.stringify({ runId: badId, nodes: [{ id: 'a', type: 'goal', goal: 'v2', depends: [], inputs: [] }] }), 'utf-8');
      const badBotsBytes = Buffer.from(JSON.stringify({ sel: null, arr: [1, 2] }), 'utf-8');
      const revPaths = v3RevisionFilePaths(badDir, 2);
      const revPatchBytes = Buffer.from(JSON.stringify({ ops: [] }));
      mkdirSync(join(badDir, 'dag-revisions'), { recursive: true });
      writeFileSync(revPaths.dag, revDagBytes);
      writeFileSync(revPaths.patch, revPatchBytes);
      writeFileSync(revPaths.bots, badBotsBytes);

      writeJournalLines(badDir, [
        'null',
        '123',
        '[]',
        '{}',
        { ts: 1, type: 'runStarted', runId: badId },
        { ts: 2, type: 'nodeSessionReady', nodeId: 'a', attemptId: 'a/001' }, // missing sessionInfo
        { ts: 3, type: 'nodeSessionReady', nodeId: 'a', attemptId: 'a/001', sessionInfo: null },
        {
          ts: 4,
          type: 'dagRevised',
          revision: 2,
          baseRevision: 1,
          sha256: v3RevisionDigest(revDagBytes),
          patchSha256: v3RevisionDigest(revPatchBytes),
          botsSha256: v3RevisionDigest(badBotsBytes),
          summary: 'edit',
          by: 'main_bot',
        },
      ]);

      // Healthy run with a lower alphabetical name (scanned AFTER z-bad)
      const okId = 'a-healthy-261201-0001';
      const okDir = seedBasicRun(runsDir, okId);
      writeJournalLines(okDir, [
        { ts: 10, type: 'runStarted', runId: okId },
        { ts: 11, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
        {
          ts: 12,
          type: 'nodeSessionReady',
          nodeId: 'a',
          attemptId: 'a/001',
          sessionInfo: { sessionId: 'sess-healthy', webPort: 5301, viewToken: 'vt-ok' },
        },
      ]);

      expect(() => projectRun(badId, badDir)).not.toThrow();
      expect(() => listRuns(runsDir)).not.toThrow();
      const summaries = listRuns(runsDir);
      expect(summaries.map((r) => r.runId)).toEqual([badId, okId]);
      expect(liveV3TerminalPortForSession(runsDir, 'sess-healthy')).toBe(5301);

      // Non-directory runsDir degrades safely
      const fileNotDir = join(root, 'not-dir');
      writeFileSync(fileNotDir, 'x', 'utf-8');
      expect(listRuns(fileNotDir)).toEqual([]);
      expect(liveV3TerminalPortForSession(fileNotDir, 'sess-healthy')).toBeUndefined();
    });
  });

  it('enforces default file size ceilings on journal.ndjson (>16 MiB) and dag.json (>2 MiB) without throwing', () => {
    withTempDir('v3-hardening-oversize-', (root) => {
      const runsDir = join(root, 'runs');
      mkdirSync(runsDir, { recursive: true });
      const runId = 'huge-261201-0001';
      const runDir = seedBasicRun(runsDir, runId);

      // Sparse 17 MiB journal (instant, no heap blowup) + sparse 3 MiB dag.json
      const journalPath = join(runDir, 'journal.ndjson');
      writeFileSync(journalPath, '{"ts":1,"type":"runStarted","runId":"huge-261201-0001"}\n', 'utf-8');
      truncateSync(journalPath, 17 * 1024 * 1024);

      const dagPath = join(runDir, 'dag.json');
      truncateSync(dagPath, 3 * 1024 * 1024);

      const view = projectRun(runId, runDir);
      expect(view.runId).toBe(runId);
      expect(view.runStatus).toBe('running');
      expect(view.nodes).toEqual([]);
      expect(ptyLogPathFor(runsDir, runId, 'a')).toBeUndefined();
      expect(liveV3TerminalPortForSession(runsDir, 'anything')).toBeUndefined();
      expect(listRuns(runsDir)).toEqual([{ runId, runStatus: 'running', nodeCount: 0 }]);
    });
  });

  it('bounds directory scans to 500 newest runs by default and rejects oversized sessionId', () => {
    withTempDir('v3-hardening-scan-', (root) => {
      const runsDir = join(root, 'runs');
      mkdirSync(runsDir, { recursive: true });

      const total = 505;
      for (let i = 1; i <= total; i += 1) {
        const runId = `run-${String(i).padStart(4, '0')}`;
        const runDir = join(runsDir, runId);
        mkdirSync(runDir, { recursive: true });
        if (i === 1) {
          writeJournalLines(runDir, [
            { ts: 1, type: 'runStarted', runId },
            { ts: 2, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
            {
              ts: 3,
              type: 'nodeSessionReady',
              nodeId: 'a',
              attemptId: 'a/001',
              sessionInfo: { sessionId: 'sess-oldest', webPort: 5401, viewToken: 'vt-1' },
            },
          ]);
        } else if (i === total) {
          writeJournalLines(runDir, [
            { ts: 1, type: 'runStarted', runId },
            { ts: 2, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
            {
              ts: 3,
              type: 'nodeSessionReady',
              nodeId: 'a',
              attemptId: 'a/001',
              sessionInfo: { sessionId: 'sess-newest', webPort: 5499, viewToken: 'vt-505' },
            },
          ]);
        } else {
          writeFileSync(join(runDir, 'journal.ndjson'), `{"ts":1,"type":"runStarted","runId":"${runId}"}\n`, 'utf-8');
        }
      }

      const listed = listRuns(runsDir);
      expect(listed).toHaveLength(500);
      expect(listed[0]!.runId).toBe('run-0505');
      expect(listed[listed.length - 1]!.runId).toBe('run-0006');
      expect(listed.some((r) => r.runId === 'run-0001')).toBe(false);

      // Newest live session is resolved; oldest beyond the 500-dir ceiling is not scanned
      expect(liveV3TerminalPortForSession(runsDir, 'sess-newest')).toBe(5499);
      expect(liveV3TerminalPortForSession(runsDir, 'sess-oldest')).toBeUndefined();

      // Overlong or empty sessionId short-circuits safely
      expect(liveV3TerminalPortForSession(runsDir, '')).toBeUndefined();
      expect(liveV3TerminalPortForSession(runsDir, 'x'.repeat(257))).toBeUndefined();
    });
  });
});

describe('v3 ops-projection hardening — 4. state-machine consistency with materialize()', () => {
  it.each([
    ['failed', { ts: 50, type: 'runFailed', failedNodeId: 'peer' }],
    ['succeeded', { ts: 50, type: 'runSucceeded' }],
    ['cancelled', { ts: 40, type: 'runCancelRequested', cancelRequestId: 'c1', by: 'owner' }],
  ] as const)('blocks terminal run (%s) from exposing live terminal ports or live webTerminal status on parallel running nodes', (expectedStatus, terminalEvent) => {
    withTempDir(`v3-hardening-term-${expectedStatus}-`, (root) => {
      const runsDir = join(root, 'runs');
      mkdirSync(runsDir, { recursive: true });
      const runId = `term-${expectedStatus}-261201-0001`;
      const runDir = seedBasicRun(runsDir, runId, [
        { id: 'peer', type: 'goal', goal: 'peer', depends: [], inputs: [] },
        { id: 'worker', type: 'goal', goal: 'worker', depends: [], inputs: [] },
      ]);

      const events: Array<Record<string, unknown>> = [
        { ts: 10, type: 'runStarted', runId },
        { ts: 20, type: 'nodeDispatched', nodeId: 'worker', instanceId: 'worker#001', attemptId: 'worker#001/attempts/001' },
        {
          ts: 30,
          type: 'nodeSessionReady',
          nodeId: 'worker',
          instanceId: 'worker#001',
          attemptId: 'worker#001/attempts/001',
          sessionInfo: { sessionId: `sess-${expectedStatus}`, webPort: 5510, viewToken: 'vt-term' },
        },
        terminalEvent,
      ];
      if (expectedStatus === 'cancelled') {
        events.push({ ts: 50, type: 'runCancelled', cancelRequestId: 'c1', by: 'owner' });
      }
      writeJournalLines(runDir, events);

      // Parallel worker node still has nodeState.status === 'running' in materialize(),
      // but runStatus is terminal so the proxy MUST refuse the port and view MUST mark it closed.
      expect(liveV3TerminalPortForSession(runsDir, `sess-${expectedStatus}`)).toBeUndefined();
      const view = projectRun(runId, runDir);
      expect(view.runStatus).toBe(expectedStatus);
      const worker = view.nodes.find((n) => n.id === 'worker')!;
      expect(worker.status).toBe('running');
      expect(worker.webTerminal?.status).toBe('closed');
    });
  });

  it('enforces runCancelRequested journal cut so late nodeSucceeded/nodeFailed/nodeSessionReady cannot pollute manifests, errors, attempts, or terminals', () => {
    withTempDir('v3-hardening-cancel-cut-', (root) => {
      const runId = 'cancelcut-261201-0001';
      const runDir = seedBasicRun(root, runId, [
        { id: 'a', type: 'goal', goal: 'a', depends: [], inputs: [] },
        { id: 'b', type: 'goal', goal: 'b', depends: [], inputs: [] },
      ]);

      writeJournalLines(runDir, [
        { ts: 1_000, type: 'runStarted', runId },
        { ts: 2_000, type: 'nodeDispatched', nodeId: 'a', instanceId: 'a#001', attemptId: 'a#001/attempts/001' },
        { ts: 2_500, type: 'nodeDispatched', nodeId: 'b', instanceId: 'b#001', attemptId: 'b#001/attempts/001' },
        { ts: 3_000, type: 'runCancelRequested', cancelRequestId: 'cancel-1', by: 'owner' },
        // Late ordinary events AFTER durable cancel cut — must be ignored
        {
          ts: 3_100,
          type: 'nodeSessionReady',
          nodeId: 'a',
          instanceId: 'a#001',
          attemptId: 'a#001/attempts/001',
          sessionInfo: { sessionId: 'sess-late', webPort: 5601, viewToken: 'vt-late' },
          ptyLogPath: join(runDir, 'late.log'),
        },
        {
          ts: 3_200,
          type: 'nodeSucceeded',
          nodeId: 'a',
          instanceId: 'a#001',
          attemptId: 'a#001/attempts/001',
          manifestPath: join(runDir, 'late-manifest.json'),
        },
        {
          ts: 3_300,
          type: 'nodeFailed',
          nodeId: 'b',
          instanceId: 'b#001',
          attemptId: 'b#001/attempts/001',
          errorClass: 'workerError',
          errorCode: 'LATE_FAIL',
        },
        { ts: 3_500, type: 'nodeCancelled', nodeId: 'a', instanceId: 'a#001', attemptId: 'a#001/attempts/001' },
        { ts: 3_600, type: 'nodeCancelled', nodeId: 'b', instanceId: 'b#001', attemptId: 'b#001/attempts/001' },
        { ts: 3_700, type: 'runCancelled', cancelRequestId: 'cancel-1', by: 'owner' },
      ]);

      const view = projectRun(runId, runDir);
      expect(view.runStatus).toBe('cancelled');

      const nodeA = view.nodes.find((n) => n.id === 'a')!;
      expect(nodeA.status).toBe('cancelled');
      expect(nodeA.hasManifest).toBe(false);
      expect(nodeA.hasPtyLog).toBe(false);
      expect(nodeA.webTerminal).toBeUndefined();
      expect(nodeA.attempts).toEqual([
        { attemptId: 'a#001/attempts/001', instanceId: 'a#001', startedAt: 2_000, endedAt: 3_500, outcome: 'cancelled' },
      ]);

      const nodeB = view.nodes.find((n) => n.id === 'b')!;
      expect(nodeB.status).toBe('cancelled');
      expect(nodeB.errorClass).toBeUndefined();
      expect(nodeB.errorCode).toBeUndefined();
      expect(nodeB.attempts).toEqual([
        { attemptId: 'b#001/attempts/001', instanceId: 'b#001', startedAt: 2_500, endedAt: 3_600, outcome: 'cancelled' },
      ]);
    });
  });

  it('blocks late settles on superseded instances and applies dagRevised effects.supersede & effects.cancel', () => {
    withTempDir('v3-hardening-rev-effects-', (root) => {
      const runId = 'reveff-261201-0001';
      const runDir = seedBasicRun(root, runId, [
        { id: 'sup', type: 'goal', goal: 'sup', depends: [], inputs: [] },
        { id: 'gated', type: 'goal', goal: 'gated', depends: [], inputs: [] },
        { id: 'removed', type: 'goal', goal: 'removed', depends: [], inputs: [] },
      ]);

      const revDagBytes = Buffer.from(
        JSON.stringify({
          runId,
          nodes: [
            { id: 'sup', type: 'goal', goal: 'sup v2', depends: [], inputs: [] },
            { id: 'gated', type: 'goal', goal: 'gated v2', depends: [], inputs: [] },
            { id: 'removed', type: 'goal', goal: 'removed', depends: [], inputs: [] },
          ],
        }),
        'utf-8',
      );
      const revPaths = v3RevisionFilePaths(runDir, 2);
      const revPatchBytes = Buffer.from(JSON.stringify({ ops: [] }));
      mkdirSync(join(runDir, 'dag-revisions'), { recursive: true });
      writeFileSync(revPaths.dag, revDagBytes);
      writeFileSync(revPaths.patch, revPatchBytes);

      writeJournalLines(runDir, [
        { ts: 1_000, type: 'runStarted', runId },
        // `sup`: dispatched as sup#001, superseded by dagRevised, re-dispatched as sup#002, blocked with REAL_ERR, then late sup#001 succeeds
        { ts: 2_000, type: 'nodeDispatched', nodeId: 'sup', instanceId: 'sup#001', attemptId: 'sup#001/attempts/001' },
        // `gated`: waiting on gate gated#001-gate, voided by dagRevised.effects.supersede
        { ts: 2_100, type: 'gateDispatched', nodeId: 'gated', instanceId: 'gated#001', waitId: 'gated#001-gate' },
        // `removed`: dispatched as removed#001, cancelled by dagRevised.effects.cancel, then late nodeSucceeded arrives
        { ts: 2_200, type: 'nodeDispatched', nodeId: 'removed', instanceId: 'removed#001', attemptId: 'removed#001/attempts/001' },
        {
          ts: 3_000,
          type: 'dagRevised',
          revision: 2,
          baseRevision: 1,
          sha256: v3RevisionDigest(revDagBytes),
          patchSha256: v3RevisionDigest(revPatchBytes),
          summary: 'revise',
          by: 'owner',
          effects: {
            supersede: [
              { nodeId: 'sup', instanceId: 'sup#001' },
              { nodeId: 'gated', instanceId: 'gated#001', waitId: 'gated#001-gate' },
            ],
            cancel: [
              { nodeId: 'removed', instanceId: 'removed#001', attemptId: 'removed#001/attempts/001' },
            ],
          },
        },
        // Re-dispatch sup as sup#002 and block it with REAL_ERR
        { ts: 4_000, type: 'nodeDispatched', nodeId: 'sup', instanceId: 'sup#002', attemptId: 'sup#002/attempts/001' },
        {
          ts: 5_000,
          type: 'nodeBlocked',
          nodeId: 'sup',
          instanceId: 'sup#002',
          attemptId: 'sup#002/attempts/001',
          errorClass: 'workerError',
          errorCode: 'REAL_ERR',
        },
        // Late stale settles from superseded sup#001 and cancelled removed#001
        {
          ts: 6_000,
          type: 'nodeSucceeded',
          nodeId: 'sup',
          instanceId: 'sup#001',
          attemptId: 'sup#001/attempts/001',
          manifestPath: join(runDir, 'stale-sup.json'),
        },
        {
          ts: 6_100,
          type: 'nodeSucceeded',
          nodeId: 'removed',
          instanceId: 'removed#001',
          attemptId: 'removed#001/attempts/001',
          manifestPath: join(runDir, 'stale-removed.json'),
        },
      ]);

      const view = projectRun(runId, runDir);

      const sup = view.nodes.find((n) => n.id === 'sup')!;
      expect(sup.status).toBe('blocked');
      expect(sup.attemptId).toBe('sup#002/attempts/001');
      expect(sup.hasManifest).toBe(false);
      expect(sup.errorClass).toBe('workerError');
      expect(sup.errorCode).toBe('REAL_ERR');
      expect(sup.attempts).toEqual([
        { attemptId: 'sup#001/attempts/001', instanceId: 'sup#001', startedAt: 2_000, endedAt: 3_000, outcome: 'superseded' },
        { attemptId: 'sup#002/attempts/001', instanceId: 'sup#002', startedAt: 4_000, endedAt: 5_000, outcome: 'blocked', errorCode: 'REAL_ERR' },
      ]);

      const gated = view.nodes.find((n) => n.id === 'gated')!;
      expect(gated.status).toBe('pending');
      expect(gated.gateSince).toBeUndefined();

      const removed = view.nodes.find((n) => n.id === 'removed')!;
      expect(removed.status).toBe('cancelled');
      expect(removed.hasManifest).toBe(false);
      expect(removed.endedAt).toBe(3_000);
      expect(removed.attempts).toEqual([
        { attemptId: 'removed#001/attempts/001', instanceId: 'removed#001', startedAt: 2_200, endedAt: 3_000, outcome: 'cancelled' },
      ]);
    });
  });

  it('projects instance-scoped attemptId from effectiveInstanceId while preserving legacy node-keyed attemptId', () => {
    withTempDir('v3-hardening-attemptid-', (root) => {
      const runId = 'attid-261201-0001';
      const runDir = seedBasicRun(root, runId, [
        { id: 'instNode', type: 'goal', goal: 'inst', depends: [], inputs: [] },
        { id: 'legacyNode', type: 'goal', goal: 'legacy', depends: [], inputs: [] },
      ]);

      writeJournalLines(runDir, [
        { ts: 100, type: 'runStarted', runId },
        { ts: 200, type: 'nodeDispatched', nodeId: 'instNode', instanceId: 'instNode#001', attemptId: 'instNode#001/attempts/001' },
        { ts: 300, type: 'nodeDispatched', nodeId: 'legacyNode', attemptId: 'legacyNode/attempts/001' },
      ]);

      const view = projectRun(runId, runDir);
      expect(view.nodes.find((n) => n.id === 'instNode')!.attemptId).toBe('instNode#001/attempts/001');
      expect(view.nodes.find((n) => n.id === 'legacyNode')!.attemptId).toBe('legacyNode/attempts/001');

      // After revisit supersede + fresh instance dispatch, attemptId tracks the new effective instance
      appendEvent(join(runDir, 'journal.ndjson'), {
        type: 'nodeInstanceSuperseded',
        nodeId: 'instNode',
        instanceId: 'instNode#001',
        byNodeId: 'legacyNode',
        reason: 'refresh',
      });
      appendEvent(join(runDir, 'journal.ndjson'), {
        type: 'nodeDispatched',
        nodeId: 'instNode',
        instanceId: 'instNode#002',
        attemptId: 'instNode#002/attempts/001',
      });

      const view2 = projectRun(runId, runDir);
      expect(view2.nodes.find((n) => n.id === 'instNode')!.attemptId).toBe('instNode#002/attempts/001');
    });
  });
});

describe('v3 ops-projection hardening — 5. independent review regressions', () => {
  it('redacts arbitrary POSIX roots and Windows forward-slash paths without consuming URLs', () => {
    withTempDir('v3-hardening-generic-path-', (root) => {
      const runId = 'generic-path-261228-0001';
      const runDir = seedBasicRun(root, runId);
      const reason =
        '读取 /data00/workspaces/private/config.pem 和 /workspace/app/key.pem ，' +
        'Windows C:/Users/admin/keys.pem 与 \\\\server\\share\\secret.pem ，' +
        'URI file:///home/alice/private/key.pem ；保留 ' +
        'https://example.com/search?next=/home/alice/private ' +
        'https://[2001:db8::1]/home/alice/private ' +
        'https://example.com/data00/public 与 //cdn.example.com/x 以及 and/or';
      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        { ts: 2, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
        {
          ts: 3, type: 'nodeHandedToHuman', nodeId: 'a', attemptId: 'a/001',
          by: 'main_bot', reason,
        },
      ]);
      const projected = projectRun(runId, runDir).nodes[0]!.interventions![0]!.reason;
      expect(projected).not.toContain('/data00/workspaces/private/config.pem');
      expect(projected).not.toContain('/workspace/app/key.pem');
      expect(projected).not.toContain('C:/Users/');
      expect(projected).not.toContain('\\\\server\\share\\secret.pem');
      expect(projected).not.toContain('file:///home/alice/private/key.pem');
      expect(projected).toContain('https://example.com/search?next=/home/alice/private');
      expect(projected).toContain('https://[2001:db8::1]/home/alice/private');
      expect(projected).toContain('https://example.com/data00/public');
      expect(projected).toContain('//cdn.example.com/x');
      expect(projected).toContain('and/or');
      expect(projected).toContain('[REDACTED]');
    });
  });

  it('whitelists loop refs instead of serializing arbitrary event properties', () => {
    withTempDir('v3-hardening-loop-fields-', (root) => {
      const runId = 'loop-fields-261228-0001';
      const runDir = seedBasicRun(root, runId, []);
      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        {
          ts: 2, type: 'nodeDispatched', nodeId: 'L.i001.a', attemptId: 'L.i001.a/001',
          loop: {
            loopId: 'L', iteration: 1, bodyNodeId: 'a',
            viewToken: 'vt-secret', nestedSecret: { token: 'nested-secret' },
          },
        },
      ]);
      const view = projectRun(runId, runDir);
      expect(view.nodes[0]!.loop).toEqual({ loopId: 'L', iteration: 1, bodyNodeId: 'a' });
      expect(JSON.stringify(view)).not.toContain('vt-secret');
      expect(JSON.stringify(view)).not.toContain('nested-secret');
    });
  });

  it('keeps current retry terminal and replay path when an older ready arrives last', () => {
    withTempDir('v3-hardening-stale-ready-', (root) => {
      const runId = 'stale-ready-261228-0001';
      const runDir = seedBasicRun(root, runId);
      const oldLog = join(runDir, 'old.log');
      const currentLog = join(runDir, 'current.log');
      writeFileSync(oldLog, 'old');
      writeFileSync(currentLog, 'current');
      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        { ts: 2, type: 'nodeDispatched', nodeId: 'a', attemptId: '001' },
        {
          ts: 3, type: 'nodeSessionReady', nodeId: 'a', attemptId: '001',
          sessionInfo: { sessionId: 'sess-old', webPort: 5201, viewToken: 'view-old' },
          ptyLogPath: oldLog,
        },
        { ts: 4, type: 'nodeBlocked', nodeId: 'a', attemptId: '001', errorClass: 'workerError' },
        { ts: 5, type: 'runBlocked', blockedNodeId: 'a' },
        {
          ts: 6, type: 'nodeRetryRequested', nodeId: 'a', previousAttemptId: '001',
          nextAttemptId: '002', reason: 'blockedRetry',
        },
        { ts: 7, type: 'nodeDispatched', nodeId: 'a', attemptId: '002' },
        {
          ts: 8, type: 'nodeSessionReady', nodeId: 'a', attemptId: '002',
          sessionInfo: { sessionId: 'sess-current', webPort: 5203, viewToken: 'view-current' },
          ptyLogPath: currentLog,
        },
        {
          ts: 9, type: 'nodeSessionReady', nodeId: 'a', attemptId: '001',
          sessionInfo: { sessionId: 'sess-stale', webPort: 5202, viewToken: 'view-stale' },
          ptyLogPath: oldLog,
        },
      ]);

      const node = projectRun(runId, runDir).nodes[0]!;
      expect(node.attemptId).toBe('002');
      expect(node.webTerminal).toEqual({ sessionId: 'sess-current', webPort: 5203, status: 'live' });
      expect(ptyLogPathFor(root, runId, 'a')).toBe(currentLog);
      expect(liveV3TerminalPortForSession(root, 'sess-current')).toBe(5203);
      expect(liveV3TerminalPortForSession(root, 'sess-stale')).toBeUndefined();
    });
  });

  it('applies cancellation cuts consistently to projected live and replay ready', () => {
    withTempDir('v3-hardening-ready-cancel-cut-', (root) => {
      const cancellingId = 'cancelling-ready-261228-0001';
      const cancellingDir = seedBasicRun(root, cancellingId);
      const beforeLog = join(cancellingDir, 'before.log');
      const lateLog = join(cancellingDir, 'late.log');
      writeFileSync(beforeLog, 'before');
      writeFileSync(lateLog, 'late');
      writeJournalLines(cancellingDir, [
        { ts: 1, type: 'runStarted', runId: cancellingId },
        { ts: 2, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
        {
          ts: 3, type: 'nodeSessionReady', nodeId: 'a', attemptId: 'a/001',
          sessionInfo: { sessionId: 'sess-before', webPort: 5601, viewToken: 'view-before' },
          ptyLogPath: beforeLog,
        },
        { ts: 4, type: 'runCancelRequested', cancelRequestId: 'cancel-1', by: 'owner' },
        {
          ts: 5, type: 'nodeSessionReady', nodeId: 'a', attemptId: 'a/001',
          sessionInfo: { sessionId: 'sess-late', webPort: 5602, viewToken: 'view-late' },
          ptyLogPath: lateLog,
        },
      ]);
      const cancelling = projectRun(cancellingId, cancellingDir);
      expect(cancelling.runStatus).toBe('cancelling');
      expect(cancelling.nodes[0]!.webTerminal?.sessionId).toBe('sess-before');
      expect(ptyLogPathFor(root, cancellingId, 'a')).toBe(beforeLog);
      expect(liveV3TerminalPortForSession(root, 'sess-before')).toBe(5601);
      expect(liveV3TerminalPortForSession(root, 'sess-late')).toBeUndefined();

      const cancelledId = 'node-cancelled-ready-261228-0001';
      const cancelledDir = seedBasicRun(root, cancelledId);
      const preLog = join(cancelledDir, 'pre.log');
      const afterLog = join(cancelledDir, 'after.log');
      writeFileSync(preLog, 'pre');
      writeFileSync(afterLog, 'after');
      writeJournalLines(cancelledDir, [
        { ts: 1, type: 'runStarted', runId: cancelledId },
        { ts: 2, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
        {
          ts: 3, type: 'nodeSessionReady', nodeId: 'a', attemptId: 'a/001',
          sessionInfo: { sessionId: 'pre', webPort: 5611, viewToken: 'view-pre' },
          ptyLogPath: preLog,
        },
        {
          ts: 4, type: 'nodeCancelled', nodeId: 'a', attemptId: 'a/001',
          reason: 'earlyReleaseLoser', byNodeId: 'peer',
        },
        {
          ts: 5, type: 'nodeSessionReady', nodeId: 'a', attemptId: 'a/001',
          sessionInfo: { sessionId: 'after', webPort: 5612, viewToken: 'view-after' },
          ptyLogPath: afterLog,
        },
      ]);
      expect(ptyLogPathFor(root, cancelledId, 'a')).toBe(preLog);
      expect(liveV3TerminalPortForSession(root, 'after')).toBeUndefined();
    });
  });

  it('requires the complete pinned revision artifact set before applying it', () => {
    withTempDir('v3-hardening-revision-artifacts-', (root) => {
      const runId = 'revision-artifacts-261228-0001';
      const runDir = seedBasicRun(root, runId);
      const revBytes = Buffer.from(JSON.stringify({
        runId,
        nodes: [
          { id: 'a', type: 'goal', goal: 'a-v2', depends: [], inputs: [] },
          { id: 'b', type: 'goal', goal: 'b-v2', depends: ['a'], inputs: [{ from: 'a' }] },
        ],
      }));
      const patchBytes = Buffer.from(JSON.stringify({ ops: [] }));
      const paths = v3RevisionFilePaths(runDir, 2);
      mkdirSync(join(runDir, 'dag-revisions'), { recursive: true });
      writeFileSync(paths.dag, revBytes);
      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId },
        {
          ts: 2, type: 'dagRevised', revision: 2, baseRevision: 1,
          sha256: v3RevisionDigest(revBytes), patchSha256: v3RevisionDigest(patchBytes),
          summary: 'revise', by: 'owner',
        },
      ]);

      const incomplete = projectRun(runId, runDir);
      expect(incomplete.revision?.current).toBe(1);
      expect(incomplete.revision?.integrityError).toBe(true);
      expect(incomplete.nodes.map((node) => node.id)).toEqual(['a']);
      expect(incomplete.nodes[0]!.goal).toBe('do a');
      expect(listRuns(root)[0]!.nodeCount).toBe(1);

      writeFileSync(paths.patch, patchBytes);
      const complete = projectRun(runId, runDir);
      expect(complete.revision?.current).toBe(2);
      expect(complete.revision?.integrityError).toBeUndefined();
      expect(complete.nodes.map((node) => node.id)).toEqual(['a', 'b']);
      expect(complete.nodes[0]!.goal).toBe('a-v2');
      expect(listRuns(root)[0]!.nodeCount).toBe(2);
    });
  });

  it('applies the metadata cap to checkpoint secondary revision reads', () => {
    withTempDir('v3-hardening-checkpoint-cap-', (root) => {
      const runId = 'checkpoint-cap-261228-0001';
      const runDir = seedBasicRun(root, runId, [
        { id: 'a', type: 'goal', goal: 'a', depends: [], inputs: [] },
        { id: 'b', type: 'goal', goal: 'b', depends: [], inputs: [] },
      ]);
      const revised = {
        runId,
        nodes: [
          { id: 'a', type: 'goal', goal: 'x'.repeat(1000), checkpoint: true, depends: [], inputs: [] },
          { id: 'b', type: 'goal', goal: 'b', depends: ['a'], inputs: [{ from: 'a' }] },
        ],
      };
      const revBytes = Buffer.from(JSON.stringify(revised));
      const patchBytes = Buffer.from(JSON.stringify({ ops: [] }));
      const revPaths = v3RevisionFilePaths(runDir, 2);
      mkdirSync(join(runDir, 'dag-revisions'), { recursive: true });
      writeFileSync(revPaths.dag, revBytes);
      writeFileSync(revPaths.patch, patchBytes);
      writeJournalLines(runDir, [
        { ts: 1, type: 'runStarted', runId, nodeExecutor: 'bot' },
        {
          ts: 2, type: 'dagRevised', revision: 2, baseRevision: 1,
          sha256: v3RevisionDigest(revBytes), patchSha256: v3RevisionDigest(patchBytes),
          summary: 'revise', by: 'owner',
        },
        { ts: 3, type: 'nodeDispatched', nodeId: 'a', attemptId: 'a/001' },
        {
          ts: 4, type: 'nodeSucceeded', nodeId: 'a', attemptId: 'a/001',
          manifestPath: join(runDir, 'a/manifest.json'),
        },
      ]);
      const maxMetaFileBytes = readFileSync(join(runDir, 'dag.json')).byteLength;
      expect(revBytes.byteLength).toBeGreaterThan(maxMetaFileBytes);
      const view = projectRun(runId, runDir, { maxMetaFileBytes });
      expect(view.revision?.integrityError).toBe(true);
      expect(view.nodes.find((node) => node.id === 'a')!.checkpoint).toBeUndefined();
      expect(view.nodes.find((node) => node.id === 'b')!.waitingOnCheckpoint).toBeUndefined();
    });
  });
});
