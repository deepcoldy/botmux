// Must stay first: this file mocks node:fs and therefore requires the data-dir fence.
import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ps = { output: 'Fri Nov 27 19:32:34 2026\n', fail: false };
vi.mock('node:child_process', () => {
  const actual = require('node:child_process') as typeof import('node:child_process');
  return {
    ...actual,
    execFileSync: vi.fn(() => {
      if (ps.fail) throw new Error('spawn stalled');
      return ps.output;
    }),
  };
});
vi.mock('node:fs', () => {
  const actual = require('node:fs') as typeof import('node:fs');
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === '/usr/bin/ps' || path === '/bin/ps' ? true : actual.existsSync(path),
  };
});

import {
  _resetSelfStartIdentityCacheForTest,
  readDurableProcessIdentity,
  readProcessStartIdentity,
} from '../src/utils/process-identity.js';
import { __setDarwinLibprocProviderForTest } from '../src/utils/darwin-libproc.js';

const raw = 'Fri Nov 27 19:32:34 2026';

function onDarwinWithoutLibproc(): void {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  // Keep the libproc fallback out of the picture: only the ps path is under test.
  __setDarwinLibprocProviderForTest({
    readProcessBsdInfo: () => { throw new Error('libproc unavailable'); },
  } as any);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(execFileSync).mockClear();
  __setDarwinLibprocProviderForTest(null);
  _resetSelfStartIdentityCacheForTest();
  ps.output = `${raw}\n`;
  ps.fail = false;
});

describe('current-process start identity cache', () => {
  it('spawns ps once for the current process however often its identity is read', () => {
    onDarwinWithoutLibproc();

    for (let i = 0; i < 5; i++) expect(readProcessStartIdentity(process.pid)).toBe(raw);
    expect(readDurableProcessIdentity(process.pid)).toBe(raw);

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(1);
  });

  it('still reads other processes fresh, since their pid may be reused', () => {
    onDarwinWithoutLibproc();
    const other = process.pid + 1;

    expect(readProcessStartIdentity(other)).toBe(raw);
    ps.output = 'Sat Nov 28 08:00:00 2026\n';
    expect(readProcessStartIdentity(other)).toBe('Sat Nov 28 08:00:00 2026');

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });

  it('does not cache a failed read of the current process', () => {
    onDarwinWithoutLibproc();

    ps.fail = true;
    expect(readProcessStartIdentity(process.pid)).toBeUndefined();
    ps.fail = false;
    expect(readProcessStartIdentity(process.pid)).toBe(raw);
    expect(readProcessStartIdentity(process.pid)).toBe(raw);

    expect(vi.mocked(execFileSync)).toHaveBeenCalledTimes(2);
  });
});
