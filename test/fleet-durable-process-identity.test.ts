// Must stay first: this file mocks node:fs and therefore requires the data-dir fence.
import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';

const ps = vi.hoisted(() => ({ output: 'Fri Nov 27 19:32:34 2026\n' }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: vi.fn(() => ps.output) };
});
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    existsSync: (path: Parameters<typeof actual.existsSync>[0]) =>
      path === '/usr/bin/ps' || path === '/bin/ps' ? true : actual.existsSync(path),
  };
});

import {
  canFleetIdentityProvePidReuse,
  FLEET_LSTART_UTC_V1_PREFIX,
  parsePosixLstartAndCommand,
  readDurableProcessIdentity,
  readFleetDurableProcessIdentity,
  readPosixFleetProcessSnapshot,
  readProcessStartIdentity,
} from '../src/utils/process-identity.js';
import { __setDarwinLibprocProviderForTest } from '../src/utils/darwin-libproc.js';

const raw = 'Fri Nov 27 19:32:34 2026';

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(execFileSync).mockClear();
  __setDarwinLibprocProviderForTest(null);
});

describe('fleet durable POSIX process identity', () => {
  it('versions fresh fleet identities and pins only their ps rendering to UTC', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const readProcessBsdInfo = vi.fn(() => { throw new Error('libproc must remain the ps fallback'); });
    __setDarwinLibprocProviderForTest({ readProcessBsdInfo } as any);

    expect(readProcessStartIdentity(61)).toBe(raw);
    expect(readDurableProcessIdentity(61)).toBe(raw);
    expect(readFleetDurableProcessIdentity(61)).toBe(`${FLEET_LSTART_UTC_V1_PREFIX}${raw}`);

    expect(readProcessBsdInfo).not.toHaveBeenCalled();
    const calls = vi.mocked(execFileSync).mock.calls;
    expect(calls).toHaveLength(3);
    expect(calls[0][2]?.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C' });
    expect(calls[1][2]?.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C' });
    expect(calls[2][2]?.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C', TZ: 'UTC0' });
  });

  it('reads a recorded legacy identity with the legacy renderer for upgrade compatibility', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');

    expect(readFleetDurableProcessIdentity(61, raw)).toBe(raw);
    expect(readFleetDurableProcessIdentity(61, `${FLEET_LSTART_UTC_V1_PREFIX}${raw}`))
      .toBe(`${FLEET_LSTART_UTC_V1_PREFIX}${raw}`);

    const calls = vi.mocked(execFileSync).mock.calls;
    expect(calls[0][2]?.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C' });
    expect(calls[1][2]?.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C', TZ: 'UTC0' });
  });

  it('allows only versioned POSIX identities to prove PID reuse', () => {
    expect(canFleetIdentityProvePidReuse(raw, 'darwin')).toBe(false);
    expect(canFleetIdentityProvePidReuse(FLEET_LSTART_UTC_V1_PREFIX, 'darwin')).toBe(false);
    expect(canFleetIdentityProvePidReuse(`${FLEET_LSTART_UTC_V1_PREFIX}${raw}`, 'darwin')).toBe(true);
    expect(canFleetIdentityProvePidReuse(raw, 'linux')).toBe(true);
    expect(canFleetIdentityProvePidReuse(raw, 'win32')).toBe(true);
  });

  it('parses combined POSIX ps lstart and command lines preserving single-digit day spacing', () => {
    expect(parsePosixLstartAndCommand('Tue Dec  8 07:27:50 2026     /opt/botmux __supervisor --flag\n')).toEqual({
      lstart: 'Tue Dec  8 07:27:50 2026',
      commandLine: '/opt/botmux __supervisor --flag',
    });
    expect(parsePosixLstartAndCommand('Fri Nov 27 11:32:34 2026 node /opt/botmux/dist/index-supervisor.js')).toEqual({
      lstart: 'Fri Nov 27 11:32:34 2026',
      commandLine: 'node /opt/botmux/dist/index-supervisor.js',
    });
    expect(parsePosixLstartAndCommand('Tue Dec  8 07:27:50 2026')).toBeUndefined();
    expect(parsePosixLstartAndCommand('   ')).toBeUndefined();
    expect(parsePosixLstartAndCommand('not-a-timestamp /opt/botmux')).toBeUndefined();
  });

  it('reads darwin birth identity and command in a single ps invocation and forwards timeoutMs', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.mocked(execFileSync).mockReturnValueOnce(`${raw}     /opt/botmux __supervisor\n` as never);

    expect(readPosixFleetProcessSnapshot(61, `${FLEET_LSTART_UTC_V1_PREFIX}${raw}`, 5_000)).toEqual({
      identity: `${FLEET_LSTART_UTC_V1_PREFIX}${raw}`,
      commandLine: '/opt/botmux __supervisor',
    });
    const calls = vi.mocked(execFileSync).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual(['-ww', '-o', 'lstart=,command=', '-p', '61']);
    expect(calls[0][2]?.timeout).toBe(5_000);
    expect(calls[0][2]?.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C', TZ: 'UTC0' });

    vi.mocked(execFileSync).mockReturnValueOnce(`${raw} /opt/botmux __supervisor\n` as never);
    expect(readPosixFleetProcessSnapshot(61, raw, 5_000)).toEqual({
      identity: raw,
      commandLine: '/opt/botmux __supervisor',
    });
    expect(vi.mocked(execFileSync).mock.calls[1][2]?.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C' });
  });

  it('marks combined POSIX snapshot unsupported on Linux and Windows without invoking ps', () => {
    for (const plat of ['linux', 'win32'] as const) {
      vi.spyOn(process, 'platform', 'get').mockReturnValue(plat);
      expect(readPosixFleetProcessSnapshot(61)).toBe('unsupported');
    }
    expect(execFileSync).not.toHaveBeenCalled();
  });
});
