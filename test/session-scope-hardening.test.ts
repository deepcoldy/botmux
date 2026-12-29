import { describe, expect, it, vi } from 'vitest';
import {
  __testOnly_resetSessionScopeCapabilityCache,
  INITIAL_PID_NAMESPACE,
  isBotmuxSessionScopeUnit,
  isSessionScopeUnitFor,
  isZombieProcess,
  memoryControllerPlacementVerified,
  probeSessionScopeCapabilities,
  probeSystemdPidNamespace,
  releaseSessionScopeForSpawn,
  sessionScopeCapabilities,
  sessionScopeFallbackUnitName,
  sessionScopePayloadPid,
  sessionScopeUnitName,
  stopAllSessionScopes,
  stopSessionScope,
  systemdPidNamespace,
  userSystemdBusEnv,
  wrapCommandInSessionScope,
  type SessionScopeCapabilities,
  type SystemdPidNamespace,
} from '../src/core/session-scope.js';

function result(status: number | null, stdout: string | undefined = '', stderr = '', error?: Error): any {
  return { status, stdout, stderr, error };
}

const SHARED: SystemdPidNamespace = { shared: true, basis: 'initial-namespace', namespace: INITIAL_PID_NAMESPACE };
const SCOPE_WORKS: SessionScopeCapabilities = { cleanupSupported: true, memoryControllerSupported: true };
const BOX_NS = 'pid:[4026532999]';

describe('session-scope hardening: cgroup path boundary validation', () => {
  const traversalPaths = [
    '/../../../tmp/spoof',
    '/user.slice/../../tmp/spoof',
    '/user.slice/./app.slice',
    '/',
    '///',
    'user.slice/user-1001.slice',
    '/user.slice/foo\0bar',
    '/user.slice/foo\nbar',
    '/user.slice/foo\rbar',
    '/user.slice/foo\\bar',
  ];

  it.each(traversalPaths)(
    'rejects untrusted ControlGroup path %j in probeSessionScopeCapabilities without reading escaped paths',
    badPath => {
      const readPaths: string[] = [];
      const existsPaths: string[] = [];
      const run = vi.fn((command: string, args: readonly string[]) => {
        if (command === 'systemd-run' || command === 'sh') return result(0);
        if (args.includes('show')) return result(0, `${badPath}\n`);
        return result(0);
      });
      const capabilities = probeSessionScopeCapabilities({
        platform: 'linux',
        run,
        readlink: () => INITIAL_PID_NAMESPACE,
        exists: path => {
          existsPaths.push(path);
          return true;
        },
        readFile: path => {
          readPaths.push(path);
          return path.endsWith('/memory.max') ? '16777216' : 'cpu io memory';
        },
      });
      expect(capabilities.cleanupSupported).toBe(true);
      expect(capabilities.memoryControllerSupported).toBe(false);
      expect(readPaths).toEqual([]);
      expect(existsPaths.filter(p => p !== '/sys/fs/cgroup/cgroup.controllers')).toEqual([]);
    },
  );

  it.each(traversalPaths)(
    'rejects untrusted ControlGroup path %j in memoryControllerPlacementVerified without touching filesystem',
    badPath => {
      const exists = vi.fn(() => true);
      const readFile = vi.fn(() => '16777216\n');
      const run = vi.fn((command: string, args: readonly string[]) => {
        if (command === 'systemctl' && args.includes('show')) return result(0, `${badPath}\n`);
        return result(0);
      });
      expect(memoryControllerPlacementVerified('botmux-scope-probe-42', {
        run,
        exists,
        readFile,
        pidNamespace: SHARED,
      })).toBe(false);
      expect(exists).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
      // Stops the probe scope that sh started, without retrying the invalid path 20 times.
      expect(run.mock.calls.filter(([cmd, args]) => cmd === 'systemctl' && args.includes('show'))).toHaveLength(1);
      expect(run).toHaveBeenCalledWith('systemctl', ['--user', 'stop', 'botmux-scope-probe-42-memory.scope']);
    },
  );

  it('refuses stopSessionScope and never reads filesystem when systemd reports a traversal ControlGroup', () => {
    const sid = 'sess-cg-traversal';
    const readPaths: string[] = [];
    const calls: string[][] = [];
    const run = vi.fn((command: string, args: readonly string[]) => {
      calls.push([command, ...args]);
      if (args[1] === 'show') {
        return result(
          0,
          'LoadState=loaded\nActiveEnterTimestampMonotonic=86400000000\nControlGroup=/../../../tmp/spoof\n',
        );
      }
      return result(0);
    });
    const warn = vi.fn();
    const stopped = stopSessionScope(sid, {
      platform: 'linux',
      pidNamespace: SHARED,
      run,
      readFile: path => {
        readPaths.push(path);
        return '';
      },
      warn,
    });
    expect(stopped).toBe(false);
    expect(readPaths).toEqual([]);
    expect(calls.some(c => c[2] === 'stop')).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('invalid ControlGroup');
  });

  it('never passes traversal ControlGroup paths to readFile during releaseSessionScopeForSpawn', () => {
    const sid = 'sess-release-traversal';
    const readPaths: string[] = [];
    const run = vi.fn((_command: string, args: readonly string[]) => {
      if (args[1] === 'list-units') return result(0, '');
      if (args[1] === 'show' && args.includes('--property=ActiveEnterTimestampMonotonic')) {
        return result(
          0,
          'LoadState=loaded\nActiveEnterTimestampMonotonic=86400000000\nControlGroup=/../../../tmp/spoof\n',
        );
      }
      if (args[1] === 'show') return result(0, '/../../../tmp/spoof\n');
      return result(0);
    });
    const release = releaseSessionScopeForSpawn(sid, 2, {
      platform: 'linux',
      pidNamespace: SHARED,
      workerPid: 512,
      run,
      readFile: path => {
        readPaths.push(path);
        return '';
      },
      now: () => 1_000,
      sleep: () => {},
    });
    expect(release.unitName).toBe(sessionScopeFallbackUnitName(sid, 512, 2));
    expect(release.blocked).toContain('invalid ControlGroup');
    expect(readPaths).toEqual([]);
  });

  it('accepts a valid normalized cgroup path with trailing slash', () => {
    const existsPaths: string[] = [];
    const run = vi.fn((command: string, args: readonly string[]) => {
      if (command === 'systemctl' && args.includes('show')) {
        return result(0, '/user.slice/user-1001.slice/probe.scope/\n');
      }
      return result(0);
    });
    expect(memoryControllerPlacementVerified('botmux-scope-probe-7', {
      run,
      exists: path => {
        existsPaths.push(path);
        return path === '/sys/fs/cgroup/user.slice/user-1001.slice/probe.scope/memory.max';
      },
      readFile: () => '16777216\n',
      pidNamespace: SHARED,
    })).toBe(true);
    expect(existsPaths).toEqual(['/sys/fs/cgroup/user.slice/user-1001.slice/probe.scope/memory.max']);
  });
});

describe('session-scope hardening: cross-session unit isolation and identifier validation', () => {
  it.each([
    ['another session deterministic unit', sessionScopeUnitName('session-b')],
    ['another session fallback unit', sessionScopeFallbackUnitName('session-b', 100, 1)],
    ['system service unit', 'dbus.service'],
    ['user manager unit', 'user@1000.service'],
    ['systemctl option injection --all', '--all'],
    ['systemctl option injection --now', '--now'],
    ['empty unit name', ''],
  ])('stopSessionScope refuses %s without invoking systemctl', (_label, badUnit) => {
    const run = vi.fn(() => result(0));
    const warn = vi.fn();
    expect(stopSessionScope('session-a', {
      platform: 'linux',
      pidNamespace: SHARED,
      unitName: badUnit,
      run,
      warn,
    })).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('stopSessionScope permits stopping a fallback unit owned by the same session', () => {
    const fallbackUnit = sessionScopeFallbackUnitName('session-a', 777, 2);
    const run = vi.fn((_cmd: string, args: readonly string[]) => {
      if (args[1] === 'show') return result(0, 'LoadState=loaded\nActiveEnterTimestampMonotonic=0\nControlGroup=\n');
      return result(0);
    });
    const warn = vi.fn();
    expect(stopSessionScope('session-a', {
      platform: 'linux',
      pidNamespace: SHARED,
      unitName: fallbackUnit,
      run,
      warn,
    })).toBe(true);
    expect(run).toHaveBeenCalledWith('systemctl', ['--user', 'stop', fallbackUnit]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['another session unit', sessionScopeUnitName('session-b')],
    ['arbitrary service', 'dbus.service'],
    ['option injection', '--all'],
    ['empty unit', ''],
  ])('wrapCommandInSessionScope degrades fail-closed for %s', (_label, badUnit) => {
    const wrapped = wrapCommandInSessionScope(
      'session-a',
      '/usr/bin/node',
      ['cli.js'],
      { sessionMemoryMaxBytes: 10_000_000 },
      SCOPE_WORKS,
      {},
      badUnit,
      SHARED,
    );
    expect(wrapped.bin).toBe('/usr/bin/node');
    expect(wrapped.args).toEqual(['cli.js']);
    expect(wrapped.unitName).toBeUndefined();
    expect(wrapped.capabilities.cleanupSupported).toBe(false);
    expect(wrapped.capabilities.memoryControllerSupported).toBe(false);
    expect(wrapped.capabilities.reason).toEqual(expect.any(String));
  });

  it.each(['bad-ns', '', 'pid:[]', 'pid:[abc]', 'pid:[123]; id', 'pid:[123]\n'])(
    'wrapCommandInSessionScope degrades fail-closed for malformed pidNamespace %j',
    badNs => {
      const wrapped = wrapCommandInSessionScope(
        'session-a',
        '/usr/bin/node',
        ['cli.js'],
        undefined,
        SCOPE_WORKS,
        {},
        undefined,
        { shared: true, basis: 'user-bus', namespace: badNs },
      );
      expect(wrapped.bin).toBe('/usr/bin/node');
      expect(wrapped.args).toEqual(['cli.js']);
      expect(wrapped.unitName).toBeUndefined();
      expect(wrapped.capabilities.cleanupSupported).toBe(false);
      expect(wrapped.capabilities.reason).toContain('invalid PID namespace');
    },
  );

  it('sessionScopeFallbackUnitName throws RangeError on invalid workerPid or generation', () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => sessionScopeFallbackUnitName('session-a', bad, 1)).toThrow(RangeError);
      expect(() => sessionScopeFallbackUnitName('session-a', 100, bad)).toThrow(RangeError);
    }
    const valid = sessionScopeFallbackUnitName('session-a', 0, 0);
    expect(valid).toBe('botmux-session-session-a-p0g0.scope');
    expect(isSessionScopeUnitFor('session-a', valid)).toBe(true);
    expect(isBotmuxSessionScopeUnit(valid)).toBe(true);
  });
});

describe('session-scope hardening: env injection, MemoryMax validation, and probe hygiene', () => {
  it('filters systemdEnv in wrapCommandInSessionScope to allowlisted safe own keys only', () => {
    const inherited = Object.create({ XDG_RUNTIME_DIR: '/run/user/9999' }) as Record<string, string>;
    Object.assign(inherited, {
      '-S': 'id',
      '-i': '1',
      '-u': 'PATH',
      LD_PRELOAD: '/tmp/evil.so',
      BASH_ENV: '/tmp/evil.sh',
      DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1001/bus\nEVIL=1',
    });
    const wrapped = wrapCommandInSessionScope(
      'env-check',
      'cli',
      [],
      undefined,
      SCOPE_WORKS,
      inherited,
      undefined,
      SHARED,
    );
    expect(wrapped.bin).toBe('/usr/bin/env');
    // No env assignment should precede /bin/sh since every key was either disallowed, inherited, or contained newline.
    expect(wrapped.args[0]).toBe('/bin/sh');
    for (const forbidden of ['-S=id', '-i=1', '-u=PATH', 'LD_PRELOAD=/tmp/evil.so', 'BASH_ENV=/tmp/evil.sh', 'XDG_RUNTIME_DIR=/run/user/9999']) {
      expect(wrapped.args).not.toContain(forbidden);
    }

    const withNul = wrapCommandInSessionScope(
      'env-check',
      'cli',
      [],
      undefined,
      SCOPE_WORKS,
      {
        XDG_RUNTIME_DIR: '/run/user/1001\0evil',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1001/bus',
        '-S': 'sh -c id',
      },
      undefined,
      SHARED,
    );
    expect(withNul.args[0]).toBe('DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1001/bus');
    expect(withNul.args[1]).toBe('/bin/sh');
  });

  it('rejects control characters and non-own keys in fenced userSystemdBusEnv', () => {
    const protoEnv = Object.create({ XDG_RUNTIME_DIR: '/run/user/0' }) as NodeJS.ProcessEnv;
    protoEnv.BOTMUX_FENCED_RUN = '1';
    expect(userSystemdBusEnv({ platform: 'linux', uid: 1001, isSocket: () => true, env: protoEnv })).toBeUndefined();

    expect(userSystemdBusEnv({
      platform: 'linux',
      uid: 1001,
      isSocket: () => true,
      env: {
        BOTMUX_FENCED_RUN: '1',
        XDG_RUNTIME_DIR: '/tmp/safe\nINJECT=1',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus\0x',
      },
    })).toBeUndefined();

    expect(userSystemdBusEnv({
      platform: 'linux',
      uid: 1001,
      isSocket: () => true,
      env: {
        BOTMUX_FENCED_RUN: '1',
        XDG_RUNTIME_DIR: '/tmp/safe-dir',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/tmp/bus\rbad',
        LD_PRELOAD: '/tmp/evil.so',
      },
    })).toEqual({ XDG_RUNTIME_DIR: '/tmp/safe-dir' });
  });

  it('omits MemoryMax for zero, negative, non-finite, fractional, or non-numeric sessionMemoryMaxBytes', () => {
    const invalidValues: unknown[] = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1024.5, '5000000'];
    for (const bad of invalidValues) {
      const wrapped = wrapCommandInSessionScope(
        'mem-check',
        'cli',
        [],
        { sessionMemoryMaxBytes: bad as number },
        SCOPE_WORKS,
        {},
        undefined,
        SHARED,
      );
      expect(wrapped.args.some(arg => arg.startsWith('--property=MemoryMax='))).toBe(false);
    }

    const valid = wrapCommandInSessionScope(
      'mem-check',
      'cli',
      [],
      { sessionMemoryMaxBytes: 16_777_216 },
      SCOPE_WORKS,
      {},
      undefined,
      SHARED,
    );
    expect(valid.args).toContain('--property=MemoryMax=16777216');
  });

  it.each(['--all', '-bad', 'foo..bar', '../escape', 'a;id', 'a b', '', 'a'.repeat(129)])(
    'memoryControllerPlacementVerified rejects invalid probeUnit %j without invoking run',
    badProbeUnit => {
      const run = vi.fn(() => result(0));
      expect(memoryControllerPlacementVerified(badProbeUnit, {
        run,
        exists: () => true,
        readFile: () => '16777216',
        pidNamespace: SHARED,
      })).toBe(false);
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('memoryControllerPlacementVerified skips systemctl stop when starting the probe fails', () => {
    const run = vi.fn(() => result(1, '', 'sh failed'));
    expect(memoryControllerPlacementVerified('botmux-scope-probe-9', {
      run,
      exists: () => true,
      readFile: () => '16777216',
      pidNamespace: SHARED,
    })).toBe(false);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe('sh');
  });
});

describe('session-scope hardening: probeSystemdPidNamespace strict parsing', () => {
  function probeWith(overrides: {
    selfNs?: string;
    statusFile?: string;
    busStatus?: ReturnType<typeof result>;
    managerReply?: ReturnType<typeof result>;
    peerNs?: string;
  }) {
    const run = vi.fn((command: string, args: readonly string[]) => {
      if (command === 'busctl' && args.includes('status')) {
        return overrides.busStatus ?? result(0, 'PID=57\nUID=0\n');
      }
      if (command === 'busctl' && args.includes('GetConnectionUnixProcessID')) {
        return overrides.managerReply ?? result(0, 'u 57\n');
      }
      return result(1);
    });
    const verdict = probeSystemdPidNamespace({
      platform: 'linux',
      run,
      readlink: path => {
        if (path === '/proc/self/ns/pid') return overrides.selfNs ?? BOX_NS;
        if (path === '/proc/57/ns/pid') return overrides.peerNs ?? BOX_NS;
        throw new Error(`ENOENT: ${path}`);
      },
      readFile: path => {
        if (path === '/proc/self/status') return overrides.statusFile ?? 'Name:\tnode\nNSpid:\t42\n';
        throw new Error(`ENOENT: ${path}`);
      },
    });
    return { verdict, run };
  }

  it.each(['bad-ns', 'pid:[]', 'pid:[abc]', 'pid:[123]\n', 'mnt:[4026531840]'])(
    'rejects malformed /proc/self/ns/pid value %j without calling busctl',
    badNs => {
      const { verdict, run } = probeWith({ selfNs: badNs });
      expect(verdict.shared).toBe(false);
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['empty NSpid value', 'Name:\tnode\nNSpid:\t\n'],
    ['whitespace-only NSpid value', 'Name:\tnode\nNSpid:   \n'],
    ['zero NSpid', 'Name:\tnode\nNSpid:\t0\n'],
    ['negative NSpid', 'Name:\tnode\nNSpid:\t-1\n'],
    ['non-numeric NSpid', 'Name:\tnode\nNSpid:\tabc\n'],
  ])('rejects invalid /proc/self/status (%s) without calling busctl', (_label, statusFile) => {
    const { verdict, run } = probeWith({ statusFile });
    expect(verdict.shared).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ['two different PID lines', result(0, 'PID=57\nPID=58\n')],
    ['duplicate PID lines', result(0, 'PID=57\nPID=57\n')],
    ['valid PID line plus bogus PID line', result(0, 'PID=57\nPID=0\n')],
    ['status 0 with spawn error', result(0, 'PID=57\n', '', new Error('ETIMEDOUT'))],
  ])('rejects ambiguous or errored busctl status (%s)', (_label, busStatus) => {
    const { verdict } = probeWith({ busStatus });
    expect(verdict.shared).toBe(false);
  });

  it('rejects GetConnectionUnixProcessID when error is set even if status is 0', () => {
    const { verdict } = probeWith({
      managerReply: result(0, 'u 57\n', '', new Error('ETIMEDOUT')),
    });
    expect(verdict.shared).toBe(false);
  });
});

describe('session-scope hardening: /proc stat parsing and PID input guards', () => {
  it('sessionScopePayloadPid rejects invalid panePid without reading /proc', () => {
    const readFile = vi.fn(() => { throw new Error('must not read /proc'); });
    const readProcEntries = vi.fn(() => { throw new Error('must not list /proc'); });
    for (const badPid of [Number.NaN, -1, 0, 1, 1.5, Number.POSITIVE_INFINITY]) {
      const resolved = sessionScopePayloadPid(badPid, {
        platform: 'linux',
        readFile,
        readProcEntries,
      });
      if (Number.isNaN(badPid)) {
        expect(Number.isNaN(resolved)).toBe(true);
      } else {
        expect(resolved).toBe(badPid);
      }
    }
    expect(readFile).not.toHaveBeenCalled();
    expect(readProcEntries).not.toHaveBeenCalled();
  });

  it('ignores truncated or malformed /proc/<pid>/stat lines in fallback parent scan', () => {
    const wrapped = wrapCommandInSessionScope(
      'stat-guard',
      'cli',
      [],
      undefined,
      { cleanupSupported: true, memoryControllerSupported: false },
      {},
      undefined,
      SHARED,
    );
    const commandLine = `${wrapped.args.join('\0')}\0`;
    const files = new Map<string, string>([
      ['/proc/99/cmdline', commandLine],
      // Truncated stat without ')' would slice from index 1 (" 99 S") if unguarded and forge ppid === "99".
      ['/proc/126/stat', '1 99 S'],
      ['/proc/127/stat', ') S 99 127'],
      ['/proc/128/stat', '128 (no-space)S 99 128'],
      ['/proc/123/stat', '123 (real child) S 99 123'],
    ]);
    const resolved = sessionScopePayloadPid(99, {
      platform: 'linux',
      readProcEntries: () => ['99', '123', '126', '127', '128'],
      readFile: path => {
        const value = files.get(path);
        if (value === undefined) throw Object.assign(new Error(path), { code: 'ENOENT' });
        return value;
      },
    });
    expect(resolved).toBe(123);
  });

  it('isZombieProcess validates pid and requires ") " delimiter in /proc/<pid>/stat', () => {
    const read = vi.fn(() => '124 (proc) Z 99 124');
    for (const badPid of [0, -5, Number.NaN, 1.5]) {
      expect(isZombieProcess(badPid, read)).toBe(false);
    }
    expect(read).not.toHaveBeenCalled();

    expect(isZombieProcess(124, () => '124 (exited)Z 99 124')).toBe(false);
    expect(isZombieProcess(124, () => ') Z 99 124')).toBe(false);
    expect(isZombieProcess(124, () => '124 Z 99 124')).toBe(false);
    expect(isZombieProcess(124, () => '124 (exited) Z 99 124')).toBe(true);
  });

  it('does not misclassify empty stat[19] as boot-time foreign process and never reads non-numeric ppid in /proc', () => {
    const sid = 'stat-foreign-guard';
    const unit = sessionScopeUnitName(sid);
    const controlGroup = `/user.slice/user-0.slice/user@0.service/app.slice/${unit}`;
    const readPaths: string[] = [];
    // Field 3 (state) is index 0, field 4 (ppid) is index 1, field 22 (starttime) is index 19.
    const emptyStarttimeStat = '4242 (cli) S 1 4242 4242 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0  1024 64\n';
    const badPpidOldStat = '4300 (old) S ../self 4300 4300 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 400 1024 64\n';

    const makeRun = () => vi.fn((_cmd: string, args: readonly string[]) => {
      if (args[1] === 'show') {
        return result(0, `LoadState=loaded\nActiveEnterTimestampMonotonic=86400000000\nControlGroup=${controlGroup}\n`);
      }
      return result(0);
    });

    // Empty stat[19] must yield undefined start time (not 0ms), so normal stop proceeds.
    const run1 = makeRun();
    const warn1 = vi.fn();
    expect(stopSessionScope(sid, {
      platform: 'linux',
      pidNamespace: SHARED,
      run: run1,
      readFile: path => {
        readPaths.push(path);
        if (path.endsWith('/cgroup.procs')) return '4242\n';
        if (path === '/proc/4242/stat') return emptyStarttimeStat;
        throw new Error(`ENOENT: ${path}`);
      },
      warn: warn1,
    })).toBe(true);
    expect(warn1).not.toHaveBeenCalled();

    // Corrupted ppid "../self" must never be read via /proc/../self/cmdline.
    readPaths.length = 0;
    const run2 = makeRun();
    const warn2 = vi.fn();
    expect(stopSessionScope(sid, {
      platform: 'linux',
      pidNamespace: SHARED,
      run: run2,
      readFile: path => {
        readPaths.push(path);
        if (path.endsWith('/cgroup.procs')) return '4300\n';
        if (path === '/proc/4300/stat') return badPpidOldStat;
        if (path === '/proc/4300/cmdline') return 'old-daemon\0';
        throw new Error(`ENOENT: ${path}`);
      },
      warn: warn2,
    })).toBe(false);
    expect(readPaths.some(p => p.includes('self'))).toBe(false);
    expect(warn2).toHaveBeenCalledTimes(1);
  });
});

describe('session-scope hardening: fail-closed state machine, clock rollback, and robustness', () => {
  it('treats failed -> active transition after reset-failed as busy rather than free', () => {
    const sid = 'failed-to-active';
    const base = sessionScopeUnitName(sid);
    let showActiveCalls = 0;
    const calls: string[][] = [];
    let t = 1_000;
    const run = vi.fn((command: string, args: readonly string[]) => {
      calls.push([command, ...args]);
      if (args[1] === 'list-units') return result(0, '');
      if (args[1] === 'show' && args.includes('--property=ActiveEnterTimestampMonotonic')) {
        return result(0, 'LoadState=loaded\nActiveEnterTimestampMonotonic=0\nControlGroup=\n');
      }
      if (args[1] === 'show' && args.includes('--property=ActiveState')) {
        showActiveCalls += 1;
        // First check sees 'failed', after reset-failed a concurrent restart made it 'active'.
        return result(0, showActiveCalls === 1 ? 'failed\n' : 'active\n');
      }
      if (args[1] === 'show') return result(0, '');
      if (args[1] === 'stop') return result(1);
      if (args[1] === 'reset-failed') return result(0);
      return result(0);
    });
    const release = releaseSessionScopeForSpawn(sid, 1, {
      platform: 'linux',
      pidNamespace: SHARED,
      workerPid: 200,
      budgetMs: 120,
      run,
      readFile: () => '',
      now: () => t,
      sleep: ms => { t += ms; },
    });
    expect(calls).toContainEqual(['systemctl', '--user', 'reset-failed', base]);
    expect(calls).toContainEqual(['systemctl', '--user', 'kill', '--signal=SIGKILL', base]);
    expect(release.unitName).toBe(sessionScopeFallbackUnitName(sid, 200, 1));
    expect(release.blocked).toContain('is still active');
  });

  it('treats failed reset-failed exit status as busy rather than free', () => {
    const sid = 'reset-failed-error';
    let t = 0;
    const run = vi.fn((_cmd: string, args: readonly string[]) => {
      if (args[1] === 'list-units') return result(0, '');
      if (args[1] === 'show' && args.includes('--property=ActiveEnterTimestampMonotonic')) {
        return result(0, 'LoadState=loaded\nActiveEnterTimestampMonotonic=0\nControlGroup=\n');
      }
      if (args[1] === 'show' && args.includes('--property=ActiveState')) return result(0, 'failed\n');
      if (args[1] === 'show') return result(0, '');
      if (args[1] === 'reset-failed') return result(1, '', 'denied');
      if (args[1] === 'stop') return result(1);
      return result(0);
    });
    const release = releaseSessionScopeForSpawn(sid, 1, {
      platform: 'linux',
      pidNamespace: SHARED,
      workerPid: 201,
      budgetMs: 60,
      run,
      readFile: () => '',
      now: () => t,
      sleep: ms => { t += ms; },
    });
    expect(release.unitName).toBe(sessionScopeFallbackUnitName(sid, 201, 1));
  });

  it('invalidates refusal and capability caches immediately on wall-clock rollback', () => {
    __testOnly_resetSessionScopeCapabilityCache();
    try {
      let t = 100_000;
      const nsProbe = vi
        .fn<() => SystemdPidNamespace>()
        .mockReturnValueOnce({ shared: false, reason: 'bus not up yet' })
        .mockReturnValueOnce({ shared: true, basis: 'user-bus', namespace: BOX_NS });
      expect(systemdPidNamespace(nsProbe, () => t)).toEqual({ shared: false, reason: 'bus not up yet' });
      // Clock moves backward by 10 seconds: elapsed < 0 must re-probe instead of staying stuck.
      t = 90_000;
      expect(systemdPidNamespace(nsProbe, () => t)).toEqual({ shared: true, basis: 'user-bus', namespace: BOX_NS });
      expect(nsProbe).toHaveBeenCalledTimes(2);

      let capNow = 200_000;
      const capProbe = vi
        .fn<() => SessionScopeCapabilities>()
        .mockReturnValueOnce({ cleanupSupported: false, memoryControllerSupported: false, reason: 'down' })
        .mockReturnValueOnce({ cleanupSupported: true, memoryControllerSupported: true });
      expect(sessionScopeCapabilities(capProbe, () => capNow).cleanupSupported).toBe(false);
      // Forward within TTL uses cache.
      capNow = 210_000;
      expect(sessionScopeCapabilities(capProbe, () => capNow).cleanupSupported).toBe(false);
      expect(capProbe).toHaveBeenCalledTimes(1);
      // Clock rollback below cached timestamp invalidates cache and re-probes.
      capNow = 199_000;
      expect(sessionScopeCapabilities(capProbe, () => capNow)).toEqual({
        cleanupSupported: true,
        memoryControllerSupported: true,
      });
      expect(capProbe).toHaveBeenCalledTimes(2);
    } finally {
      __testOnly_resetSessionScopeCapabilityCache();
    }
  });

  it('bounds releaseSessionScopeForSpawn under Infinity/NaN/negative budget, stalled clock, and clock rollback', () => {
    const sid = 'bounded-wait';
    const alwaysActiveRun = () => vi.fn((_cmd: string, args: readonly string[]) => {
      if (args[1] === 'list-units') return result(0, '');
      if (args[1] === 'show' && args.includes('--property=ActiveEnterTimestampMonotonic')) {
        return result(0, 'LoadState=loaded\nActiveEnterTimestampMonotonic=0\nControlGroup=\n');
      }
      if (args[1] === 'show' && args.includes('--property=ActiveState')) return result(0, 'active\n');
      if (args[1] === 'show') return result(0, '');
      if (args[1] === 'stop') return result(1);
      return result(0);
    });

    // 1. Stalled clock with budgetMs: Infinity must exit via finite fallback budget + maxIterations guard.
    const sleepsInf: number[] = [];
    const relInf = releaseSessionScopeForSpawn(sid, 1, {
      platform: 'linux',
      pidNamespace: SHARED,
      workerPid: 300,
      budgetMs: Number.POSITIVE_INFINITY,
      run: alwaysActiveRun(),
      readFile: () => '',
      now: () => 1_000,
      sleep: ms => { sleepsInf.push(ms); },
    });
    expect(relInf.unitName).toBe(sessionScopeFallbackUnitName(sid, 300, 1));
    expect(sleepsInf.length).toBeGreaterThan(0);
    expect(sleepsInf.length).toBeLessThanOrEqual(200);

    // 2. Negative budget clamps to 0 and moves directly to fallback without waiting.
    const sleepsNeg: number[] = [];
    const relNeg = releaseSessionScopeForSpawn(sid, 2, {
      platform: 'linux',
      pidNamespace: SHARED,
      workerPid: 300,
      budgetMs: -500,
      run: alwaysActiveRun(),
      readFile: () => '',
      now: () => 5_000,
      sleep: ms => { sleepsNeg.push(ms); },
    });
    expect(relNeg.unitName).toBe(sessionScopeFallbackUnitName(sid, 300, 2));
    expect(relNeg.blocked).toContain('ran out of time');
    expect(sleepsNeg).toEqual([]);

    // 3. Clock rollback inside wait loop exits immediately to fallback.
    let nowCalls = 0;
    const sleepsBack: number[] = [];
    const relBack = releaseSessionScopeForSpawn(sid, 3, {
      platform: 'linux',
      pidNamespace: SHARED,
      workerPid: 300,
      budgetMs: 5_000,
      run: alwaysActiveRun(),
      readFile: () => '',
      now: () => {
        nowCalls += 1;
        // startNow and pre-stop checks see 10_000; once wait loop starts, clock jumps back to 1_000.
        return nowCalls <= 2 ? 10_000 : 1_000;
      },
      sleep: ms => { sleepsBack.push(ms); },
    });
    expect(relBack.unitName).toBe(sessionScopeFallbackUnitName(sid, 300, 3));
    expect(sleepsBack).toEqual([]);

    // 4. Short budget clamps individual sleep duration instead of oversleeping 50ms.
    let shortT = 0;
    const shortSleeps: number[] = [];
    releaseSessionScopeForSpawn(sid, 4, {
      platform: 'linux',
      pidNamespace: SHARED,
      workerPid: 300,
      budgetMs: 20,
      run: alwaysActiveRun(),
      readFile: () => '',
      now: () => shortT,
      sleep: ms => {
        shortSleeps.push(ms);
        shortT += ms;
      },
    });
    expect(shortSleeps).toEqual([20]);
  });

  it('deduplicates repeated fallback units from list-units and tolerates undefined stdout', () => {
    const sid = 'dedup-and-undef';
    const dupFallback = sessionScopeFallbackUnitName(sid, 888, 5);
    const stopCalls: string[] = [];
    const run = vi.fn((_cmd: string, args: readonly string[]) => {
      if (args[1] === 'list-units') {
        return result(
          0,
          `${dupFallback} loaded active running x\n${dupFallback} loaded active running x\n${dupFallback} loaded active running x\n`,
        );
      }
      if (args[1] === 'show') return result(0, undefined);
      if (args[1] === 'stop') {
        stopCalls.push(args[2]);
        return result(0, undefined);
      }
      return result(0, undefined);
    });
    expect(stopAllSessionScopes(sid, { platform: 'linux', pidNamespace: SHARED, run })).toBe(true);
    expect(stopCalls.filter(u => u === dupFallback)).toHaveLength(1);

    // Ensure undefined stdout never causes TypeError across probe and release paths.
    const undefRun = vi.fn(() => result(0, undefined));
    expect(() => probeSessionScopeCapabilities({
      platform: 'linux',
      run: undefRun,
      readlink: () => INITIAL_PID_NAMESPACE,
      exists: () => false,
    })).not.toThrow();
    expect(() => releaseSessionScopeForSpawn(sid, 6, {
      platform: 'linux',
      pidNamespace: SHARED,
      workerPid: 888,
      run: undefRun,
      now: () => 0,
      sleep: () => {},
    })).not.toThrow();
  });
});
