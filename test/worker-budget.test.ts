import { describe, expect, it, vi } from 'vitest';
import {
  checkWorkerAdmission,
  DEFAULT_MAX_MEMORY_FULL_AVG10,
  evaluateWorkerAdmission,
  readHostMemoryPressure,
  resolveWorkerPressurePolicy,
  tierWorkerAdmission,
  MARGINAL_AVAILABLE_MEMORY_MARGIN,
  type HostMemoryPressure,
} from '../src/core/worker-budget.js';

const GIB = 1024 ** 3;

function hostPressure(overrides: Partial<HostMemoryPressure> = {}): HostMemoryPressure {
  return {
    totalMemoryBytes: 32 * GIB,
    totalMemorySource: 'host',
    availableMemorySource: 'unavailable',
    memoryFullAvg10Source: 'unavailable',
    warnings: [],
    ...overrides,
  };
}

function fixtureReader(files: Record<string, string>): (path: string) => string {
  return path => {
    if (path in files) return files[path];
    throw Object.assign(new Error(`missing fixture: ${path}`), { code: 'ENOENT' });
  };
}

// Like fixtureReader but records every probed path so tests can assert that
// host-wide files were deliberately NOT substituted for container metrics.
function recordingReader(files: Record<string, string>) {
  return vi.fn((path: string): string => {
    if (path in files) return files[path];
    throw Object.assign(new Error(`missing fixture: ${path}`), { code: 'ENOENT' });
  });
}

const V1_MEMORY_MOUNTINFO = '35 29 0:31 / /sys/fs/cgroup/memory rw,nosuid,nodev,noexec,relatime shared:16 - cgroup cgroup rw,memory';
const V1_SENTINEL = '9223372036854771712';
const V1_ROOT = '/sys/fs/cgroup/memory';

describe('worker memory admission', () => {
  it.each(['/', '/user.slice/session.scope'])(
    'enforces host reserve when the v2 root has no memory.max (membership %s)', membership => {
      const files: Record<string, string> = {
        '/proc/self/cgroup': `0::${membership}\n`,
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup/user.slice/session.scope/memory.max': 'max\n',
        '/sys/fs/cgroup/user.slice/memory.max': 'max\n',
        '/proc/meminfo': 'MemAvailable: 262144 kB\n',
        '/proc/pressure/memory': 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0\n',
      };
      const pressure = readHostMemoryPressure({
        platform: 'linux', totalMemoryBytes: 3 * GIB,
        readFile: path => {
          if (path === '/sys/fs/cgroup/memory.max') throw Object.assign(new Error('missing root limit'), { code: 'ENOENT' });
          if (path in files) return files[path]!;
          // Real readFileSync reports ENOENT for absent files (e.g. the
          // non-root-only cgroup.events probe at the genuine v2 root).
          throw Object.assign(new Error(`ENOENT: no such file: ${path}`), { code: 'ENOENT' });
        },
      });
      expect(pressure).toMatchObject({ availableMemoryBytes: GIB / 4,
        availableMemorySource: 'host', memoryFullAvg10Source: 'host', warnings: [] });
      expect(evaluateWorkerAdmission(pressure,
        { minAvailableMemoryBytes: GIB / 2 }).allowed).toBe(false);
    },
  );

  it.each([
    { mountRoot: '/', code: 'EACCES', missing: '/sys/fs/cgroup/memory.max' },
    { mountRoot: '/tenant', code: 'ENOENT', missing: '/sys/fs/cgroup/memory.max' },
    { mountRoot: '/', code: 'ENOENT', missing: '/sys/fs/cgroup/user.slice/memory.max' },
  ])('does not treat inaccessible or partial v2 limits as an unlimited host: %o', ({ mountRoot, code, missing }) => {
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/user.slice\n',
      '/proc/self/mountinfo': `29 23 0:26 ${mountRoot} /sys/fs/cgroup rw - cgroup2 cgroup rw\n`,
      '/sys/fs/cgroup/user.slice/memory.max': 'max\n',
      '/sys/fs/cgroup/memory.max': 'max\n',
    };
    const pressure = readHostMemoryPressure({ platform: 'linux', totalMemoryBytes: 3 * GIB,
      readFile: path => {
        if (path === missing) throw Object.assign(new Error('unreadable limit'), { code });
        return fixtureReader(files)(path);
      },
    });
    expect(pressure.availableMemorySource).toBe('unavailable');
    expect(pressure.warnings.length).toBeGreaterThan(0);
  });

  it('does not treat a cgroup-namespace root carrying cgroup.events as the real v2 root', () => {
    // A child cgroup namespace or delegated bind mount can report mountinfo
    // root `/` while the mount point is a non-root cgroup: the non-root-only
    // cgroup.events file exists there (verified on kernel 5.15: the genuine
    // root lacks both memory.max and cgroup.events; a child has cgroup.events
    // even without the memory controller). Hidden ancestor limits still apply,
    // so host metrics must not be substituted.
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/\n',
      '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
      '/sys/fs/cgroup/cgroup.events': 'populated 1\nfrozen 0\n',
      '/proc/meminfo': 'MemAvailable: 1048576 kB\n',
      '/proc/pressure/memory': 'full avg10=99.00 avg60=0.00 avg300=0.00 total=0\n',
    };
    const reads: string[] = [];
    const pressure = readHostMemoryPressure({
      platform: 'linux', totalMemoryBytes: 8 * GIB,
      readFile: path => {
        reads.push(path);
        if (path === '/sys/fs/cgroup/memory.max') {
          throw Object.assign(new Error('missing root limit'), { code: 'ENOENT' });
        }
        if (path in files) return files[path]!;
        throw Object.assign(new Error(`ENOENT: no such file: ${path}`), { code: 'ENOENT' });
      },
    });
    expect(pressure.availableMemorySource).toBe('unavailable');
    expect(pressure.memoryFullAvg10Source).toBe('unavailable');
    expect(pressure.warnings.length).toBeGreaterThan(0);
    expect(reads).not.toContain('/proc/meminfo');
    expect(reads).not.toContain('/proc/pressure/memory');
  });

  describe('visible limits in a partial cgroup hierarchy', () => {
    const mountPoint = '/sys/fs/cgroup';
    const v2Mount = `29 23 0:26 /tenant ${mountPoint} rw - cgroup2 cgroup rw`;

    function v2Check(membership: string, mountinfo: string, data: Record<string, string>) {
      const readFile = recordingReader({
        '/proc/self/cgroup': `0::${membership}\n`,
        '/proc/self/mountinfo': mountinfo,
        '/proc/meminfo': 'MemAvailable: 1 kB\n',
        '/proc/pressure/memory': 'full avg10=99.00 avg60=0.00 avg300=0.00 total=0\n',
        ...data,
      });
      const decision = checkWorkerAdmission(undefined, { platform: 'linux', totalMemoryBytes: 16 * GIB, readFile });
      expect(readFile).not.toHaveBeenCalledWith('/proc/meminfo');
      expect(readFile).not.toHaveBeenCalledWith('/proc/pressure/memory');
      return decision;
    }

    function v2Limit(path: string, total: number, current: number, psi = 0) {
      return {
        [`${path}/memory.max`]: String(total),
        [`${path}/memory.current`]: String(current),
        [`${path}/memory.stat`]: 'inactive_file 0\n',
        [`${path}/memory.pressure`]: `full avg10=${psi}.00 avg60=0.00 avg300=0.00 total=0\n`,
      };
    }

    it('rejects at the mounted cgroup root when its membership is an exact match', () => {
      const decision = v2Check('/tenant', v2Mount, v2Limit(mountPoint, 2 * GIB, 31 * GIB / 16));
      expect(decision.allowed).toBe(false);
      expect(decision.pressure).toMatchObject({ cgroupPath: mountPoint, availableMemoryBytes: GIB / 16 });
      expect(decision.policy.minAvailableMemoryBytes).toBe(GIB / 2);
      expect(tierWorkerAdmission(decision)).toBe('hard');
    });

    it('reads the visible cgroup mount on a verified stack', () => {
      const mounts = [
        '27 23 0:24 / /sys rw - sysfs sysfs rw',
        `28 27 0:26 /other ${mountPoint} rw - cgroup2 cgroup rw`,
        v2Mount.replace('29 23', '29 28'),
      ];
      const decision = v2Check('/tenant', mounts.join('\n'), v2Limit(mountPoint, 2 * GIB, 31 * GIB / 16));
      expect(decision.allowed).toBe(false);
      expect(decision.pressure.cgroupPath).toBe(mountPoint);
    });

    it('uses the proven ancestor pressure for marginal admission through both mount views', () => {
      const narrower = '30 23 0:26 /tenant/app /run/app-cgroup rw - cgroup2 cgroup rw';
      const decision = v2Check('/tenant/app', `${narrower}\n${v2Mount}`, {
        ...v2Limit('/run/app-cgroup', GIB, GIB / 2),
        ...v2Limit(`${mountPoint}/app`, GIB, GIB / 2),
        ...v2Limit(mountPoint, 4 * GIB, 49 * GIB / 16),
      });
      expect(decision.allowed).toBe(false);
      expect(decision.pressure).toMatchObject({ cgroupPath: mountPoint, availableMemoryBytes: 15 * GIB / 16 });
      expect(decision.policy.minAvailableMemoryBytes).toBe(GIB);
      expect(tierWorkerAdmission(decision)).toBe('marginal');
    });

    it('honours PSI at a verified visible limit alongside healthy local headroom', () => {
      const decision = v2Check('/tenant', v2Mount, v2Limit(mountPoint, 2 * GIB, GIB / 2, 25));
      expect(decision.allowed).toBe(false);
      expect(decision.pressure.memoryFullAvg10).toBe(25);
      expect(decision.pressure.availableMemoryBytes).toBeUndefined();
      expect(tierWorkerAdmission(decision)).toBe('hard');
    });

    it('attributes a PSI-only rejection to the PSI-worst boundary across hierarchy levels', () => {
      // One delegated mount walk yields two verified boundaries: the leaf has
      // the tightest relative available score but stays above its own reserve
      // (no available reason); the mount root carries the PSI trigger. The
      // reported cgroupPath/policy must follow the PSI-selected boundary.
      const decision = v2Check('/tenant/app', v2Mount, {
        ...v2Limit(`${mountPoint}/app`, 4 * GIB, 3 * GIB, 0),
        ...v2Limit(mountPoint, 2 * GIB, GIB / 2, 25),
      });
      expect(decision.allowed).toBe(false);
      expect(decision.reasons).toEqual(['memory full PSI avg10 25.00% reached 20.00%']);
      expect(decision.pressure.cgroupPath).toBe(mountPoint);
      expect(decision.policy.minAvailableMemoryBytes).toBe(GIB / 2);
      expect(decision.pressure.memoryFullAvg10).toBe(25);
      expect(tierWorkerAdmission(decision)).toBe('hard');
    });

    it('does not veto on working-set headroom when the visible cache count is unknown', () => {
      const data = v2Limit(mountPoint, 2 * GIB, 31 * GIB / 16);
      delete data[`${mountPoint}/memory.stat`];
      expect(v2Check('/tenant', v2Mount, data).allowed).toBe(true);
    });

    it.each([
      ['delegated bind mount', '/tenant/app', v2Mount, ''],
      ['cgroup namespace remount', '/app', v2Mount.replace('/tenant', '/'), 'populated 1\nfrozen 0\n'],
    ])('keeps effective headroom unavailable when %s hides ancestors and local pressure passes',
      (_name, membership, mountinfo, events) => {
        const decision = v2Check(membership, mountinfo, {
          ...v2Limit(`${mountPoint}/app`, GIB, GIB / 2),
          ...v2Limit(mountPoint, 4 * GIB, GIB),
          [`${mountPoint}/cgroup.events`]: events,
        });
        expect(decision.allowed).toBe(true);
        expect(decision.pressure.availableMemoryBytes).toBeUndefined();
        expect(decision.pressure.memoryFullAvg10).toBeUndefined();
      });

    it.each([
      ['unrelated subtree', '/other/app', v2Mount, '/other/app'],
      ['shared path prefix only', '/tenant2/app', v2Mount, '/tenant2/app'],
      ['trailing space aliases a sibling', '/tenant/app ', v2Mount, '/app'],
      ['namespace parent traversal', '/../tenant/app', v2Mount, '/app'],
      ['stacked mount at the candidate root', '/tenant/app', `${v2Mount}\n30 23 0:26 /other ${mountPoint} rw - cgroup2 cgroup rw`, '/app'],
      ['nested mount over the candidate child', '/tenant/app', `${v2Mount}\n30 29 0:26 /other ${mountPoint}/app rw - cgroup2 cgroup rw`, '/app'],
      ['file mount over the candidate metric', '/tenant/app', `${v2Mount}\n30 29 0:26 /other/memory.current ${mountPoint}/app/memory.current rw - cgroup2 cgroup rw`, '/app'],
    ])('ignores a finite limit from an ambiguous mount (%s)', (_name, membership, mountinfo, leaf) => {
      const decision = v2Check(membership, mountinfo, {
        [`${mountPoint}/memory.max`]: 'max\n',
        ...v2Limit(`${mountPoint}${leaf}`, 2 * GIB, 31 * GIB / 16),
      });
      expect(decision.allowed).toBe(true);
      expect(decision.pressure.availableMemorySource).toBe('unavailable');
    });

    it('does not read cgroup files through a mount covering the candidate parent', () => {
      const lower = '28 23 0:25 / /sub rw - tmpfs tmpfs rw';
      const hidden = '29 28 0:26 /tenant /sub/cg rw - cgroup2 cgroup rw';
      const upper = '30 28 0:27 / /sub rw - tmpfs tmpfs rw';
      const decision = v2Check('/tenant/app', [lower, hidden, upper].join('\n'), {
        ...v2Limit('/sub/cg/app', 2 * GIB, 31 * GIB / 16),
        '/sub/cg/memory.max': 'max\n',
      });
      expect(decision.allowed).toBe(true);
      expect(decision.pressure.availableMemorySource).toBe('unavailable');
    });

    it('ignores a mount hidden by a nearer mount on its path', () => {
      const parent = '28 23 0:25 / /outer rw - tmpfs tmpfs rw';
      const hidden = '29 28 0:26 /tenant /outer/sub/cg rw - cgroup2 cgroup rw';
      const covering = '30 28 0:27 / /outer/sub rw - tmpfs tmpfs rw';
      const decision = v2Check('/tenant/app', [parent, hidden, covering].join('\n'), {
        ...v2Limit('/outer/sub/cg/app', 2 * GIB, 31 * GIB / 16),
        '/outer/sub/cg/memory.max': 'max\n',
      });
      expect(decision.allowed).toBe(true);
    });

    it('honours a finite, explicitly mapped v1 ancestor on a hybrid host', () => {
      const readFile = recordingReader({
        '/proc/self/cgroup': '0::/\n4:cpu,memory:/tenant/app\n',
        '/proc/self/mountinfo': [
          `29 23 0:26 / ${mountPoint} rw - cgroup2 cgroup rw`,
          `30 29 0:31 /tenant ${V1_ROOT} rw - cgroup cgroup rw,cpu,memory`,
        ].join('\n'),
        [`${mountPoint}/memory.max`]: 'max\n',
        [`${V1_ROOT}/app/memory.limit_in_bytes`]: V1_SENTINEL,
        [`${V1_ROOT}/memory.limit_in_bytes`]: String(2 * GIB),
        [`${V1_ROOT}/memory.usage_in_bytes`]: String(31 * GIB / 16),
        [`${V1_ROOT}/memory.stat`]: 'inactive_file 0\ntotal_inactive_file 0\n',
      });
      const decision = checkWorkerAdmission(undefined, { platform: 'linux', totalMemoryBytes: 16 * GIB, readFile });
      expect(decision.allowed).toBe(false);
      expect(decision.pressure).toMatchObject({ cgroupPath: V1_ROOT, availableMemorySource: 'cgroup-v1' });
      expect(readFile).not.toHaveBeenCalledWith('/proc/meminfo');
      expect(readFile).not.toHaveBeenCalledWith('/proc/pressure/memory');
    });
  });

  it.each([
    {
      name: 'delegated v1 memory mount with a finite leaf limit',
      cgroup: '0::/\n4:memory:/docker/demo\n',
      mountinfo: '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n'
        + '30 29 0:30 /docker /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory\n',
      v1LimitPath: '/sys/fs/cgroup/memory/demo/memory.limit_in_bytes',
      v1Limit: String(8 * GIB),
    },
    {
      name: 'v1 root memory limit unreadable (EACCES)',
      cgroup: '0::/\n9:memory:/\n',
      mountinfo: '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n'
        + '30 29 0:31 / /sys/fs/cgroup/memory rw - cgroup cgroup rw,memory\n',
      v1LimitPath: '/sys/fs/cgroup/memory/memory.limit_in_bytes',
      v1Limit: undefined as string | undefined,
    },
  ])('keeps host metrics off when v2 proves unlimited but v1 is unavailable: $name', shape => {
    const files: Record<string, string> = {
      '/proc/self/cgroup': shape.cgroup,
      '/proc/self/mountinfo': shape.mountinfo,
      '/proc/meminfo': 'MemAvailable: 1048576 kB\n',
      '/proc/pressure/memory': 'full avg10=99.00 avg60=0.00 avg300=0.00 total=0\n',
    };
    if (shape.v1Limit !== undefined) files[shape.v1LimitPath] = shape.v1Limit;
    const reads: string[] = [];
    const pressure = readHostMemoryPressure({
      platform: 'linux', totalMemoryBytes: 8 * GIB,
      readFile: path => {
        reads.push(path);
        if (path === '/sys/fs/cgroup/memory.max') {
          throw Object.assign(new Error('missing v2 root limit'), { code: 'ENOENT' });
        }
        if (path === shape.v1LimitPath && shape.v1Limit === undefined) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        if (path in files) return files[path]!;
        throw Object.assign(new Error(`ENOENT: no such file: ${path}`), { code: 'ENOENT' });
      },
    });
    expect(pressure.availableMemorySource).toBe('unavailable');
    expect(pressure.memoryFullAvg10Source).toBe('unavailable');
    expect(pressure.warnings.length).toBeGreaterThan(0);
    expect(reads).not.toContain('/proc/meminfo');
    expect(reads).not.toContain('/proc/pressure/memory');
  });

  it('parses host MemAvailable and memory full PSI fixtures', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '1:name=systemd:/\n',
        '/proc/meminfo': 'MemTotal:       33554432 kB\nMemAvailable:    6291456 kB\n',
        '/proc/pressure/memory': 'some avg10=1.00 avg60=2.00 avg300=3.00 total=1\nfull avg10=7.25 avg60=2.00 avg300=1.00 total=2\n',
      }),
    });
    expect(pressure.availableMemoryBytes).toBe(6 * GIB);
    expect(pressure.memoryFullAvg10).toBe(7.25);
    expect(pressure.totalMemorySource).toBe('host');
    expect(pressure.availableMemorySource).toBe('host');
    expect(pressure.memoryFullAvg10Source).toBe('host');
    expect(pressure.warnings).toEqual([]);
  });

  it('uses finite cgroup-v2 memory and pressure from the same boundary', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 64 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/docker/demo\n',
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup/docker/demo/memory.max': String(8 * GIB),
        '/sys/fs/cgroup/docker/demo/memory.current': String(3 * GIB),
        '/sys/fs/cgroup/docker/demo/memory.stat': `anon ${2 * GIB}\ninactive_file ${GIB}\n`,
        '/sys/fs/cgroup/docker/demo/memory.pressure': 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=2.50 avg60=0.00 avg300=0.00 total=0\n',
        '/sys/fs/cgroup/docker/memory.max': 'max\n',
        '/sys/fs/cgroup/memory.max': 'max\n',
        '/proc/meminfo': 'MemAvailable: 1 kB\n',
        '/proc/pressure/memory': 'full avg10=99.00 avg60=0.00 avg300=0.00 total=0\n',
      }),
    });
    expect(pressure).toMatchObject({
      totalMemoryBytes: 8 * GIB,
      availableMemoryBytes: 6 * GIB,
      memoryFullAvg10: 2.5,
      totalMemorySource: 'cgroup-v2',
      availableMemorySource: 'cgroup-v2',
      memoryFullAvg10Source: 'cgroup-v2',
      cgroupPath: '/sys/fs/cgroup/docker/demo',
      warnings: [],
    });
    expect(resolveWorkerPressurePolicy(undefined, pressure.totalMemoryBytes).minAvailableMemoryBytes).toBe(2 * GIB);
  });

  it('ignores a total_inactive_file key on cgroup v2 even when present', () => {
    // v2 memory.stat has no total_* twin — its inactive_file already covers
    // the whole cgroup tree. Guard the version gate: a stray (or future)
    // total_inactive_file must never be preferred over inactive_file on v2,
    // or the working set would be understated by the difference (1 GiB here).
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 64 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/docker/demo\n',
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup/docker/demo/memory.max': String(8 * GIB),
        '/sys/fs/cgroup/docker/demo/memory.current': String(5 * GIB),
        '/sys/fs/cgroup/docker/demo/memory.stat': `inactive_file ${3 * GIB}\ntotal_inactive_file ${4 * GIB}\n`,
        '/sys/fs/cgroup/docker/demo/memory.pressure': 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0\n',
        '/sys/fs/cgroup/docker/memory.max': 'max\n',
        '/sys/fs/cgroup/memory.max': 'max\n',
      }),
    });
    expect(pressure.availableMemoryBytes).toBe(6 * GIB);
  });

  it('uses a finite cgroup ancestor when the leaf is unlimited', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 64 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/tenant/session\n',
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup/tenant/session/memory.max': 'max\n',
        '/sys/fs/cgroup/tenant/memory.max': String(10 * GIB),
        '/sys/fs/cgroup/tenant/memory.current': String(4 * GIB),
        '/sys/fs/cgroup/tenant/memory.stat': 'inactive_file 0\n',
        '/sys/fs/cgroup/tenant/memory.pressure': 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0\n',
      }),
    });
    expect(pressure.totalMemoryBytes).toBe(10 * GIB);
    expect(pressure.availableMemoryBytes).toBe(6 * GIB);
    expect(pressure.totalMemorySource).toBe('cgroup-v2');
  });

  it('blocks on a tighter finite ancestor even when the leaf has ample headroom', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 64 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/tenant/session\n',
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup/tenant/session/memory.max': String(16 * GIB),
        '/sys/fs/cgroup/tenant/session/memory.current': String(2 * GIB),
        '/sys/fs/cgroup/tenant/session/memory.stat': 'inactive_file 0\n',
        '/sys/fs/cgroup/tenant/session/memory.pressure': 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0\n',
        '/sys/fs/cgroup/tenant/memory.max': String(8 * GIB),
        '/sys/fs/cgroup/tenant/memory.current': String(7 * GIB),
        '/sys/fs/cgroup/tenant/memory.stat': 'inactive_file 0\n',
        '/sys/fs/cgroup/tenant/memory.pressure': 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0\n',
        '/sys/fs/cgroup/memory.max': 'max\n',
      }),
    });
    expect(pressure.cgroupBoundaries).toHaveLength(2);
    const decision = evaluateWorkerAdmission(pressure);
    expect(decision.allowed).toBe(false);
    expect(decision.pressure.totalMemoryBytes).toBe(8 * GIB);
    expect(decision.reasons).toEqual(['available memory 1.0 GiB is below the reserved 2.0 GiB']);
  });

  it('fails open instead of trusting a partial hierarchy when mountinfo is unavailable', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/docker/demo\n',
        '/sys/fs/cgroup/docker/demo/memory.max': 'max\n',
        '/sys/fs/cgroup/docker/memory.max': 'max\n',
        '/sys/fs/cgroup/memory.max': 'max\n',
        '/proc/meminfo': 'MemAvailable: 1 kB\n',
      }),
    });
    expect(pressure.availableMemoryBytes).toBeUndefined();
    expect(pressure.availableMemorySource).toBe('unavailable');
    expect(pressure.warnings.join('\n')).toContain('does not expose the full cgroup-v2 hierarchy');
  });

  it('falls back to host metrics when the cgroup hierarchy is unlimited', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/docker/demo\n',
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup/docker/demo/memory.max': 'max\n',
        '/sys/fs/cgroup/docker/memory.max': 'max\n',
        '/sys/fs/cgroup/memory.max': 'max\n',
        '/proc/meminfo': 'MemAvailable: 12582912 kB\n',
        '/proc/pressure/memory': 'full avg10=3.00 avg60=0.00 avg300=0.00 total=0\n',
      }),
    });
    expect(pressure.totalMemoryBytes).toBe(32 * GIB);
    expect(pressure.availableMemoryBytes).toBe(12 * GIB);
    expect(pressure.memoryFullAvg10).toBe(3);
    expect(pressure.totalMemorySource).toBe('host');
  });

  it('does not mix host availability into a finite cgroup with missing current usage', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/docker/demo\n',
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup/docker/demo/memory.max': String(8 * GIB),
        '/sys/fs/cgroup/docker/demo/memory.pressure': 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0\n',
        '/proc/meminfo': 'MemAvailable: 1 kB\n',
      }),
    });
    expect(pressure.totalMemorySource).toBe('cgroup-v2');
    expect(pressure.availableMemoryBytes).toBeUndefined();
    expect(pressure.availableMemorySource).toBe('unavailable');
    expect(pressure.memoryFullAvg10).toBe(1);
    expect(evaluateWorkerAdmission(pressure).allowed).toBe(true);
  });

  it('blocks low available memory or critical full PSI and permits normal pressure', () => {
    const normal = evaluateWorkerAdmission(hostPressure({
      availableMemoryBytes: 12 * GIB,
      availableMemorySource: 'host',
      memoryFullAvg10: 1,
      memoryFullAvg10Source: 'host',
    }));
    expect(normal.allowed).toBe(true);
    expect(normal.policy.minAvailableMemoryBytes).toBe(4 * GIB);
    expect(normal.policy.maxMemoryFullAvg10).toBe(DEFAULT_MAX_MEMORY_FULL_AVG10);

    expect(evaluateWorkerAdmission(hostPressure({
      availableMemoryBytes: 2 * GIB,
      availableMemorySource: 'host',
      memoryFullAvg10: 1,
      memoryFullAvg10Source: 'host',
    })).allowed).toBe(false);
    expect(evaluateWorkerAdmission(hostPressure({
      availableMemoryBytes: 12 * GIB,
      availableMemorySource: 'host',
      memoryFullAvg10: 35,
      memoryFullAvg10Source: 'host',
    })).allowed).toBe(false);
  });

  it('caps the default reserve at the 4 GiB spawn-cost cap instead of scaling with host capacity', () => {
    // Host RAM and finite cgroup limits share one formula: min(4 GiB cap, 25%
    // of the total). ≥16 GiB stays at the cap; smaller boxes scale down.
    for (const [totalGiB, expectedGiB] of [
      [2, 0.5], [4, 1], [8, 2], [16, 4], [32, 4], [64, 4], [248, 4],
    ] as const) {
      expect(
        resolveWorkerPressurePolicy(undefined, totalGiB * GIB).minAvailableMemoryBytes,
      ).toBe(expectedGiB * GIB);
    }
  });

  it('never defaults to a host reserve the host can never satisfy', () => {
    // A flat 4 GiB host floor exceeds the whole RAM of a sub-4 GiB VPS, so
    // MemAvailable can never reach it and every worker fork was rejected.
    for (const totalGiB of [1, 2, 3, 3.7, 4, 4.5, 6, 8, 12]) {
      const reserve = resolveWorkerPressurePolicy(undefined, totalGiB * GIB).minAvailableMemoryBytes;
      expect(reserve).toBeLessThanOrEqual(totalGiB * GIB / 2);
    }
  });

  it('admits a worker on a sub-4 GiB host that has room for one more CLI', () => {
    // Field shape: 3.7 GiB VPS, 2.2 GiB MemAvailable, no finite cgroup above
    // the daemon, PSI idle. The old flat 4 GiB host floor rejected this fork —
    // and every later one — even though a CLI worker peaks at ~0.6 GiB RSS.
    const roomy = evaluateWorkerAdmission(hostPressure({
      totalMemoryBytes: Math.round(3.7 * GIB),
      availableMemoryBytes: Math.round(2.2 * GIB),
      availableMemorySource: 'host',
      memoryFullAvg10: 0,
      memoryFullAvg10Source: 'host',
    }));
    expect(roomy.allowed).toBe(true);
    expect(roomy.reasons).toEqual([]);

    // The scaled reserve still blocks a genuinely drained small host.
    const drained = evaluateWorkerAdmission(hostPressure({
      totalMemoryBytes: Math.round(3.7 * GIB),
      availableMemoryBytes: Math.round(0.5 * GIB),
      availableMemorySource: 'host',
      memoryFullAvg10: 0,
      memoryFullAvg10Source: 'host',
    }));
    expect(drained.allowed).toBe(false);
    expect(drained.reasons).toEqual([
      'available memory 0.5 GiB is below the reserved 0.9 GiB',
    ]);
  });

  it('admits a worker with tens of GiB free on a huge host while PSI stays healthy', () => {
    // Production incident: 247.5 GiB host, 60.1 GiB available, PSI full avg10
    // at 0% was reported as "Memory pressure is critical" because the uncapped
    // 25% reserve demanded 61.9 GiB.
    const decision = evaluateWorkerAdmission(hostPressure({
      totalMemoryBytes: 248 * GIB,
      availableMemoryBytes: Math.round(60.1 * GIB),
      availableMemorySource: 'host',
      memoryFullAvg10: 0,
      memoryFullAvg10Source: 'host',
    }));
    expect(decision.policy.minAvailableMemoryBytes).toBe(4 * GIB);
    expect(decision.allowed).toBe(true);
    expect(decision.reasons).toEqual([]);

    // The byte backstop still bites when the huge host is genuinely drained.
    const drained = evaluateWorkerAdmission(hostPressure({
      totalMemoryBytes: 248 * GIB,
      availableMemoryBytes: 3 * GIB,
      availableMemorySource: 'host',
      memoryFullAvg10: 0,
      memoryFullAvg10Source: 'host',
    }));
    expect(drained.allowed).toBe(false);
    expect(drained.reasons).toEqual([
      'available memory 3.0 GiB is below the reserved 4.0 GiB',
    ]);

    // Real contention is PSI's job: with the capped reserve met, full avg10 at
    // the limit still blocks independently of total/available bytes.
    const stalled = evaluateWorkerAdmission(hostPressure({
      totalMemoryBytes: 248 * GIB,
      availableMemoryBytes: 60 * GIB,
      availableMemorySource: 'host',
      memoryFullAvg10: 25,
      memoryFullAvg10Source: 'host',
    }));
    expect(stalled.allowed).toBe(false);
    expect(stalled.reasons).toEqual([
      'memory full PSI avg10 25.00% reached 20.00%',
    ]);
  });

  it('honours policy overrides without changing any resident-worker ceiling', () => {
    expect(resolveWorkerPressurePolicy({
      memoryAdmissionEnabled: false,
      minAvailableMemoryBytes: 2 * GIB,
      maxMemoryFullAvg10: 40,
      sessionMemoryMaxBytes: 6 * GIB,
    }, 32 * GIB)).toEqual({
      memoryAdmissionEnabled: false,
      minAvailableMemoryBytes: 2 * GIB,
      maxMemoryFullAvg10: 40,
      sessionMemoryMaxBytes: 6 * GIB,
      memoryAdmissionEnabledSource: 'config',
      minAvailableMemorySource: 'config',
      maxMemoryFullAvg10Source: 'config',
    });
  });

  it('explicitly disables admission without reading pressure files', () => {
    const readFile = vi.fn(() => { throw new Error('must not read'); });
    const decision = checkWorkerAdmission({ memoryAdmissionEnabled: false }, {
      platform: 'linux',
      totalMemoryBytes: 8 * GIB,
      readFile,
    });
    expect(decision.allowed).toBe(true);
    expect(decision.policy.memoryAdmissionEnabled).toBe(false);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('fails open when proc pressure files are unavailable', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 8 * GIB,
      readFile: () => { throw new Error('not mounted'); },
    });
    const decision = evaluateWorkerAdmission(pressure);
    expect(decision.allowed).toBe(true);
    expect(pressure.warnings).toHaveLength(1);
    expect(pressure.availableMemorySource).toBe('unavailable');
  });

  it('fails open when proc pressure files are present but malformed', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 8 * GIB,
      readFile: () => 'not a supported proc fixture',
    });
    const decision = evaluateWorkerAdmission(pressure);
    expect(decision.allowed).toBe(true);
    expect(pressure.availableMemoryBytes).toBeUndefined();
    expect(pressure.memoryFullAvg10).toBeUndefined();
    expect(pressure.warnings).toEqual([
      '/proc/meminfo has no valid MemAvailable value',
      '/proc/pressure/memory has no valid full avg10 value',
    ]);
  });

  it('keeps non-Linux admission fail-open', () => {
    const pressure = readHostMemoryPressure({ platform: 'darwin', totalMemoryBytes: 16 * GIB });
    expect(evaluateWorkerAdmission(pressure).allowed).toBe(true);
    expect(pressure.totalMemorySource).toBe('host');
    expect(pressure.availableMemorySource).toBe('unavailable');
  });
});

describe('tierWorkerAdmission (allowed / marginal / hard)', () => {
  // Reserve pinned to 10 GiB so the marginal floor is an exact 9 GiB.
  const policyConfig = { minAvailableMemoryBytes: 10 * GIB } as const;

  function tierFor(available: number | undefined, psi: number | undefined) {
    const decision = evaluateWorkerAdmission(hostPressure({
      ...(available !== undefined
        ? { availableMemoryBytes: available, availableMemorySource: 'host' as const }
        : {}),
      ...(psi !== undefined
        ? { memoryFullAvg10: psi, memoryFullAvg10Source: 'host' as const }
        : {}),
    }), policyConfig);
    return { tier: tierWorkerAdmission(decision), decision };
  }

  it('exposes the hard-coded 10% marginal band with no config knob', () => {
    expect(MARGINAL_AVAILABLE_MEMORY_MARGIN).toBeCloseTo(0.1);
  });

  it('tier is allowed when admission passes', () => {
    expect(tierFor(12 * GIB, 1).tier).toBe('allowed');
  });

  it('marginal exactly at reserve*(1-MARGIN) (9 GiB of a 10 GiB reserve)', () => {
    expect(tierFor(9 * GIB, 1).tier).toBe('marginal');
  });

  it('marginal just inside the band (9.5 GiB)', () => {
    expect(tierFor(9.5 * GIB, 1).tier).toBe('marginal');
  });

  it('hard just beyond the band (8.9 GiB)', () => {
    expect(tierFor(8.9 * GIB, 1).tier).toBe('hard');
  });

  it('hard at zero available memory', () => {
    expect(tierFor(0, 1).tier).toBe('hard');
  });

  it('PSI hit alone is always hard even with ample memory', () => {
    expect(tierFor(12 * GIB, DEFAULT_MAX_MEMORY_FULL_AVG10).tier).toBe('hard');
    expect(tierFor(12 * GIB, 40).tier).toBe('hard');
  });

  it('PSI hit is hard even when the memory shortfall is within the marginal band', () => {
    expect(tierFor(9.5 * GIB, DEFAULT_MAX_MEMORY_FULL_AVG10).tier).toBe('hard');
  });

  it('stays allowed (fail-open tier) when metrics are unavailable', () => {
    expect(tierFor(undefined, undefined).tier).toBe('allowed');
  });

  it('marginal tier is reachable through a /proc fixture (host reader)', () => {
    // Total 32 GiB, reserve overridden to 10 GiB → floor 9 GiB; MemAvailable
    // 9.5 GiB (9961472 kB) with calm PSI must classify marginal end-to-end.
    const decision = checkWorkerAdmission(policyConfig, {
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '1:name=systemd:/\n',
        '/proc/meminfo': 'MemTotal:       33554432 kB\nMemAvailable:    9961472 kB\n',
        '/proc/pressure/memory': 'some avg10=1.00 avg60=2.00 avg300=3.00 total=1\nfull avg10=3.00 avg60=2.00 avg300=1.00 total=2\n',
      }),
    });
    expect(decision.allowed).toBe(false);
    expect(tierWorkerAdmission(decision)).toBe('marginal');
  });

  it('hard tier is reachable through a /proc fixture when PSI is critical', () => {
    const decision = checkWorkerAdmission(policyConfig, {
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '1:name=systemd:/\n',
        '/proc/meminfo': 'MemTotal:       33554432 kB\nMemAvailable:    9961472 kB\n',
        '/proc/pressure/memory': 'full avg10=35.00 avg60=10.00 avg300=5.00 total=2\n',
      }),
    });
    expect(decision.allowed).toBe(false);
    expect(tierWorkerAdmission(decision)).toBe('hard');
  });

  it('marginal tier is reachable through a cgroup-v2 fixture', () => {
    // 40 GiB cgroup → capped default reserve 4 GiB → marginal floor 3.6 GiB;
    // current 36.25 GiB (no inactive file) leaves 3.75 GiB available, PSI
    // calm → marginal. The reserve is capped at 4 GiB (large-host fix); before
    // the cap it was 25% × 40 = 10 GiB and this fixture used current 30.5 GiB.
    const decision = checkWorkerAdmission(undefined, {
      platform: 'linux',
      totalMemoryBytes: 64 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/docker/demo\n',
        '/proc/self/mountinfo': '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw\n',
        '/sys/fs/cgroup/docker/demo/memory.max': String(40 * GIB),
        '/sys/fs/cgroup/docker/demo/memory.current': String(36.25 * GIB),
        '/sys/fs/cgroup/docker/demo/memory.stat': 'inactive_file 0\n',
        '/sys/fs/cgroup/docker/demo/memory.pressure': 'full avg10=2.00 avg60=0.00 avg300=0.00 total=0\n',
        '/sys/fs/cgroup/docker/memory.max': 'max\n',
        '/sys/fs/cgroup/memory.max': 'max\n',
        '/proc/meminfo': 'MemAvailable: 1 kB\n',
        '/proc/pressure/memory': 'full avg10=99.00 avg60=0.00 avg300=0.00 total=0\n',
      }),
    });
    expect(decision.allowed).toBe(false);
    expect(tierWorkerAdmission(decision)).toBe('marginal');
  });
});

describe('cgroup-v1 memory admission', () => {
  it('admits a finite v1 container with headroom and never consults host PSI', () => {
    // Reproduction of the reported shape: v1 container limited to 16 GiB with
    // 2 GiB in use, host with tens of GiB free but full PSI avg10 at 35.85%.
    // Before v1 support the reader fell through to /proc/pressure/memory and
    // hard-blocked the spawn on host-wide stall that was not the container's.
    const readFile = recordingReader({
      '/proc/self/cgroup': [
        '11:perf_event:/',
        '10:devices:/user.slice',
        '4:memory:/docker/demo',
        '1:name=systemd:/docker/demo',
      ].join('\n'),
      '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
      [`${V1_ROOT}/docker/demo/memory.limit_in_bytes`]: String(16 * GIB),
      [`${V1_ROOT}/docker/demo/memory.usage_in_bytes`]: String(2 * GIB),
      [`${V1_ROOT}/docker/demo/memory.stat`]: 'inactive_file 0\n',
      [`${V1_ROOT}/docker/memory.limit_in_bytes`]: V1_SENTINEL,
      [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
      '/proc/meminfo': 'MemAvailable:    67108864 kB\n',
      '/proc/pressure/memory': 'full avg10=35.85 avg60=10.00 avg300=5.00 total=2\n',
    });
    const decision = checkWorkerAdmission(undefined, {
      platform: 'linux',
      totalMemoryBytes: 256 * GIB,
      readFile,
    });
    expect(decision.allowed).toBe(true);
    expect(decision.reasons).toEqual([]);
    expect(decision.pressure).toMatchObject({
      totalMemoryBytes: 16 * GIB,
      availableMemoryBytes: 14 * GIB,
      totalMemorySource: 'cgroup-v1',
      availableMemorySource: 'cgroup-v1',
      memoryFullAvg10: undefined,
      memoryFullAvg10Source: 'unavailable',
      cgroupPath: `${V1_ROOT}/docker/demo`,
    });
    expect(decision.pressure.cgroupBoundaries?.[0]).toMatchObject({ version: 1 });
    expect(decision.pressure.warnings).toEqual([]);
    // Standard v1 has no per-cgroup PSI file: probing the container's own
    // memory.pressure (and finding it absent) is fine, but host
    // meminfo/PSI must never be pulled in, and the missing file must not warn.
    const probed = readFile.mock.calls.map(call => call[0]);
    expect(probed).toContain(`${V1_ROOT}/docker/demo/memory.pressure`);
    expect(probed).not.toContain('/proc/meminfo');
    expect(probed).not.toContain('/proc/pressure/memory');
    expect(decision.policy.minAvailableMemoryBytes).toBe(4 * GIB);
  });

  it('blocks a finite v1 container that is genuinely drained (hard tier), without PSI', () => {
    const readFile = fixtureReader({
      '/proc/self/cgroup': '9:cpu,memory:/docker/demo\n1:name=systemd:/docker/demo\n',
      '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
      [`${V1_ROOT}/docker/demo/memory.limit_in_bytes`]: String(16 * GIB),
      [`${V1_ROOT}/docker/demo/memory.usage_in_bytes`]: String(15.5 * GIB),
      [`${V1_ROOT}/docker/demo/memory.stat`]: 'inactive_file 0\n',
      [`${V1_ROOT}/docker/memory.limit_in_bytes`]: V1_SENTINEL,
      [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
      '/proc/pressure/memory': 'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    });
    const decision = checkWorkerAdmission(undefined, {
      platform: 'linux',
      totalMemoryBytes: 256 * GIB,
      readFile,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons).toEqual([
      'available memory 0.5 GiB is below the reserved 4.0 GiB',
    ]);
    expect(tierWorkerAdmission(decision)).toBe('hard');
  });

  it('honours the tightest finite v1 ancestor even when the leaf is roomy', () => {
    const readFile = fixtureReader({
      '/proc/self/cgroup': '4:memory:/tenant/session\n',
      '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
      [`${V1_ROOT}/tenant/session/memory.limit_in_bytes`]: String(16 * GIB),
      [`${V1_ROOT}/tenant/session/memory.usage_in_bytes`]: String(2 * GIB),
      [`${V1_ROOT}/tenant/session/memory.stat`]: 'inactive_file 0\n',
      [`${V1_ROOT}/tenant/memory.limit_in_bytes`]: String(8 * GIB),
      [`${V1_ROOT}/tenant/memory.usage_in_bytes`]: String(7 * GIB),
      [`${V1_ROOT}/tenant/memory.stat`]: 'inactive_file 0\n',
      [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
      '/proc/pressure/memory': 'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    });
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 64 * GIB,
      readFile,
    });
    expect(pressure.cgroupBoundaries).toHaveLength(2);
    const decision = evaluateWorkerAdmission(pressure);
    expect(decision.allowed).toBe(false);
    expect(decision.pressure.totalMemoryBytes).toBe(8 * GIB);
    expect(decision.reasons).toEqual(['available memory 1.0 GiB is below the reserved 2.0 GiB']);
  });

  it('uses backported per-cgroup v1 PSI when the file exists, at the boundary only', () => {
    const files = {
      '/proc/self/cgroup': '4:memory:/docker/demo\n',
      '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
      [`${V1_ROOT}/docker/demo/memory.limit_in_bytes`]: String(16 * GIB),
      [`${V1_ROOT}/docker/demo/memory.usage_in_bytes`]: String(2 * GIB),
      [`${V1_ROOT}/docker/demo/memory.stat`]: 'inactive_file 0\n',
      [`${V1_ROOT}/docker/demo/memory.pressure`]: 'full avg10=35.00 avg60=10.00 avg300=5.00 total=2\n',
      [`${V1_ROOT}/docker/memory.limit_in_bytes`]: V1_SENTINEL,
      [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
      // Host PSI calm AND never read; the block comes from the cgroup file.
      '/proc/pressure/memory': 'full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    };
    const blocked = checkWorkerAdmission(undefined, {
      platform: 'linux',
      totalMemoryBytes: 256 * GIB,
      readFile: fixtureReader(files),
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reasons).toEqual(['memory full PSI avg10 35.00% reached 20.00%']);
    expect(blocked.pressure.memoryFullAvg10Source).toBe('cgroup-v1');
    expect(tierWorkerAdmission(blocked)).toBe('hard');

    // Same container, same host PSI (now critical), no backported file:
    // admitted — host stall must not act as container stall.
    const { [`${V1_ROOT}/docker/demo/memory.pressure`]: _drop, ...withoutCgroupPsi } = files;
    void _drop;
    const hostCritical = {
      ...withoutCgroupPsi,
      '/proc/pressure/memory': 'full avg10=99.00 avg60=90.00 avg300=80.00 total=9\n',
    };
    const admitted = checkWorkerAdmission(undefined, {
      platform: 'linux',
      totalMemoryBytes: 256 * GIB,
      readFile: fixtureReader(hostCritical),
    });
    expect(admitted.allowed).toBe(true);
    expect(admitted.pressure.memoryFullAvg10).toBeUndefined();
  });

  it('subtracts inactive_file from memory.usage_in_bytes like the v2 working set', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 64 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '4:memory:/docker/demo\n',
        '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
        [`${V1_ROOT}/docker/demo/memory.limit_in_bytes`]: String(8 * GIB),
        [`${V1_ROOT}/docker/demo/memory.usage_in_bytes`]: String(5 * GIB),
        [`${V1_ROOT}/docker/demo/memory.stat`]: `anon ${2 * GIB}\ninactive_file ${3 * GIB}\n`,
        [`${V1_ROOT}/docker/memory.limit_in_bytes`]: V1_SENTINEL,
        [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
      }),
    });
    expect(pressure.availableMemoryBytes).toBe(6 * GIB);
  });

  it('uses total_inactive_file for hierarchical v1 usage instead of the leaf-only field', () => {
    // Real Kubernetes cgroup-v1 shape: memory.usage_in_bytes is hierarchical and is
    // paired with total_inactive_file. Reading the tiny leaf inactive_file
    // understates reclaimable cache and falsely rejects a healthy 1 GiB pod.
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 256 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '4:memory:/kubepods/burstable/pod/demo\n',
        '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
        [`${V1_ROOT}/kubepods/burstable/pod/demo/memory.limit_in_bytes`]: String(GIB),
        [`${V1_ROOT}/kubepods/burstable/pod/demo/memory.usage_in_bytes`]: '848687104',
        [`${V1_ROOT}/kubepods/burstable/pod/demo/memory.stat`]: [
          'inactive_file 32768',
          'total_inactive_file 400805888',
        ].join('\n'),
        [`${V1_ROOT}/kubepods/burstable/pod/memory.limit_in_bytes`]: String(GIB),
        [`${V1_ROOT}/kubepods/burstable/pod/memory.usage_in_bytes`]: '850771968',
        [`${V1_ROOT}/kubepods/burstable/pod/memory.stat`]: [
          'inactive_file 0',
          'total_inactive_file 400805888',
        ].join('\n'),
        [`${V1_ROOT}/kubepods/burstable/memory.limit_in_bytes`]: V1_SENTINEL,
        [`${V1_ROOT}/kubepods/memory.limit_in_bytes`]: V1_SENTINEL,
        [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
      }),
    });
    const decision = evaluateWorkerAdmission(pressure);
    expect(decision.allowed).toBe(true);
    expect(decision.pressure.totalMemoryBytes).toBe(GIB);
    expect(decision.pressure.availableMemoryBytes).toBe(623775744);
    expect(decision.policy.minAvailableMemoryBytes).toBe(0.25 * GIB);
    expect(decision.reasons).toEqual([]);
  });

  it('falls back to host protection on a v1 host whose whole hierarchy is unlimited', () => {
    // Bare-metal / unlimited-v1 shape (observed on the live fleet host): the
    // sentinel at every level must parse as 'max', not as a degraded read
    // (it exceeds Number.MAX_SAFE_INTEGER), so host PSI protection survives.
    const scope = '/user.slice/user-0.slice/user@0.service/app.slice/botmux-session.scope';
    const limitFiles: Record<string, string> = {};
    const parts = scope.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i += 1) {
      limitFiles[`${V1_ROOT}/${parts.slice(0, i).join('/')}/memory.limit_in_bytes`] = V1_SENTINEL;
    }
    limitFiles[`${V1_ROOT}/memory.limit_in_bytes`] = V1_SENTINEL;
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': `4:memory:${scope}\n1:name=systemd:${scope}\n`,
        '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
        ...limitFiles,
        '/proc/meminfo': 'MemTotal:       33554432 kB\nMemAvailable:   12582912 kB\n',
        '/proc/pressure/memory': 'full avg10=3.00 avg60=0.00 avg300=0.00 total=0\n',
      }),
    });
    expect(pressure).toMatchObject({
      totalMemoryBytes: 32 * GIB,
      availableMemoryBytes: 12 * GIB,
      memoryFullAvg10: 3,
      totalMemorySource: 'host',
      availableMemorySource: 'host',
      memoryFullAvg10Source: 'host',
    });
    expect(pressure.cgroupBoundaries).toBeUndefined();
    expect(pressure.warnings).toEqual([]);
  });

  it('uses v1 limits on a hybrid host when the cgroup2 hierarchy lacks memory.max', () => {
    // Hybrid: 0:: membership exists (so the v2 parser runs first) but the v2
    // mount has no memory controller; memory lives on the v1 hierarchy.
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 64 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '0::/docker/demo\n4:memory:/docker/demo\n',
        '/proc/self/mountinfo': [
          '29 23 0:26 / /sys/fs/cgroup rw - cgroup2 cgroup rw',
          V1_MEMORY_MOUNTINFO,
        ].join('\n'),
        [`${V1_ROOT}/docker/demo/memory.limit_in_bytes`]: String(8 * GIB),
        [`${V1_ROOT}/docker/demo/memory.usage_in_bytes`]: String(2 * GIB),
        [`${V1_ROOT}/docker/demo/memory.stat`]: 'inactive_file 0\n',
        [`${V1_ROOT}/docker/memory.limit_in_bytes`]: V1_SENTINEL,
        [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
      }),
    });
    expect(pressure).toMatchObject({
      totalMemoryBytes: 8 * GIB,
      availableMemoryBytes: 6 * GIB,
      totalMemorySource: 'cgroup-v1',
    });
  });

  it('does not substitute host metrics when a finite v1 hierarchy is unreadable', () => {
    // mountinfo missing -> fallback candidate is not hierarchy-complete; the
    // finite files it can see must not be trusted, and host PSI must not be
    // read either (fail-open, never host-for-container substitution).
    const readFile = recordingReader({
      '/proc/self/cgroup': '4:memory:/docker/demo\n',
      [`${V1_ROOT}/docker/demo/memory.limit_in_bytes`]: String(8 * GIB),
      [`${V1_ROOT}/docker/demo/memory.usage_in_bytes`]: String(7 * GIB),
      [`${V1_ROOT}/docker/demo/memory.stat`]: 'inactive_file 0\n',
      [`${V1_ROOT}/docker/memory.limit_in_bytes`]: V1_SENTINEL,
      [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
      '/proc/meminfo': 'MemAvailable: 1 kB\n',
      '/proc/pressure/memory': 'full avg10=99.00 avg60=0.00 avg300=0.00 total=0\n',
    });
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile,
    });
    expect(pressure.totalMemorySource).toBe('host');
    expect(pressure.availableMemoryBytes).toBeUndefined();
    expect(pressure.availableMemorySource).toBe('unavailable');
    expect(pressure.memoryFullAvg10).toBeUndefined();
    expect(pressure.warnings.join('\n')).toContain('does not expose the full cgroup-v1 hierarchy');
    const probed = readFile.mock.calls.map(call => call[0]);
    expect(probed).not.toContain('/proc/meminfo');
    expect(probed).not.toContain('/proc/pressure/memory');
    expect(evaluateWorkerAdmission(pressure).allowed).toBe(true);
  });

  it('treats a root v1 membership with a sentinel limit as unlimited host', () => {
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '4:memory:/\n',
        '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
        [`${V1_ROOT}/memory.limit_in_bytes`]: V1_SENTINEL,
        '/proc/meminfo': 'MemAvailable:    8388608 kB\n',
        '/proc/pressure/memory': 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0\n',
      }),
    });
    expect(pressure.totalMemorySource).toBe('host');
    expect(pressure.availableMemoryBytes).toBe(8 * GIB);
    expect(pressure.warnings).toEqual([]);
  });

  it('scales the v1 container reserve like v2 and ignores named hierarchies', () => {
    for (const [totalGiB, expectedGiB] of [
      [8, 2], [16, 4], [32, 4],
    ] as const) {
      expect(
        resolveWorkerPressurePolicy(undefined, totalGiB * GIB).minAvailableMemoryBytes,
      ).toBe(expectedGiB * GIB);
    }
    // A named hierarchy without the bare memory controller is not a v1 member.
    const pressure = readHostMemoryPressure({
      platform: 'linux',
      totalMemoryBytes: 32 * GIB,
      readFile: fixtureReader({
        '/proc/self/cgroup': '1:name=systemd:/\n',
        '/proc/self/mountinfo': V1_MEMORY_MOUNTINFO,
        '/proc/meminfo': 'MemAvailable:    8388608 kB\n',
        '/proc/pressure/memory': 'full avg10=1.00 avg60=0.00 avg300=0.00 total=0\n',
      }),
    });
    expect(pressure.totalMemorySource).toBe('host');
  });
});
