import { describe, expect, it, vi } from 'vitest';
import { createDashboardExecutableResolver, resolveDashboardRuntimeUpdateTargets } from '../src/dashboard/cli-executable-resolver.js';

describe('Dashboard asynchronous executable discovery', () => {
  it('coalesces identical pending lookups and passes the effective environment to the async probe', async () => {
    let complete!: (value: { resolved: string; inconclusive: boolean }) => void;
    const probe = vi.fn(() => new Promise<{ resolved: string; inconclusive: boolean }>(resolve => { complete = resolve; }));
    const env = { PATH: '/test/bin' };
    const resolve = createDashboardExecutableResolver(env, probe);
    const first = resolve('codex');
    const second = resolve('codex');
    expect(first).toBe(second);
    expect(probe).toHaveBeenCalledWith('codex', { env });
    expect(await resolve('/custom/codex')).toBe('/custom/codex');
    expect(probe).toHaveBeenCalledOnce();
    complete({ resolved: '/test/bin/codex', inconclusive: false });
    expect(await first).toBe('/test/bin/codex');
  });

  it('preserves trimmed absolute and relative executable paths without a shell probe', async () => {
    const probe = vi.fn();
    const resolve = createDashboardExecutableResolver({}, probe);
    await expect(resolve('  /custom/codex  ')).resolves.toBe('/custom/codex');
    await expect(resolve('  ./vendorCodex  ')).resolves.toBe('./vendorCodex');
    await expect(resolve('../tools/vendorCodex')).resolves.toBe('../tools/vendorCodex');
    expect(probe).not.toHaveBeenCalled();
  });

  it('rejects unresolved bare names instead of falling back to a synchronous adapter lookup', async () => {
    const resolve = createDashboardExecutableResolver({}, async command => ({ resolved: command, inconclusive: true }));
    await expect(resolve('missing-cli')).rejects.toThrow('cli_executable_unresolved');
  });

  it('resolves a shared default only once and keeps unavailable targets isolated', async () => {
    const resolve = vi.fn(async command => {
      if (command === 'broken') throw new Error('not found');
      return '/test/bin/' + command;
    });
    const targets = await resolveDashboardRuntimeUpdateTargets([
      { cliId: 'codex' }, { cliId: 'codex-app' },
      { cliId: 'codex', cliPathOverride: 'broken' },
      { cliId: 'claude-code' },
    ], resolve);
    expect(resolve.mock.calls.map(([command]) => command).sort()).toEqual(['broken', 'claude', 'codex']);
    expect(targets).toMatchObject([
      { runtimeId: 'codex', binPath: '/test/bin/codex' },
      { runtimeId: 'claude-code', binPath: '/test/bin/claude' },
    ]);
  });

  it('keeps relative update targets and normalizes a blank legacy override to the default', async () => {
    const relativeResolve = vi.fn(async (command: string) => command);
    const relative = await resolveDashboardRuntimeUpdateTargets([
      { cliId: 'codex', cliPathOverride: '  ./vendorCodex  ' },
    ], relativeResolve);
    expect(relativeResolve).toHaveBeenCalledWith('./vendorCodex');
    expect(relative[0]).toMatchObject({ binPath: './vendorCodex', runtimeId: 'vendorCodex' });

    const defaultResolve = vi.fn(async () => '/test/bin/codex');
    const official = await resolveDashboardRuntimeUpdateTargets([
      { cliId: 'codex', cliPathOverride: '   ' },
    ], defaultResolve);
    expect(defaultResolve).toHaveBeenCalledWith('codex');
    expect(official[0]).toMatchObject({ binPath: '/test/bin/codex', runtimeId: 'codex' });
  });
});

it('hides both built-in adapters immediately while leaving an independent custom runtime visible', async () => {
  const configs = [
    { cliId: 'codex' }, { cliId: 'codex-app' },
    { cliId: 'codex', cliPathOverride: '/tmp/vendor/codex' },
  ];
  const resolve = async (command: string) => command === 'codex' ? '/tmp/official/codex' : command;
  const visible = await resolveDashboardRuntimeUpdateTargets(configs, resolve, () => 'none');
  expect(visible.map(target => target.binPath)).toEqual(['/tmp/vendor/codex']);
  expect(await resolveDashboardRuntimeUpdateTargets(configs, resolve, () => 'internal')).toHaveLength(2);
});


it.each(['none', 'internal'] as const)('preserves the conflict policy on one shared executable (built-in source %s)', async source => {
  const targets = await resolveDashboardRuntimeUpdateTargets([
    { cliId: 'codex-app' },
    { cliId: 'codex', cliRuntime: { id: 'vendor', executable: 'vendor', update: { provider: 'self' } } },
  ], async () => '/same/install/codex', () => source);
  expect(targets).toEqual([]);
});
