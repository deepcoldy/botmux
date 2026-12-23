// Must stay first: this file mocks node:fs and therefore requires the data-dir fence.
import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const raw = 'Fri Nov 27 19:32:34 2026';
const rawLosAngeles = 'Fri Nov 27 11:32:34 2026';
const startTvsec = BigInt(Date.UTC(2026, 10, 27, 19, 32, 34) / 1000);
const ps: { output: string; fail: boolean; afterRead?: () => void } = {
  output: `${raw}\n`,
  fail: false,
};
const host = { timeZone: 'UTC0' as string | undefined };
const kernel = { available: true, birthMicros: 123456n, zombie: false };

vi.mock('node:child_process', () => {
  const actual = require('node:child_process') as typeof import('node:child_process');
  return {
    ...actual,
    execFileSync: vi.fn(() => {
      if (ps.fail) throw new Error('spawn stalled');
      const output = ps.output;
      ps.afterRead?.();
      return output;
    }),
  };
});
vi.mock('node:fs', () => {
  const actual = require('node:fs') as typeof import('node:fs');
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === '/usr/bin/ps' || path === '/bin/ps' ? true : actual.existsSync(path),
    readlinkSync: ((path: unknown, options?: unknown) => {
      if (path === '/etc/localtime') {
        if (!host.timeZone) throw new Error('host timezone unavailable');
        return `/var/db/timezone/zoneinfo/${host.timeZone}`;
      }
      return actual.readlinkSync(path as any, options as any);
    }) as typeof actual.readlinkSync,
  };
});

import {
  _resetSelfStartIdentityCacheForTest,
  readDurableProcessIdentity,
  readProcessStartIdentity,
} from '../src/utils/process-identity.js';
import { __setDarwinLibprocProviderForTest } from '../src/utils/darwin-libproc.js';
import { acquireFeedbackSendLease } from '../src/services/feedback-maintenance.js';
import { inspectSendRecovery } from '../src/services/feedback-recovery.js';
import { acquireFileLockSync, FileLockTimeoutError } from '../src/utils/file-lock.js';

function onDarwinWithKernelBirth(): void {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  __setDarwinLibprocProviderForTest({
    readProcessBsdInfo: (pid: number) => {
      if (!kernel.available) throw new Error('libproc unavailable');
      return {
        pid,
        ppid: 1,
        uid: 501,
        status: kernel.zombie ? 5 : 2,
        comm: 'probe',
        name: 'probe',
        startTvsec,
        startTvusec: kernel.birthMicros,
      };
    },
  } as any);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(execFileSync).mockClear();
  __setDarwinLibprocProviderForTest(null);
  _resetSelfStartIdentityCacheForTest();
  ps.output = `${raw}\n`;
  ps.fail = false;
  ps.afterRead = undefined;
  host.timeZone = 'UTC0';
  kernel.available = true;
  kernel.birthMicros = 123456n;
  kernel.zombie = false;
});

describe('current-process start identity cache', () => {
  it('spawns ps once for the current process however often its identity is read', () => {
    onDarwinWithKernelBirth();

    for (let i = 0; i < 5; i++) expect(readProcessStartIdentity(process.pid)).toBe(raw);
    expect(readDurableProcessIdentity(process.pid)).toBe(raw);

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(1);
  });

  it('preserves a successful ps result without caching when kernel birth is unavailable', () => {
    onDarwinWithKernelBirth();
    kernel.available = false;
    expect(readProcessStartIdentity(process.pid)).toBe(raw);

    host.timeZone = 'America/Los_Angeles';
    ps.output = `${rawLosAngeles}\n`;
    expect(readProcessStartIdentity(process.pid)).toBe(rawLosAngeles);
    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('spawns ps once for another live process while the kernel birth stays the same', () => {
    onDarwinWithKernelBirth();
    const other = process.pid + 1;

    for (let i = 0; i < 5; i++) expect(readProcessStartIdentity(other)).toBe(raw);

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(1);
  });

  it('reads a reused pid of another process fresh, even within the same second', () => {
    onDarwinWithKernelBirth();
    const other = process.pid + 1;

    expect(readProcessStartIdentity(other)).toBe(raw);
    kernel.birthMicros = 123457n;
    ps.output = 'Sat Nov 28 08:00:00 2026\n';
    expect(readProcessStartIdentity(other)).toBe('Sat Nov 28 08:00:00 2026');

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('does not keep a value whose pid was recycled while ps ran', () => {
    onDarwinWithKernelBirth();
    const other = process.pid + 1;
    ps.afterRead = () => { kernel.birthMicros = 999999n; };
    expect(readProcessStartIdentity(other)).toBe(raw);
    ps.afterRead = undefined;
    kernel.birthMicros = 123456n;

    ps.output = 'Sat Nov 28 08:00:00 2026\n';
    expect(readProcessStartIdentity(other)).toBe('Sat Nov 28 08:00:00 2026');
  });

  it('does not keep a value rendered while the host zone was switched', () => {
    onDarwinWithKernelBirth();
    const other = process.pid + 1;
    ps.output = `${rawLosAngeles}\n`;
    ps.afterRead = () => { host.timeZone = 'America/Los_Angeles'; };
    expect(readProcessStartIdentity(other)).toBe(rawLosAngeles);
    ps.afterRead = undefined;
    host.timeZone = 'UTC0';

    ps.output = `${raw}\n`;
    expect(readProcessStartIdentity(other)).toBe(raw);
  });

  it('does not cache another process rendering captured across an ABA timezone toggle', () => {
    onDarwinWithKernelBirth();
    const other = process.pid + 1;
    ps.output = `${rawLosAngeles}\n`;
    ps.afterRead = () => {
      host.timeZone = 'America/Los_Angeles';
      host.timeZone = 'UTC0';
      ps.afterRead = undefined;
    };
    // The first result still comes verbatim from the original ps path.
    expect(readProcessStartIdentity(other)).toBe(rawLosAngeles);

    // The zone is stably UTC again; a cached LA rendering would be wrong. The
    // mismatched rendering must not be pinned, so the next read uses ps once more.
    ps.output = `${raw}\n`;
    expect(readProcessStartIdentity(other)).toBe(raw);
    expect(readProcessStartIdentity(other)).toBe(raw);
    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the process became a zombie', () => { kernel.zombie = true; }],
    ['libproc is unavailable', () => { kernel.available = false; }],
    ['the host zone changed', () => { host.timeZone = 'America/Los_Angeles'; }],
  ])('goes back to ps for another process when %s', (_name, change) => {
    onDarwinWithKernelBirth();
    const other = process.pid + 1;
    expect(readProcessStartIdentity(other)).toBe(raw);

    change();
    ps.output = `${rawLosAngeles}\n`;
    expect(readProcessStartIdentity(other)).toBe(rawLosAngeles);
    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failed Darwin read of the current process', () => {
    onDarwinWithKernelBirth();
    ps.fail = true;
    kernel.available = false;
    expect(readProcessStartIdentity(process.pid)).toBeUndefined();

    ps.fail = false;
    kernel.available = true;
    expect(readProcessStartIdentity(process.pid)).toBe(raw);
    expect(readProcessStartIdentity(process.pid)).toBe(raw);

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failed native Windows read of the current process', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    ps.fail = true;
    expect(readProcessStartIdentity(process.pid)).toBeUndefined();

    ps.fail = false;
    expect(readProcessStartIdentity(process.pid)).toBe(raw);
    expect(readProcessStartIdentity(process.pid)).toBe(raw);

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('renders cached kernel birth in the new host timezone to match fresh peers', () => {
    onDarwinWithKernelBirth();
    const other = process.pid + 1;
    expect(readProcessStartIdentity(process.pid)).toBe(raw);

    host.timeZone = 'America/Los_Angeles';
    ps.output = `${rawLosAngeles}\n`;
    expect(readProcessStartIdentity(process.pid)).toBe(rawLosAngeles);
    expect(readProcessStartIdentity(other)).toBe(rawLosAngeles);
    expect(readDurableProcessIdentity(process.pid)).toBe(rawLosAngeles);

    // Only the fresh peer needed ps after the timezone change.
    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('keeps a post-timezone-change feedback lease live to a cold inspector', () => {
    onDarwinWithKernelBirth();
    const dataDir = mkdtempSync(join(tmpdir(), 'self-start-feedback-'));
    let release: (() => void) | undefined;
    try {
      expect(readDurableProcessIdentity(process.pid)).toBe(raw);
      host.timeZone = 'America/Los_Angeles';
      ps.output = `${rawLosAngeles}\n`;

      release = acquireFeedbackSendLease(dataDir);
      _resetSelfStartIdentityCacheForTest(); // A fresh inspector has no warm self cache.
      expect(inspectSendRecovery(dataDir)).toEqual([
        expect.objectContaining({ processId: process.pid, status: 'live', live: true }),
      ]);
    } finally {
      release?.();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not pin a ps rendering captured during an ABA host timezone change', () => {
    onDarwinWithKernelBirth();
    ps.output = `${rawLosAngeles}\n`;
    ps.afterRead = () => {
      host.timeZone = 'America/Los_Angeles';
      host.timeZone = 'UTC0';
      ps.afterRead = undefined;
    };
    // The first result still comes verbatim from the original ps path.
    expect(readProcessStartIdentity(process.pid)).toBe(rawLosAngeles);

    ps.output = 'Sat Nov 28 08:00:00 2026\n';
    expect(readProcessStartIdentity(process.pid)).toBe(raw);
    expect(readProcessStartIdentity(process.pid)).toBe(raw);
    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(1);
  });

  it('uses fresh ps reads while the host timezone is unknown, then reuses kernel birth', () => {
    onDarwinWithKernelBirth();
    host.timeZone = undefined;
    expect(readProcessStartIdentity(process.pid)).toBe(raw);
    ps.output = `${rawLosAngeles}\n`;
    expect(readProcessStartIdentity(process.pid)).toBe(rawLosAngeles);

    host.timeZone = 'America/Los_Angeles';
    expect(readProcessStartIdentity(process.pid)).toBe(rawLosAngeles);
    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('does not cache legacy self strings on POSIX without canonical birth data', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('freebsd');
    expect(readProcessStartIdentity(process.pid)).toBe(raw);
    ps.output = `${rawLosAngeles}\n`;
    expect(readProcessStartIdentity(process.pid)).toBe(rawLosAngeles);
    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('keeps a post-timezone-change file lock live to a cold inspector', () => {
    onDarwinWithKernelBirth();
    const dataDir = mkdtempSync(join(tmpdir(), 'self-start-file-lock-'));
    const target = join(dataDir, 'data.json');
    let held: { release(): void } | undefined;
    let inspector: { release(): void } | undefined;
    try {
      const warm = acquireFileLockSync(target);
      expect(JSON.parse(readFileSync(`${target}.lock`, 'utf8'))).toMatchObject({ procStart: raw });
      warm.release(); // Warm the writer-side identity path.
      host.timeZone = 'America/Los_Angeles';
      ps.output = `${rawLosAngeles}\n`;
      held = acquireFileLockSync(target);
      expect(JSON.parse(readFileSync(`${target}.lock`, 'utf8'))).toMatchObject({ procStart: rawLosAngeles });

      _resetSelfStartIdentityCacheForTest();
      expect(() => {
        inspector = acquireFileLockSync(target, { minStaleAge: 0, maxWaitMs: 10 });
      }).toThrow(FileLockTimeoutError);
    } finally {
      inspector?.release();
      held?.release();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('retries file-lock identity after a transient failure instead of staying PID-only', () => {
    onDarwinWithKernelBirth();
    const dataDir = mkdtempSync(join(tmpdir(), 'self-start-file-lock-retry-'));
    const target = join(dataDir, 'data.json');
    try {
      ps.fail = true;
      kernel.available = false;
      const first = acquireFileLockSync(target);
      expect(readFileSync(`${target}.lock`, 'utf8')).toBe(String(process.pid));
      first.release();

      ps.fail = false;
      kernel.available = true;
      const second = acquireFileLockSync(target);
      expect(JSON.parse(readFileSync(`${target}.lock`, 'utf8'))).toMatchObject({
        pid: process.pid,
        procStart: raw,
      });
      second.release();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
