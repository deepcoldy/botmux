import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mode = vi.hoisted(() => ({ aot: false }));
vi.mock('../src/core/self-spawn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/self-spawn.js')>(),
  isAotBinary: () => mode.aot,
  isStandaloneBinary: () => true,
}));

import { resolvePluginServiceRuntime } from '../src/core/plugins/service-runtime.js';
import type { PluginServiceSpec } from '../src/core/plugins/supervisor-store.js';

const script = join(tmpdir(), 'plugin-service-runtime-modes.cjs');
function spec(policy: 'all' | 'system'): PluginServiceSpec {
  return {
    name: 'botmux-plugin-runtime-modes', appId: '', botIndex: -1,
    external: {
      command: '/opt/botmux', args: [], env: {},
      ...(policy === 'system' ? { envInheritance: policy } : {}),
      configHash: 'stable-hash',
      jsRuntime: { resolveOnSpawn: 'javascript', pluginId: 'runtime-modes', script, args: ['argument with spaces'], baseConfigHash: 'stable-hash' },
    },
  };
}

describe('plugin JavaScript launch replay across compile modes', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plugin-runtime-modes-home-'));
    vi.stubEnv('HOME', home);
    mode.aot = false;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('rebuilds JIT→AOT→JIT from one stable spec without losing system dotenv isolation', () => {
    const jit = resolvePluginServiceRuntime(spec('system'), { standalone: true, aot: false });
    expect(jit.external.args).toEqual(['--no-env-file', '--preload', join(home, '.botmux', 'plugin-supervisor', 'service-preload.cjs'), script, 'argument with spaces']);
    expect(jit.external.env.BUN_BE_BUN).toBe('1');

    mode.aot = true;
    const aot = resolvePluginServiceRuntime(jit, { standalone: true, aot: true });
    expect(aot.external.args).toEqual(['__external-service', '--no-dotenv', script, 'argument with spaces']);
    expect(aot.external.env.BUN_BE_BUN).toBeUndefined();
    expect(aot.external.configHash).toBe('stable-hash');

    mode.aot = false;
    const downgraded = resolvePluginServiceRuntime(aot, { standalone: true, aot: false });
    expect(downgraded.external.args).toEqual(['--no-env-file', '--preload', join(home, '.botmux', 'plugin-supervisor', 'service-preload.cjs'), script, 'argument with spaces']);
    expect(downgraded.external.env.BUN_BE_BUN).toBe('1');
  });

  it('uses legacy dotenv only for the all policy and restores old persisted JIT records', () => {
    const legacy = spec('all');
    legacy.external.runtime = undefined;
    delete legacy.external.jsRuntime;
    legacy.external.env.BUN_BE_BUN = '1';
    legacy.external.args = ['--preload', '/tmp/old-preload.cjs', script, 'argument with spaces'];

    mode.aot = true;
    const recovered = resolvePluginServiceRuntime(legacy, { standalone: true, aot: true });
    expect(recovered.external.args).toEqual(['__external-service', '--dotenv', script, 'argument with spaces']);
    expect(recovered.external.env.BUN_BE_BUN).toBeUndefined();
    expect(recovered.external.jsRuntime?.resolveOnSpawn).toBe('javascript');
  });

  it('normalizes v3.84.0 historical runtime records without re-emitting the unsafe field', () => {
    const historical = spec('system');
    historical.external.runtime = historical.external.jsRuntime!;
    delete historical.external.jsRuntime;

    const recovered = resolvePluginServiceRuntime(historical, { standalone: true, aot: true });
    expect(recovered.external.runtime).toBeUndefined();
    expect(recovered.external.jsRuntime).toEqual(historical.external.runtime);
    expect(recovered.external.command).toBe(process.execPath);
    expect(recovered.external.args).toEqual(['__external-service', '--no-dotenv', script, 'argument with spaces']);
  });
});
