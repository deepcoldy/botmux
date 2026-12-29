import './helpers/require-fenced-data-dir.js';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';

interface RegistryReadControl {
  target: string;
  staleText?: string;
  failLockOnce?: boolean;
  onRead?: () => void;
}

const registryReadControl: RegistryReadControl = { target: '' };
(globalThis as Record<string, unknown>).__botmuxGatewayRegistryReadControl = registryReadControl;

vi.mock('node:fs', async () => {
  const { createRequire } = await import('node:module');
  const actual = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
  const readFileSyncProxy = ((path: unknown, options?: unknown) => {
    const control = (globalThis as Record<string, RegistryReadControl | undefined>).__botmuxGatewayRegistryReadControl;
    if (control && String(path) === control.target && control.staleText !== undefined) {
      const staleText = control.staleText;
      control.staleText = undefined;
      control.onRead?.();
      return staleText;
    }
    return actual.readFileSync(path as Parameters<typeof actual.readFileSync>[0], options as never);
  }) as typeof actual.readFileSync;
  const openSyncProxy = ((path: unknown, flags?: unknown, mode?: unknown) => {
    const control = (globalThis as Record<string, RegistryReadControl | undefined>).__botmuxGatewayRegistryReadControl;
    if (control?.failLockOnce && String(path) === `${control.target}.lock` && flags === 'wx') {
      control.failLockOnce = false;
      const error = new Error('EACCES: registry lock probe') as NodeJS.ErrnoException;
      error.code = 'EACCES';
      throw error;
    }
    return actual.openSync(
      path as Parameters<typeof actual.openSync>[0],
      flags as Parameters<typeof actual.openSync>[1],
      mode as Parameters<typeof actual.openSync>[2],
    );
  }) as typeof actual.openSync;
  return { ...actual, readFileSync: readFileSyncProxy, openSync: openSyncProxy };
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  ensureGatewayEntry,
  hasRegisteredPluginMcpServers,
  inspectGatewayEntry,
  syncEffectiveHomeGatewayEntry,
  syncGatewayEntry,
} from '../src/core/plugins/mcp/gateway-installer.js';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import { pluginRegistryPath } from '../src/core/plugins/paths.js';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const sleepArray = new Int32Array(new SharedArrayBuffer(4));
function waitForFile(path: string, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) Atomics.wait(sleepArray, 0, 0, 10);
  return existsSync(path);
}

function writeRegistry(path: string, withMcp: boolean): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    schemaVersion: 1,
    plugins: withMcp ? {
      demo: {
        id: 'demo', packageName: '@botmux-ai/plugin-demo', version: '0.1.0',
        source: { type: 'local', spec: '.' },
        manifest: { schemaVersion: 1, id: 'demo' },
        contributions: { mcp: { name: 'demo', transport: 'stdio', privateRef: 'private/mcp.json' } },
        installedAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z',
      },
    } : {},
  }));
}

describe('plugin MCP Gateway registry reconciliation interleavings', () => {
  it.each([
    'codex-toml', 'claude-json', 'antigravity-json', 'qoder-json', 'onlyloops-json',
    ...(process.platform === 'linux' ? ['atomcode-json' as const] : []),
  ] as const)('serializes a stale-empty cleanup against another worker enabling MCP (%s)', async format => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-gateway-registry-race-'));
    const registryPath = pluginRegistryPath();
    const configPath = join(root, format, format === 'codex-toml' ? 'config.toml' : 'mcp.json');
    const startedPath = join(root, 'worker-b-started');
    const donePath = join(root, 'worker-b-done');
    const adapter = { id: format, mcpGateway: { format, configPath } };
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };
    let child: ChildProcess | undefined;
    let logs = '';
    registryReadControl.target = registryPath;
    try {
      rmSync(registryPath, { force: true });
      expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
      let workerBFinishedDuringA = false;
      registryReadControl.staleText = JSON.stringify({ schemaVersion: 1, plugins: {} });
      registryReadControl.onRead = () => {
        registryReadControl.onRead = undefined;
        child = spawnTsEvalWithRepoImports(`
          import { renameSync, writeFileSync } from 'node:fs';
          import { writePluginRegistry } from ${JSON.stringify(resolve('src/services/plugin-registry-store.ts'))};
          import { syncGatewayEntry } from ${JSON.stringify(resolve('src/core/plugins/mcp/gateway-installer.ts'))};
          writeFileSync(${JSON.stringify(startedPath)}, 'started');
          writePluginRegistry({
            schemaVersion: 1,
            plugins: {
              demo: {
                id: 'demo', packageName: '@botmux-ai/plugin-demo', version: '0.1.0',
                source: { type: 'local', spec: '.' },
                manifest: { schemaVersion: 1, id: 'demo' },
                contributions: { mcp: { name: 'demo', transport: 'stdio', privateRef: 'private/mcp.json' } },
                installedAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z',
              },
            },
          });
          const report = syncGatewayEntry(${JSON.stringify(adapter)}, { entry: ${JSON.stringify(entry)} });
          // The reader treats existence as completion. Publish the whole report at once.
          const done = ${JSON.stringify(donePath)};
          writeFileSync(done + '.tmp', JSON.stringify(report));
          renameSync(done + '.tmp', done);
        `, { cwd: resolve('.'), env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout?.on('data', chunk => { logs += chunk.toString(); });
        child.stderr?.on('data', chunk => { logs += chunk.toString(); });
        expect(waitForFile(startedPath, 10_000), logs).toBe(true);
        // With no registry lock (the mutation), B can finish during this window
        // and A subsequently removes B's entry. With the lock B must remain blocked.
        workerBFinishedDuringA = waitForFile(donePath, 3_000);
      };

      const reportA = syncGatewayEntry(adapter, { entry, lockConfig: true });
      expect(workerBFinishedDuringA, logs).toBe(false);
      expect(reportA.state).toBe('removed');
      expect(waitForFile(donePath, 10_000), logs).toBe(true);
      expect(JSON.parse(readFileSync(donePath, 'utf8')).state).toBe('installed');
      expect(hasRegisteredPluginMcpServers()).toBe(true);
      expect(inspectGatewayEntry(adapter).state).toBe('configured');
      const installed = readFileSync(configPath, 'utf8');
      // A late inactive session must not override B's registration either.
      expect(syncGatewayEntry(adapter, { required: false }).state).toBe('configured');
      expect(readFileSync(configPath, 'utf8')).toBe(installed);
    } finally {
      registryReadControl.target = '';
      registryReadControl.staleText = undefined;
      registryReadControl.onRead = undefined;
      if (child && child.exitCode === null && child.signalCode === null) await killProcessTree(child);
      rmSync(registryPath, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([undefined, false] as const)('keeps a confirmed-empty registry and an existing config untouched on lock failure (required=%s)', required => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-gateway-lock-failure-'));
    const registryPath = pluginRegistryPath();
    const configPath = join(root, 'codex', 'config.toml');
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath } };
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };
    registryReadControl.target = registryPath;
    try {
      writeRegistry(registryPath, false);
      expect(ensureGatewayEntry(adapter, entry).state).toBe('installed');
      const before = readFileSync(configPath, 'utf8');
      registryReadControl.failLockOnce = true;
      const report = syncGatewayEntry(adapter, { entry, required });
      expect(report).toMatchObject({ state: 'adapter-required', warning: expect.stringContaining('EACCES') });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(hasRegisteredPluginMcpServers()).toBe(false);
    } finally {
      registryReadControl.target = '';
      registryReadControl.failLockOnce = false;
      rmSync(registryPath, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not create a relocated config tree when the registry is confirmed empty but its lock fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-gateway-lock-failure-'));
    const registryPath = pluginRegistryPath();
    const effectiveHome = join(root, 'relocated-home');
    registryReadControl.target = registryPath;
    try {
      writeRegistry(registryPath, false);
      registryReadControl.failLockOnce = true;
      const report = syncEffectiveHomeGatewayEntry(createAntigravityAdapter('/bin/agy'), effectiveHome);
      expect(report).toMatchObject({ state: 'adapter-required', warning: expect.stringContaining('EACCES') });
      expect(existsSync(join(effectiveHome, '.gemini', 'config'))).toBe(false);
    } finally {
      registryReadControl.target = '';
      registryReadControl.failLockOnce = false;
      rmSync(registryPath, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('still installs on registry-lock failure when a readable registry confirms MCP', () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-gateway-lock-failure-'));
    const registryPath = pluginRegistryPath();
    const configPath = join(root, 'codex', 'config.toml');
    const adapter = { id: 'codex', mcpGateway: { format: 'codex-toml' as const, configPath } };
    const entry = { command: '/bin/botmux', args: ['mcp', 'serve'], maxToolTimeoutMs: 600_000 };
    registryReadControl.target = registryPath;
    try {
      writeRegistry(registryPath, true);
      registryReadControl.failLockOnce = true;
      expect(syncGatewayEntry(adapter, { entry }).state).toBe('installed');
      expect(hasRegisteredPluginMcpServers()).toBe(true);
      expect(readFileSync(configPath, 'utf8')).toContain('[mcp_servers.botmux]');
    } finally {
      registryReadControl.target = '';
      registryReadControl.failLockOnce = false;
      rmSync(registryPath, { force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
