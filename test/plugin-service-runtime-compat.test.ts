import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mode = vi.hoisted(() => ({ standalone: false, aot: false }));
vi.mock('../src/core/self-spawn.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/self-spawn.js')>(),
  isAotBinary: () => mode.aot,
  isStandaloneBinary: () => mode.standalone,
}));
vi.mock('../src/core/compile-mode.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/compile-mode.js')>(),
  readBinaryCompileMode: () => mode.aot ? 'aot' : 'jit',
}));

import { resolvePluginServiceSpec } from '../src/core/plugins/service-manager.js';
import { readDirectServiceRuntime } from '../src/core/plugins/service-runtime.js';
import { ensurePluginServicePreload, type PluginServiceSpec } from '../src/core/plugins/supervisor-store.js';
import type { PluginServiceDefinition } from '../src/core/plugins/runtime.js';
import type { InstalledPluginRecord } from '../src/core/plugins/types.js';

const record = {
  id: 'legacy-wire', packageName: '@botmux-ai/plugin-legacy-wire', version: '1.0.0',
  source: { type: 'local', spec: '/unused' }, manifest: {},
  installedAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
} as unknown as InstalledPluginRecord;

function serviceSpec(script: string, envInheritance: 'all' | 'system' = 'all'): PluginServiceSpec {
  const definition: PluginServiceDefinition = {
    pm2: { script, args: ['argument with spaces'], envInheritance },
  };
  return resolvePluginServiceSpec(record, definition);
}

/** Frozen v3.83.1 behavior for entries whose direct runtime is not Bun. Any
 * truthy external.runtime wins over command/args and becomes the executable. */
function legacyV3831Runtime(spec: PluginServiceSpec): PluginServiceSpec {
  const runtime = spec.external.runtime;
  if (!runtime) return spec;
  const direct = readDirectServiceRuntime(runtime.script);
  if (direct.kind === 'unknown') throw new Error('legacy runtime rejected the entry');
  if (direct.kind === 'bun') throw new Error('this frozen oracle covers only direct executables');
  return {
    ...spec,
    external: { ...spec.external, command: runtime.script, args: [...runtime.args] },
  };
}

describe('v3.83.1 supervisor wire compatibility', () => {
  let home: string;
  let script: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'plugin-legacy-wire-'));
    vi.stubEnv('HOME', home);
    script = join(home, 'runner.js');
    writeFileSync(script, 'require("node:fs").writeFileSync(process.env.MARKER, JSON.stringify(process.argv.slice(2)));\n');
    chmodSync(script, 0o644);
    mode.standalone = false;
    mode.aot = false;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it.each([
    { name: 'non-standalone JS', standalone: false, aot: false },
    { name: 'standalone JIT JS', standalone: true, aot: false },
    { name: 'standalone AOT JS', standalone: true, aot: true },
  ])('keeps $name launchable without exposing runtime.javascript to the old host', async ({ standalone, aot }) => {
    mode.standalone = standalone;
    mode.aot = aot;
    // targetRuntimeMode caches the executable identity by design. Reload the
    // modules so each synthetic compile mode gets an independent cache while
    // still exercising the real production spec-persistence branch.
    vi.resetModules();
    const { resolvePluginServiceSpec: resolveFreshSpec } = await import('../src/core/plugins/service-manager.js');
    const spec = resolveFreshSpec(record, {
      pm2: { script, args: ['argument with spaces'], envInheritance: 'system' },
    });
    expect(spec.external.runtime).toBeUndefined();
    expect(spec.external.jsRuntime).toEqual({
      resolveOnSpawn: 'javascript', pluginId: record.id, script,
      args: ['argument with spaces'], baseConfigHash: spec.external.configHash,
    });

    const legacy = legacyV3831Runtime(spec);
    expect(legacy.external.command).toBe(process.execPath);
    expect(legacy.external.command).not.toBe(script);
    const hostBun = standalone || typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
    expect(legacy.external.args).toEqual(aot
      ? ['__external-service', '--no-dotenv', script, 'argument with spaces']
      : [
          ...(hostBun ? ['--no-env-file'] : []),
          ...(standalone ? ['--preload', ensurePluginServicePreload()] : []),
          script, 'argument with spaces',
        ]);
    expect(legacy.external.env?.BUN_BE_BUN).toBe(standalone && !aot ? '1' : undefined);
  });

  it.skipIf(process.platform === 'win32')('actually executes a non-executable JS entry through the frozen legacy launch', async () => {
    const spec = legacyV3831Runtime(serviceSpec(script));
    const marker = join(home, 'legacy.ready');
    const child = spawn(spec.external.command, spec.external.args, {
      env: { ...process.env, ...spec.external.env, MARKER: marker }, stdio: 'ignore',
    });
    const [code, signal] = await once(child, 'exit');
    expect(code).toBe(0);
    expect(signal).toBeNull();
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toEqual(['argument with spaces']);
  });

  it('preserves the established shebang runtime protocol', () => {
    const executable = join(home, 'service-entry');
    writeFileSync(executable, '#!/bin/sh\nexit 0\n');
    chmodSync(executable, 0o755);
    const spec = serviceSpec(executable, 'system');
    expect(spec.external.jsRuntime).toBeUndefined();
    expect(spec.external.runtime?.resolveOnSpawn).toBe('shebang');
    const legacy = legacyV3831Runtime(spec);
    expect(legacy.external.command).toBe(executable);
    expect(legacy.external.args).toEqual(['argument with spaces']);
  });
});
