import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  builtinFleetEntryMatches,
  inspectFleetProcess,
  signalAttestedFleetProcess,
  type FleetProcessIdentityRuntime,
} from '../src/core/fleet-process-identity.js';

function runtime(identities: Array<string | undefined>, commands: Array<string | undefined>): FleetProcessIdentityRuntime {
  return {
    readIdentity: vi.fn(() => identities.shift()),
    readCommandLine: vi.fn(() => commands.shift()),
    readPidNamespace: vi.fn(() => undefined),
    pidExists: vi.fn(() => true),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('fleet process identity', () => {
  it('matches built-in roles across checkout paths without accepting another role', () => {
    expect(builtinFleetEntryMatches('daemon', '/usr/bin/node /old/review/dist/index-daemon.js')).toBe(true);
    expect(builtinFleetEntryMatches('daemon', '/usr/bin/node "/old review/dist/index-daemon.js"')).toBe(true);
    expect(builtinFleetEntryMatches('daemon', '/new/botmux __daemon')).toBe(true);
    expect(builtinFleetEntryMatches('daemon', '/new/botmux __dashboard')).toBe(false);
    expect(builtinFleetEntryMatches('daemon', '/tmp/index-daemon.js.backup')).toBe(false);
    expect(builtinFleetEntryMatches('dashboard', '/usr/bin/node /new/dist/index-dashboard.js')).toBe(true);
    expect(builtinFleetEntryMatches('topic-indexer', '/usr/bin/node /old/dist/index-topic-indexer.js')).toBe(true);
    expect(builtinFleetEntryMatches('topic-indexer', '/new/botmux __topic-indexer')).toBe(true);
    expect(builtinFleetEntryMatches('topic-indexer', '/new/botmux __daemon')).toBe(false);
    expect(builtinFleetEntryMatches('topic-indexer', '/new/botmux __topic-indexer-helper')).toBe(false);
    expect(builtinFleetEntryMatches('supervisor', '/usr/bin/node /old/dist/index-supervisor.js')).toBe(true);
    expect(builtinFleetEntryMatches('supervisor', '/new/botmux __supervisor')).toBe(true);
    expect(builtinFleetEntryMatches('supervisor', '/new/botmux __supervisor-helper')).toBe(false);
    expect(builtinFleetEntryMatches('supervisor', '/tmp/index-supervisor.js.backup')).toBe(false);
  });
  it('accepts a persisted birth identity without consulting a recomputed command', () => {
    const result = inspectFleetProcess(61, 'boot-a:123', undefined, cmd => cmd.includes('__supervisor'),
      runtime(['boot-a:123', 'boot-a:123'], ['/different/checkout/index-supervisor.js']), false);
    expect(result).toEqual({
      status: 'exact',
      attestation: { pid: 61, processStart: 'boot-a:123' },
    });
  });

  it('treats a live unrelated process at the recorded pid as stale', () => {
    expect(inspectFleetProcess(61, 'boot-a:123', undefined, cmd => cmd.includes('__supervisor'),
      runtime(['boot-a:999'], ['[ksoftirqd/9]']))).toEqual({ status: 'stale' });
  });

  it('needs no command-line access once the persisted generation already mismatches', () => {
    expect(inspectFleetProcess(61, 'boot-a:123', undefined, () => true,
      runtime(['boot-a:999'], [undefined]))).toEqual({ status: 'stale' });
  });

  it('migrates legacy state only after a stable command-line and birth check', () => {
    const result = inspectFleetProcess(61, undefined, undefined, cmd => cmd.includes('index-supervisor.js'),
      runtime(['boot-a:123', 'boot-a:123'], ['node /opt/botmux/dist/index-supervisor.js']));
    expect(result.status).toBe('exact');
  });

  it('rejects a pid recycled during inspection', () => {
    expect(inspectFleetProcess(61, undefined, undefined, () => true,
      runtime(['boot-a:123', 'boot-a:999'], ['node /opt/botmux/dist/index-supervisor.js']))).toEqual({ status: 'stale' });
  });

  it('treats a process that exits before the second identity read as stale', () => {
    const deps = runtime(['boot-a:123', undefined], ['node /opt/botmux/dist/index-supervisor.js']);
    deps.pidExists = () => false;
    expect(inspectFleetProcess(61, undefined, undefined, () => true, deps)).toEqual({ status: 'stale' });
  });

  it('fails closed when identity evidence is unreadable', () => {
    expect(inspectFleetProcess(61, 'boot-a:123', undefined, () => true,
      runtime([undefined], ['/opt/botmux __supervisor']))).toEqual({ status: 'unverifiable' });
  });

  it('does not require command-line access for a persisted birth identity', () => {
    expect(inspectFleetProcess(61, 'boot-a:123', undefined, () => false,
      runtime(['boot-a:123', 'boot-a:123'], [undefined]), false).status).toBe('exact');
  });

  it('treats an unreadable pid as stale only when the OS confirms it is gone', () => {
    const deps = runtime([undefined], [undefined]);
    deps.pidExists = () => false;
    expect(inspectFleetProcess(61, 'boot-a:123', undefined, () => true, deps)).toEqual({ status: 'stale' });
  });

  it('rejects a matching pid and birth identity from another Linux PID namespace', () => {
    const deps = runtime(['boot-a:123'], ['/opt/botmux __supervisor']);
    deps.readPidNamespace = () => 'pid:[999]';
    expect(inspectFleetProcess(61, 'boot-a:123', 'pid:[100]', () => true, deps)).toEqual({ status: 'stale' });
  });

  it('does not signal after the attested generation changes', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    const ok = signalAttestedFleetProcess(
      { pid: 61, processStart: 'boot-a:123', commandLine: '/opt/botmux __supervisor' },
      'SIGTERM',
      runtime(['boot-a:999'], ['/opt/botmux __supervisor']),
    );
    expect(ok).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it('does not signal after the attested command line changes', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    const ok = signalAttestedFleetProcess(
      { pid: 61, processStart: 'boot-a:123', commandLine: '/opt/botmux __supervisor' },
      'SIGHUP',
      runtime(['boot-a:123'], ['sleep 600']),
    );
    expect(ok).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it('does not signal when the generation changes after the command check', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    const ok = signalAttestedFleetProcess(
      { pid: 61, processStart: 'boot-a:123', commandLine: '/opt/botmux __supervisor' },
      'SIGKILL',
      runtime(['boot-a:123', 'boot-a:999'], ['/opt/botmux __supervisor']),
    );
    expect(ok).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it('signals only after both identity checks and the command check stay exact', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    const ok = signalAttestedFleetProcess(
      { pid: 61, processStart: 'boot-a:123', commandLine: '/opt/botmux __supervisor' },
      'SIGTERM',
      runtime(['boot-a:123', 'boot-a:123'], ['/opt/botmux __supervisor']),
    );
    expect(ok).toBe(true);
    expect(kill).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith(61, 'SIGTERM');
  });

  it('revalidates exact argv evidence before signalling', () => {
    const commandArgv = ['dingtalk', '--config', '/tmp/root with space/config.json'];
    const deps = runtime(['boot-a:123', 'boot-a:123'], ['/opt/botmux dingtalk --config /tmp/root with space/config.json']);
    deps.readArgv = vi.fn(() => commandArgv);
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    expect(signalAttestedFleetProcess(
      { pid: 61, processStart: 'boot-a:123', commandLine: '/opt/botmux dingtalk --config /tmp/root with space/config.json', commandArgv },
      'SIGTERM', deps,
    )).toBe(true);
    expect(deps.readArgv).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledWith(61, 'SIGTERM');
  });

  it('does not signal when exact argv evidence changes or cannot be re-read', () => {
    const commandArgv = ['dingtalk', '--config', '/tmp/root with space/config.json'];
    const target = {
      pid: 61, processStart: 'boot-a:123',
      commandLine: '/opt/botmux dingtalk --config /tmp/root with space/config.json', commandArgv,
    };
    for (const readArgv of [
      () => ['dingtalk', '--config', '/tmp/other/config.json'],
      () => undefined,
    ]) {
      const deps = runtime(['boot-a:123', 'boot-a:123'], ['/opt/botmux dingtalk --config /tmp/root with space/config.json']);
      deps.readArgv = readArgv;
      const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
      expect(signalAttestedFleetProcess(target, 'SIGTERM', deps)).toBe(false);
      expect(kill).not.toHaveBeenCalled();
    }
  });

  it('uses a recorded legacy format for both inspection and signal attestation', () => {
    const legacy = 'Fri Nov 27 19:32:34 2026';
    const deps: FleetProcessIdentityRuntime = {
      readIdentity: (_pid, recorded) => recorded === legacy ? legacy : 'lstart-utc-v1:Fri Nov 27 11:32:34 2026',
      readCommandLine: () => '/opt/botmux __supervisor',
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };
    expect(inspectFleetProcess(61, legacy, undefined, () => true, deps, false)).toEqual({
      status: 'exact', attestation: { pid: 61, processStart: legacy },
    });
    const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    expect(signalAttestedFleetProcess({ pid: 61, processStart: legacy }, 'SIGTERM', deps)).toBe(true);
    expect(kill).toHaveBeenCalledWith(61, 'SIGTERM');
  });

  it('uses combined identity+command probe when supported and still brackets with a second identity check', () => {
    const readIdentityAndCommandLine = vi.fn(() => ({
      identity: 'lstart-utc-v1:Tue Dec  8 07:27:50 2026',
      commandLine: '/opt/botmux __supervisor',
    }));
    const readIdentity = vi.fn(() => 'lstart-utc-v1:Tue Dec  8 07:27:50 2026');
    const readCommandLine = vi.fn(() => '/opt/botmux __supervisor');
    const deps: FleetProcessIdentityRuntime = {
      readIdentity,
      readCommandLine,
      readIdentityAndCommandLine,
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };

    const result = inspectFleetProcess(
      61,
      'lstart-utc-v1:Tue Dec  8 07:27:50 2026',
      undefined,
      cmd => cmd.includes('__supervisor'),
      deps,
    );
    expect(result).toEqual({
      status: 'exact',
      attestation: {
        pid: 61,
        processStart: 'lstart-utc-v1:Tue Dec  8 07:27:50 2026',
        commandLine: '/opt/botmux __supervisor',
      },
    });
    expect(readIdentityAndCommandLine).toHaveBeenCalledOnce();
    expect(readCommandLine).not.toHaveBeenCalled();
    expect(readIdentity).toHaveBeenCalledOnce();
  });

  it('retries once with a longer timeout when an alive PID is initially unverifiable', () => {
    const timeouts: Array<number | undefined> = [];
    const deps: FleetProcessIdentityRuntime = {
      readIdentity: (_pid, _recorded, timeoutMs) => {
        timeouts.push(timeoutMs);
        // Simulate 2s ps timeout on initial probe, succeeding on the 5s retry.
        return timeoutMs !== undefined && timeoutMs >= 5_000 ? 'lstart-utc-v1:Tue Dec  8 07:27:50 2026' : undefined;
      },
      readCommandLine: (_pid, timeoutMs) => {
        timeouts.push(timeoutMs);
        return '/opt/botmux __supervisor';
      },
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };

    const result = inspectFleetProcess(
      61,
      'lstart-utc-v1:Tue Dec  8 07:27:50 2026',
      undefined,
      cmd => cmd.includes('__supervisor'),
      deps,
      true,
      { retryTimeoutMs: 5_000 },
    );
    expect(result.status).toBe('exact');
    expect(timeouts[0]).toBeUndefined();
    expect(timeouts.slice(1)).toEqual([5_000, 5_000, 5_000]);
  });

  it('returns stale without retrying again if the PID exits before the retry', () => {
    let existsCalls = 0;
    const readIdentity = vi.fn(() => undefined);
    const deps: FleetProcessIdentityRuntime = {
      readIdentity,
      readCommandLine: () => undefined,
      readPidNamespace: () => undefined,
      pidExists: () => ++existsCalls === 1,
    };

    expect(inspectFleetProcess(61, 'boot-a:123', undefined, () => true, deps, true, { retryTimeoutMs: 5_000 })).toEqual({ status: 'stale' });
    expect(readIdentity).toHaveBeenCalledOnce();
  });

  it('keeps a single inspection by default; the longer retry is opt-in', () => {
    const readIdentity = vi.fn(() => undefined);
    const deps: FleetProcessIdentityRuntime = {
      readIdentity,
      readCommandLine: () => undefined,
      readPidNamespace: () => undefined,
      pidExists: () => true,
    };

    // Shared list/scan callers pass no options: an unverifiable alive PID is
    // probed once per scan (the WeCom dashboard process-probes list pins this
    // call count because every identity read is a `ps` fork on macOS).
    expect(inspectFleetProcess(61, 'lstart-utc-v1:Tue Dec  8 07:27:50 2026', undefined, () => true, deps)).toEqual({
      status: 'unverifiable',
    });
    expect(readIdentity).toHaveBeenCalledOnce();

    // An explicit non-positive retry timeout also keeps the single inspection.
    readIdentity.mockClear();
    expect(inspectFleetProcess(61, 'lstart-utc-v1:Tue Dec  8 07:27:50 2026', undefined, () => true, deps, true, {
      retryTimeoutMs: 0,
    })).toEqual({ status: 'unverifiable' });
    expect(readIdentity).toHaveBeenCalledOnce();
  });

  it('propagates permission errors instead of treating a verified process as gone', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    });
    expect(() => signalAttestedFleetProcess(
      { pid: 61, processStart: 'boot-a:123', commandLine: '/opt/botmux __supervisor' },
      'SIGTERM',
      runtime(['boot-a:123', 'boot-a:123'], ['/opt/botmux __supervisor']),
    )).toThrow(/operation not permitted/);
  });
});
