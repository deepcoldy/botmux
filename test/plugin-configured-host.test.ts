import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hasConfig, hasConfiguredAutoPlugin } from '../src/cli.js';
import { hasLegacyDingtalkConfig } from '../src/core/dingtalk-migration.js';

function unconfiguredProbes() {
  return {
    bots: vi.fn(() => false),
    env: vi.fn(() => false),
    wecom: vi.fn(() => false),
    dingtalk: vi.fn(() => false),
  };
}

describe('configured host plugin discovery', () => {
  it('accepts a host whose only configuration is an installed auto service plugin', () => {
    const probes = unconfiguredProbes();

    expect(hasConfig({
      ...probes,
      plugins: () => ({
        plugins: {
          manual: { manifest: { service: { mode: 'manual' } } },
          native: { manifest: { service: { mode: 'auto' } } },
          noService: { manifest: {} },
        },
      }),
    })).toBe(true);
    // The pre-existing native-platform probe still runs before plugin discovery.
    expect(probes.dingtalk).toHaveBeenCalledOnce();
  });

  it('does not treat no plugins, manual services, or service-less plugins as configured', () => {
    const probes = unconfiguredProbes();
    for (const plugins of [
      {},
      { manual: { manifest: { service: { mode: 'manual' } } } },
      { serviceLess: { manifest: {} } },
    ]) {
      expect(hasConfig({ ...probes, plugins: () => ({ plugins }) })).toBe(false);
    }
  });

  it('fails closed to unconfigured without throwing when the registry cannot be read', () => {
    const probes = unconfiguredProbes();
    const unreadable = () => { throw new Error('EACCES'); };

    expect(() => hasConfig({ ...probes, plugins: unreadable })).not.toThrow();
    expect(hasConfig({ ...probes, plugins: unreadable })).toBe(false);
    expect(hasConfiguredAutoPlugin(unreadable)).toBe(false);
  });

  it.each(['bots', 'env', 'wecom', 'dingtalk'] as const)('preserves the original %s configuration short circuit', key => {
    const probes = unconfiguredProbes();
    probes[key].mockReturnValue(true);
    const plugins = vi.fn(() => { throw new Error('registry must not be needed'); });

    expect(hasConfig({ ...probes, plugins })).toBe(true);
    expect(probes[key]).toHaveBeenCalledOnce();
    expect(plugins).not.toHaveBeenCalled();
  });

  it('keeps a damaged legacy DingTalk registry in configured-host recovery semantics', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-dingtalk-configured-host-'));
    try {
      writeFileSync(join(root, 'connections'), '{broken');
      const probes = unconfiguredProbes();
      const plugins = vi.fn(() => { throw new Error('legacy config must short circuit'); });
      expect(hasConfig({
        ...probes,
        dingtalk: () => hasLegacyDingtalkConfig(root),
        plugins,
      })).toBe(true);
      expect(plugins).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
