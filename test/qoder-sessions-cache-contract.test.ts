// Must stay the first import: this file intercepts node:fs, so refuse to run
// outside the data-dir fence instead of touching live botmux data.
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __getQoderSessionsCacheStatsForTest,
  clearQoderSessionsCache,
  qoderProjectSlug,
  qoderResumeTargetExists,
} from '../src/services/qoder-sessions.js';

interface FsFault {
  op: 'openSync' | 'lstatSync';
  targetPath: string;
  code: string;
  armed: boolean;
}

const fsFault: FsFault = {
  op: 'openSync',
  targetPath: '',
  code: '',
  armed: false,
};

// Intercept the synchronous fs boundaries used by Qoder's Tier-1 preflight so
// open()/lstat() errno classifications can be injected deterministically in
// both Vitest and Bun (without relying on Vitest-only importOriginal).
vi.mock('node:fs', () => {
  const actual = require('node:fs') as typeof import('node:fs');
  const maybeThrow = (op: FsFault['op'], path: unknown): void => {
    if (fsFault.armed && fsFault.op === op && String(path) === fsFault.targetPath) {
      fsFault.armed = false;
      const err = new Error(`injected ${fsFault.code} on ${op}`) as NodeJS.ErrnoException;
      err.code = fsFault.code;
      throw err;
    }
  };
  return {
    ...actual,
    openSync(
      path: import('node:fs').PathLike,
      flags: import('node:fs').OpenMode,
      mode?: import('node:fs').Mode,
    ): number {
      maybeThrow('openSync', path);
      return actual.openSync(path, flags, mode);
    },
    lstatSync(
      path: import('node:fs').PathLike,
      options?: import('node:fs').StatSyncOptions,
    ): ReturnType<typeof actual.lstatSync> {
      maybeThrow('lstatSync', path);
      return actual.lstatSync(path, options as never);
    },
  };
});

const SESS_1 = '11111111-1111-4111-8111-111111111111';
const SESS_2 = '22222222-2222-4222-8222-222222222222';

let root: string;
let configDir: string;
let workDir: string;
let prevQoderConfigDir: string | undefined;

function writeValidTranscript(slug: string, sessionId: string, cwd: string): string {
  const dir = join(configDir, 'projects', slug);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${sessionId}.jsonl`);
  const body = [
    JSON.stringify({ type: 'workspace-directories', directories: [cwd] }),
    JSON.stringify({
      type: 'user',
      cwd,
      message: { role: 'user', content: 'Contract preflight probe' },
      timestamp: '2026-12-08T10:00:00.000Z',
    }),
  ].join('\n') + '\n';
  writeFileSync(filePath, body, 'utf8');
  return filePath;
}

function armFault(op: FsFault['op'], targetPath: string, code: string): void {
  fsFault.op = op;
  fsFault.targetPath = targetPath;
  fsFault.code = code;
  fsFault.armed = true;
}

beforeEach(() => {
  fsFault.armed = false;
  fsFault.targetPath = '';
  fsFault.code = '';
  clearQoderSessionsCache();
  prevQoderConfigDir = process.env.QODER_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), 'botmux-qoder-cache-contract-'));
  configDir = join(root, 'qoder-config');
  workDir = join(root, 'workspace-a');
  mkdirSync(join(configDir, 'projects'), { recursive: true });
  mkdirSync(workDir, { recursive: true });
  process.env.QODER_CONFIG_DIR = configDir;
});

afterEach(() => {
  fsFault.armed = false;
  fsFault.targetPath = '';
  fsFault.code = '';
  clearQoderSessionsCache();
  if (prevQoderConfigDir === undefined) delete process.env.QODER_CONFIG_DIR;
  else process.env.QODER_CONFIG_DIR = prevQoderConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe('qoder stat-cache preflight errno classification contract', () => {
  it.each(['EMLINK', 'ENXIO', 'EOPNOTSUPP'] as const)(
    'classifies open() %s on a valid transcript as inconclusive (undefined) without poisoning the stat-cache',
    (code) => {
      const filePath = writeValidTranscript(qoderProjectSlug(workDir), SESS_1, workDir);
      armFault('openSync', filePath, code);

      // IO/FS uncertainty must stay inconclusive (undefined) so the worker's
      // Tier-2 real resume attempt runs instead of demoting a valid session to fresh.
      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBeUndefined();
      expect(fsFault.armed).toBe(false);

      // Inconclusive open errors must not populate a negative cache entry.
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 0,
        resumeHits: 0,
        resumeMisses: 1,
      });

      // Injection consumed: the same fixture is conclusively resumable on retry and caches cleanly.
      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBe(true);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 1,
        resumeHits: 0,
        resumeMisses: 2,
      });

      // Subsequent call hits the clean cache entry.
      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBe(true);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 1,
        resumeHits: 1,
        resumeMisses: 2,
      });
    },
  );

  it.each(['EMLINK', 'ENXIO', 'EOPNOTSUPP'] as const)(
    'classifies lstat() %s on a valid transcript as inconclusive (undefined) without poisoning the stat-cache',
    (code) => {
      const filePath = writeValidTranscript(qoderProjectSlug(workDir), SESS_1, workDir);
      armFault('lstatSync', filePath, code);

      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBeUndefined();
      expect(fsFault.armed).toBe(false);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 0,
        resumeHits: 0,
        resumeMisses: 0,
      });

      // Retry after transient lstat failure succeeds and caches cleanly.
      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBe(true);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 1,
        resumeHits: 0,
        resumeMisses: 1,
      });
    },
  );

  it.each(['EMLINK', 'ENXIO', 'EOPNOTSUPP'] as const)(
    'classifies open() %s during fallback project-dir scan as inconclusive (undefined)',
    (code) => {
      const filePath = writeValidTranscript('custom-non-matching-slug', SESS_2, workDir);
      armFault('openSync', filePath, code);

      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_2, configDir }),
      ).toBeUndefined();
      expect(fsFault.armed).toBe(false);
      expect(__getQoderSessionsCacheStatsForTest().resumeSize).toBe(0);

      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_2, configDir }),
      ).toBe(true);
    },
  );

  it.each(['ENOENT', 'ENOTDIR', 'ELOOP'] as const)(
    'classifies open() %s as deterministic invalid (false) without poisoning the stat-cache',
    (code) => {
      const filePath = writeValidTranscript(qoderProjectSlug(workDir), SESS_1, workDir);
      armFault('openSync', filePath, code);

      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBe(false);
      expect(fsFault.armed).toBe(false);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 0,
        resumeHits: 0,
        resumeMisses: 1,
      });

      // Subsequent call when the file is readable recovers cleanly (no poisoned negative cache).
      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBe(true);
    },
  );

  it.each(['ENOENT', 'ENOTDIR', 'ELOOP'] as const)(
    'classifies lstat() %s as deterministic invalid (false) without poisoning the stat-cache',
    (code) => {
      const filePath = writeValidTranscript(qoderProjectSlug(workDir), SESS_1, workDir);
      armFault('lstatSync', filePath, code);

      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBe(false);
      expect(fsFault.armed).toBe(false);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 0,
        resumeHits: 0,
        resumeMisses: 0,
      });
    },
  );

  it.each(['EMLINK', 'ENXIO', 'EOPNOTSUPP'] as const)(
    'evicts a stale warm entry on stat-signature change when re-open fails with %s and recovers cleanly on retry',
    (code) => {
      const filePath = writeValidTranscript(qoderProjectSlug(workDir), SESS_1, workDir);

      // Warm cache on valid transcript.
      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBe(true);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 1,
        resumeHits: 0,
        resumeMisses: 1,
      });

      // Append so the stat signature changes, forcing a cache miss + re-open.
      appendFileSync(
        filePath,
        `${JSON.stringify({ type: 'runtime-config', model: 'efficient' })}\n`,
        'utf8',
      );
      armFault('openSync', filePath, code);

      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBeUndefined();
      expect(fsFault.armed).toBe(false);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 0,
        resumeHits: 0,
        resumeMisses: 2,
      });

      // Next call re-reads cleanly and repopulates the cache.
      expect(
        qoderResumeTargetExists({ cliSessionId: SESS_1, workingDir: workDir, configDir }),
      ).toBe(true);
      expect(__getQoderSessionsCacheStatsForTest()).toMatchObject({
        resumeSize: 1,
        resumeHits: 0,
        resumeMisses: 3,
      });
    },
  );
});
