import { describe, expect, it, vi } from 'vitest';
import { cliUpdateIsNewer, fetchNativeCliLatest } from '../src/core/cli-runtime-vendors.js';
import { probeCliRuntimeUpdate, selectCliRuntimeUpdateTargets } from '../src/core/cli-runtime-update.js';

describe('vendor CLI update monitoring', () => {
  const targets = selectCliRuntimeUpdateTargets([
    { cliId: 'claude-code' }, { cliId: 'antigravity' }, { cliId: 'cursor' },
    { cliId: 'cursor', cliPathOverride: '/other/cursor', wrapperCli: 'custom' },
  ], (_, id) => '/test/' + id);

  it('checks only the configured direct launchers', () => {
    expect(targets.map(target => target.cliId)).toEqual(['claude-code', 'antigravity', 'cursor']);
  });

  it('uses the Anthropic package stream only for the matching executable', async () => {
    const fetchNpmLatest = vi.fn(async () => '2.1.341');
    const runFile = vi.fn(async () => '2.1.340 (Claude Code)');
    const resolveNpmPackage = vi.fn(() => null);
    const target = targets[0]!;
    expect(await probeCliRuntimeUpdate(target, { runFile, fetchNpmLatest, resolveNpmPackage }))
      .toMatchObject({ managed: false, latest: null });
    expect(fetchNpmLatest).not.toHaveBeenCalled();
    expect(await probeCliRuntimeUpdate(target, {
      runFile, fetchNpmLatest,
      resolveNpmPackage: () => ({ packageName: '@anthropic-ai/claude-code', packageRoot: '/npm/claude' }),
    })).toMatchObject({ current: '2.1.340', latest: '2.1.341', managed: true });
    expect(fetchNpmLatest).toHaveBeenCalledWith('@anthropic-ai/claude-code');
    expect(runFile.mock.calls).toEqual([[target.binPath, ['--version'], 5_000], [target.binPath, ['--version'], 5_000]]);
  });

  it('queries the official AGY and Cursor streams without invoking their updaters', async () => {
    const fetchNativeLatest = vi.fn(async id => id === 'cursor' ? '2026.12.10-bbb5732' : '1.6.0');
    for (const [id, version, cmd] of [
      ['antigravity', '1.5.29', 'agy'],
      ['cursor', '2026.12.09-aaaaaaa', 'cursor-agent'],
    ] as const) {
      const target = targets.find(candidate => candidate.cliId === id)!;
      const runFile = vi.fn(async () => version);
      const result = await probeCliRuntimeUpdate(target, { runFile, resolveVendorCommand: () => cmd, fetchNativeLatest });
      expect(result).toMatchObject({ current: version, updateCommand: cmd + (id === 'cursor' ? ' update --channel cursor' : ' update') });
      expect(runFile).toHaveBeenCalledExactlyOnceWith(target.binPath, ['--version'], 5_000);
    }
    expect(fetchNativeLatest.mock.calls.map(([id]) => id)).toEqual(['antigravity', 'cursor']);
  });

  it('parses vendor endpoints as data and ignores unordered same-day Cursor builds', async () => {
    const installer = 'https://downloads.cursor.com/lab/2026.12.10-bbb5732/${OS}/${ARCH}/agent-cli-package.tar.gz';
    await expect(fetchNativeCliLatest('cursor', async () => new Response(installer))).resolves.toBe('2026.12.10-bbb5732');
    await expect(fetchNativeCliLatest('cursor', async () => new Response(installer + ' ' + installer.replace('bbb5732', 'aaaaaaa'))))
      .resolves.toBeNull();
    if (['linux', 'darwin'].includes(process.platform) && ['arm64', 'x64'].includes(process.arch)) {
      await expect(fetchNativeCliLatest('antigravity', async () => Response.json({ version: '1.5.29' }))).resolves.toBe('1.5.29');
    }
    expect(cliUpdateIsNewer('cursor', '2026.12.10-bbb5732', '2026.12.09-fffffff')).toBe(true);
    expect(cliUpdateIsNewer('cursor', '2026.12.10-bbb5732', '2026.12.10-aaaaaaa')).toBe(false);
  });
});
