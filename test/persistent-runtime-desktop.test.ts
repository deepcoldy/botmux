import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { computeRuntimeBuildId } from '../src/utils/runtime-build-id.js';
import { RUNTIME_ENTRY_SCRIPTS } from '../src/core/self-spawn.js';
import { stagePersistentRuntime } from '../src/core/persistent-runtime.js';
import { PERSISTENT_RUNTIME_MANIFEST } from '../src/core/persistent-runtime-manifest.js';
import { createRuntimeService, type BundledRuntimeCandidate } from '../src/desktop/host/runtime-service.js';
import { isSupervisorOwnedByBundledRuntime } from '../src/desktop/host/zero-bot-lifecycle.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'runtime-desktop-'))); roots.push(home);
  const sourceRoot = join(home, 'development');
  mkdirSync(join(sourceRoot, 'src'), { recursive: true });
  mkdirSync(join(sourceRoot, 'dist'), { recursive: true });
  mkdirSync(join(sourceRoot, 'dependencies'), { recursive: true });
  writeFileSync(join(sourceRoot, 'package.json'), '{"name":"botmux","version":"0.0.0","type":"module"}');
  symlinkSync(join(sourceRoot, 'dependencies'), join(sourceRoot, 'node_modules'), 'dir');
  for (const script of RUNTIME_ENTRY_SCRIPTS) {
    const path = join(sourceRoot, 'dist', script);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'export {};');
  }
  const entries = ['cli', 'index-supervisor', 'index-daemon', 'worker', 'worker-ipc-preload'].map(name => {
    writeFileSync(join(sourceRoot, 'src', name + '.ts'), 'export {};');
    const path = join(sourceRoot, 'dist', name + '.js');
    writeFileSync(path, 'export {};');
    return { path: name + '.js', content: readFileSync(path) };
  });
  writeFileSync(join(sourceRoot, 'dist/.runtime-build-id'), computeRuntimeBuildId(entries));
  return { home, sourceRoot, releasesDir: join(home, 'releases') };
}

describe('persistent runtime Desktop ownership', () => {
  it('maps a validated release to the bundled source in both ownership checks, even after source deletion', async () => {
    const f = fixture();
    const staged = stagePersistentRuntime(f);
    const entry = join(staged.root, 'dist/index-supervisor.js');
    const bundled: BundledRuntimeCandidate = {
      kind: 'bundled', root: f.sourceRoot, cliPath: join(f.sourceRoot, 'dist/cli.js'),
      nodePath: process.execPath, version: '0.0.0', runtimeSource: 'bundled',
    };
    rmSync(f.sourceRoot, { recursive: true });
    const paths = { botmuxHome: join(f.home, '.botmux'), dataDir: join(f.home, 'data'), logsDir: join(f.home, 'logs') };
    mkdirSync(paths.botmuxHome, { recursive: true });
    writeFileSync(join(paths.botmuxHome, 'bots.json'), '[{"larkAppId":"cli_x","larkAppSecret":"secret"}]');
    const service = createRuntimeService({
      paths, appVersion: '1.0.0', execPath: process.execPath, env: {},
      fs: { existsSync, readFileSync }, bundledRuntime: bundled,
      fleetApps: async () => [{ name: 'botmux-dashboard', script: entry, status: 'online' }],
    });
    expect(isSupervisorOwnedByBundledRuntime({ supervisorPid: 1, supervisorStartedAt: 'start', supervisorEntry: entry }, bundled)).toBe(true);
    expect(await service.getState()).toMatchObject({ status: 'running', runtimeManaged: true });

    const other = join(f.home, 'other-checkout'); mkdirSync(other);
    const manifestPath = join(staged.root, PERSISTENT_RUNTIME_MANIFEST);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, sourceRoot: other }));
    expect(isSupervisorOwnedByBundledRuntime({ supervisorPid: 1, supervisorStartedAt: 'start', supervisorEntry: entry }, bundled)).toBe(false);
    expect(await service.getState()).toMatchObject({ status: 'degraded', runtimeManaged: false, degradedReason: 'external_unmanaged' });
  });
});
