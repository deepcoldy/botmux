import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createRuntimeService, type BundledRuntimeCandidate, type ExternalRuntimeCandidate } from '../../src/desktop/host/runtime-service.js';

const paths = {
  botmuxHome: '/home/.botmux',
  dataDir: '/home/.botmux/data',
  logsDir: '/home/.botmux/logs',
};

const configuredBots = '[{"larkAppId":"cli_x","larkAppSecret":"secret"}]';

function globalCli(version = '2.9.0'): ExternalRuntimeCandidate {
  return {
    kind: 'external',
    root: '/usr/local/lib/node_modules/botmux',
    cliPath: '/usr/local/lib/node_modules/botmux/dist/cli.js',
    binPath: '/usr/local/bin/botmux',
    version,
    runtimeSource: 'global-cli',
  };
}

function bundledRuntime(version = '3.0.0'): BundledRuntimeCandidate {
  return {
    kind: 'bundled',
    root: '/Applications/Botmux.app/Contents/Resources/runtime',
    cliPath: '/Applications/Botmux.app/Contents/Resources/runtime/dist/cli.js',
    nodePath: '/Applications/Botmux.app/Contents/Resources/node/darwin-arm64/bin/node',
    version,
    runtimeSource: 'bundled',
  };
}

describe('runtime service', () => {
  it('uses the bundled runtime without requiring a global botmux installation', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '3.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin:/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      run,
      bundledRuntime: bundledRuntime(),
      fleetApps: async () => [],
    });

    expect(await svc.getState()).toMatchObject({
      status: 'stopped',
      runtimeSource: 'bundled',
      runtimeManaged: true,
      runtimeVersion: '3.0.0',
    });
    await svc.start();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: bundledRuntime().nodePath,
      args: [bundledRuntime().cliPath, 'start'],
    }));
  });

  it('repairs the bundled daemon PATH with the probed shell PATH', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '3.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin:/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      run,
      bundledRuntime: bundledRuntime(),
      // nvm-in-.zshrc user: their node must stay ahead of the bundled fallback
      // so PtyBackend-spawned CLIs resolve `#!/usr/bin/env node` like a terminal.
      shellPathEnv: () => '/Users/me/.nvm/versions/node/v22.22.2/bin:/opt/homebrew/bin',
      fleetApps: async () => [],
    });

    await svc.start();
    expect(run.mock.calls[0]![0].env.PATH).toBe([
      '/Users/me/.nvm/versions/node/v22.22.2/bin',
      '/opt/homebrew/bin',
      '/Applications/Botmux.app/Contents/Resources/node/darwin-arm64/bin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    ].join(':'));
  });

  it('detects an external fleet and replaces it through the bundled runtime', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '3.0.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      run,
      bundledRuntime: bundledRuntime(),
      fleetApps: async () => [{
        name: 'botmux-dashboard',
        script: '/usr/local/lib/node_modules/botmux/dist/dashboard.js',
        status: 'online',
      }],
    });

    expect(await svc.getState()).toMatchObject({
      status: 'degraded',
      runtimeSource: 'global-cli',
      runtimeManaged: false,
      runtimePath: '/usr/local/lib/node_modules/botmux/dist/dashboard.js',
    });
    await svc.takeover();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: bundledRuntime().nodePath,
      args: [bundledRuntime().cliPath, 'restart'],
    }));
  });

  it('recognises fleet processes launched from the bundled runtime', async () => {
    const svc = createRuntimeService({
      paths,
      appVersion: '3.0.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      bundledRuntime: bundledRuntime(),
      fleetApps: async () => [{
        name: 'botmux-dashboard',
        script: `${bundledRuntime().root}/dist/dashboard.js`,
        status: 'online',
      }],
    });

    expect(await svc.getState()).toMatchObject({
      status: 'running',
      runtimeSource: 'bundled',
      runtimeManaged: true,
    });
  });

  it('reclaims same-path processes left behind by an older Desktop version', async () => {
    const svc = createRuntimeService({
      paths,
      appVersion: '3.0.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      bundledRuntime: bundledRuntime('3.0.0'),
      fleetApps: async () => [{
        name: 'botmux-dashboard',
        script: `${bundledRuntime().root}/dist/dashboard.js`,
        status: 'online',
        version: '2.99.0',
      }],
    });

    expect(await svc.getState()).toMatchObject({
      status: 'degraded',
      runtimeSource: 'global-cli',
      runtimeManaged: false,
    });
  });
  it('reports not_configured without binding a private runtime when no global CLI exists', async () => {
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => false, readFileSync: () => '' },
      run: vi.fn(),
    });

    const state = await svc.getState();

    expect(state).toMatchObject({
      status: 'not_configured',
      runtimeManaged: false,
      runtimePath: null,
      runtimeSource: 'none',
      message: expect.stringContaining('Install the global botmux CLI'),
    });
    expect(state.botCount).toBe(0);
  });

  it('reports degraded when configured bots exist but no global CLI is installed', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      run,
    });

    const state = await svc.getState();
    const start = await svc.start();

    expect(state).toMatchObject({
      status: 'degraded',
      runtimeManaged: false,
      runtimeSource: 'none',
      message: expect.stringContaining('Install the global botmux CLI'),
    });
    expect(start.stderr).toContain('Install the global botmux CLI');
    expect(run).not.toHaveBeenCalled();
  });

  it('reports malformed bots.json as degraded and blocks CLI actions', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: {
        existsSync: path => path === '/home/.botmux/bots.json',
        readFileSync: () => '[{"larkAppId":""}]',
      },
      run,
      externalRuntime: globalCli(),
    });

    const state = await svc.getState();
    const restart = await svc.restart();

    expect(state).toMatchObject({
      status: 'degraded',
      runtimeManaged: false,
      runtimeSource: 'global-cli',
      runtimePath: '/usr/local/lib/node_modules/botmux/dist/cli.js',
    });
    expect(state.message).toContain('larkAppId');
    expect(restart.stderr).toContain('larkAppId');
    expect(run).not.toHaveBeenCalled();
  });

  it('reports running without counting dashboard as an online daemon', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      run,
      externalRuntime: globalCli(),
      fleetApps: async () => [
        { name: 'botmux-dashboard', script: '/Users/me/src/botmux/dist/dashboard.js', status: 'online' },
        { name: 'botmux', script: '/Users/me/src/botmux/dist/index-daemon.js', status: 'stopped' },
      ],
    });

    const state = await svc.getState();
    await svc.start();

    expect(state).toMatchObject({
      status: 'running',
      runtimeManaged: true,
      runtimeSource: 'global-cli',
      runtimeVersion: '2.9.0',
      runtimePath: '/Users/me/src/botmux/dist/dashboard.js',
      onlineDaemonCount: 0,
    });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: '/usr/local/bin/botmux',
      args: ['start'],
      env: expect.objectContaining({
        SESSION_DATA_DIR: '/home/.botmux/data',
      }),
    }));
    expect(run.mock.calls[0]![0].env).not.toHaveProperty('PM2_HOME');
  });

  it('keeps the discovered login shell PATH when invoking a wrapper runtime', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const shellPath = '/Users/me/.nvm/versions/node/v22.22.2/bin:/usr/bin:/bin';
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin:/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      run,
      externalRuntime: {
        ...globalCli(),
        binPath: '/home/.botmux/bin/botmux',
        pathEnv: shellPath,
      },
      fleetApps: async () => [],
    });

    await svc.start();

    const pathEntries = run.mock.calls[0]![0].env.PATH!.split(':');
    expect(pathEntries.indexOf('/Users/me/.nvm/versions/node/v22.22.2/bin')).toBeGreaterThan(-1);
    expect(pathEntries.indexOf('/Users/me/.nvm/versions/node/v22.22.2/bin')).toBeLessThan(pathEntries.indexOf('/usr/bin'));
  });

  it('gets device status through the host CLI and exposes only the public DTO', async () => {
    const run = vi.fn().mockResolvedValue({
      code: 0,
      stderr: '',
      stdout: JSON.stringify({
        schemaVersion: 1,
        enrolled: true,
        issuer: 'https://platform.example.test',
        deviceExp: 1_800_000_000_000,
        savedAt: '2026-07-22T06:00:00.000Z',
      }),
    });
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => false, readFileSync: () => '' },
      run,
      externalRuntime: globalCli(),
    });

    const status = await svc.getDeviceStatus();

    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: '/usr/local/bin/botmux',
      args: ['device', 'status', '--json'],
    }), { maxOutputBytes: 4 * 1024 });
    expect(status).toEqual({
      ok: true,
      status: {
        schemaVersion: 1,
        enrolled: true,
        issuer: 'https://platform.example.test',
        deviceExp: 1_800_000_000_000,
        savedAt: '2026-07-22T06:00:00.000Z',
      },
    });
  });

  it('returns a fixed device-status failure when no host CLI is installed', async () => {
    const run = vi.fn();
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => false, readFileSync: () => '' },
      run,
    });

    await expect(svc.getDeviceStatus()).resolves.toEqual({
      ok: false,
      reason: 'cli_unavailable',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it('kills a replacement CLI before buffering oversized device-status output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-device-status-limit-'));
    const script = join(dir, 'oversized-status');
    writeFileSync(script, '#!/usr/bin/env node\nprocess.stdout.write("x".repeat(128 * 1024));\n');
    chmodSync(script, 0o755);
    try {
      const svc = createRuntimeService({
        paths,
        appVersion: '1.0.0',
        execPath: '/usr/bin/bun',
        env: { PATH: process.env.PATH },
        fs: { existsSync: () => false, readFileSync: () => '' },
        externalRuntime: {
          ...globalCli(),
          root: dir,
          cliPath: join(dir, 'dist/cli.js'),
          binPath: script,
        },
      });

      await expect(svc.getDeviceStatus()).resolves.toEqual({
        ok: false,
        reason: 'command_failed',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports stopped when global CLI is installed and no botmux fleet app is running', async () => {
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      externalRuntime: globalCli(),
      fleetApps: async () => [],
    });

    const state = await svc.getState();

    expect(state).toMatchObject({
      status: 'stopped',
      runtimeManaged: true,
      runtimeSource: 'global-cli',
      runtimePath: '/usr/local/lib/node_modules/botmux/dist/cli.js',
    });
  });

  it('coalesces concurrent state probes so the fleet is queried once', async () => {
    let resolvePm2!: (apps: { name: string; script: string }[]) => void;
    const fleetApps = vi.fn(() => new Promise<{ name: string; script: string }[]>(resolve => {
      resolvePm2 = resolve;
    }));
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      externalRuntime: globalCli(),
      fleetApps,
    });

    const first = svc.getState();
    const second = svc.getState();
    expect(fleetApps).toHaveBeenCalledTimes(1);

    resolvePm2([
      { name: 'botmux-dashboard', script: '/usr/local/lib/node_modules/botmux/dist/dashboard.js' },
    ]);
    const [firstState, secondState] = await Promise.all([first, second]);

    expect(firstState.status).toBe('running');
    expect(firstState.runtimeManaged).toBe(true);
    expect(secondState).toEqual(firstState);
  });

  it('re-checks the global CLI version after the CLI is upgraded', async () => {
    let externalVersion = '2.9.0';
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      discoverExternalRuntime: () => globalCli(externalVersion),
    });

    const beforeUpgrade = await svc.getState();
    externalVersion = '3.0.0';
    const afterUpgrade = await svc.getState();

    // App does not maintain a bundled runtime contract anymore; the selected
    // global CLI version is the runtime version displayed and controlled.
    expect(beforeUpgrade).toMatchObject({ status: 'stopped', runtimeVersion: '2.9.0' });
    expect(afterUpgrade).toMatchObject({ status: 'stopped', runtimeVersion: '3.0.0' });
  });

  it('preserves the local dashboard fallback from the current dashboard endpoint', async () => {
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      externalRuntime: globalCli(),
      dashboardEndpoint: vi.fn().mockResolvedValue({
        ok: true,
        url: 'https://m-test.botmux.example.test/?t=platform-token',
        localUrl: 'http://10.92.89.226:7891/?t=local-token',
      }),
    });

    const result = await svc.currentDashboard();

    expect(result).toMatchObject({ code: 0, stderr: '' });
    expect(result.stdout).toBe([
      'https://m-test.botmux.example.test/?t=platform-token',
      '本地直连(平台异常时可用): http://10.92.89.226:7891/?t=local-token',
    ].join('\n'));
    expect(result.dashboardUrls).toEqual({
      url: 'https://m-test.botmux.example.test/?t=platform-token',
      localUrl: 'http://10.92.89.226:7891/?t=local-token',
    });
  });

  it('adopts a controllable CLI runtime during legacy takeover without stopping it', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      run,
      externalRuntime: globalCli(),
      fleetApps: async () => [
        { name: 'botmux-dashboard', script: '/usr/local/lib/node_modules/botmux/dist/dashboard.js' },
      ],
    });

    await expect(svc.takeover()).resolves.toMatchObject({ code: 0, stderr: '' });
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses start, stop, restart, and takeover when no CLI runtime is bound', async () => {
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: 'ok', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: { PATH: '/usr/bin' },
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      run,
    });

    await expect(svc.start()).resolves.toMatchObject({ code: 1, stderr: expect.stringContaining('Install the global botmux CLI') });
    await expect(svc.stop()).resolves.toMatchObject({ code: 1, stderr: expect.stringContaining('Install the global botmux CLI') });
    await expect(svc.restart()).resolves.toMatchObject({ code: 1, stderr: expect.stringContaining('Install the global botmux CLI') });
    await expect(svc.takeover()).resolves.toMatchObject({ code: 1, stderr: expect.stringContaining('Install the global botmux CLI') });
    expect(run).not.toHaveBeenCalled();
  });

  it('treats signal-terminated child commands as failures', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-runtime-service-'));
    const script = join(dir, 'kill-self.sh');
    writeFileSync(script, '#!/bin/sh\nkill -TERM $$\n');
    chmodSync(script, 0o755);
    try {
      const svc = createRuntimeService({
        paths,
        appVersion: '1.0.0',
        execPath: '/usr/bin/bun',
        env: {},
        fs: { existsSync: () => true, readFileSync: () => configuredBots },
        externalRuntime: {
          ...globalCli(),
          root: dir,
          cliPath: join(dir, 'dist/cli.js'),
          binPath: script,
        },
      });

      const result = await svc.start();
      expect(result.code).not.toBe(0);
      expect(result.signal).toBe('SIGTERM');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('times out runtime actions so renderer controls are not left pending forever', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-runtime-timeout-'));
    const script = join(dir, 'hang.sh');
    writeFileSync(script, '#!/bin/sh\nsleep 5\n');
    chmodSync(script, 0o755);
    try {
      const svc = createRuntimeService({
        paths,
        appVersion: '1.0.0',
        execPath: '/usr/bin/bun',
        env: {},
        fs: { existsSync: () => true, readFileSync: () => configuredBots },
        commandTimeoutMs: 25,
        externalRuntime: {
          ...globalCli(),
          root: dir,
          cliPath: join(dir, 'dist/cli.js'),
          binPath: script,
        },
      });

      const result = await svc.start();

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('timed out');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports degraded instead of stopped when fleet discovery fails', async () => {
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => true, readFileSync: () => configuredBots },
      externalRuntime: globalCli(),
      fleetApps: async () => {
        throw new Error('Invalid fleet state');
      },
    });

    const state = await svc.getState();

    expect(state).toMatchObject({
      status: 'degraded',
      runtimeSource: 'global-cli',
      runtimeManaged: false,
    });
    expect(state.message).toContain('Invalid fleet state');
  });

  it('reports running with botCount=0 when bundled 0-bot dashboard is live, and starts with --allow-empty + 127.0.0.1 when idle', async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: 'ok', stderr: '' }));
    let apps: Array<{ name: string; status: string; script?: string }> = [];
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: {
        BOTMUX_SESSION_ID: 'inherited-session-id',
        BOTMUX_DASHBOARD_HOST: '0.0.0.0',
      },
      fs: { existsSync: () => false, readFileSync: () => '' },
      bundledRuntime: bundledRuntime(),
      run,
      fleetApps: async () => apps,
    });

    const idle = await svc.getState();
    expect(idle).toMatchObject({
      status: 'not_configured',
      runtimeSource: 'bundled',
      runtimeManaged: true,
      botCount: 0,
      onlineDaemonCount: 0,
    });

    await svc.start();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: bundledRuntime().nodePath,
      args: [bundledRuntime().cliPath, 'start', '--allow-empty'],
      env: expect.objectContaining({
        BOTMUX_DASHBOARD_HOST: '127.0.0.1',
      }),
    }));
    const startEnv = run.mock.calls[0]?.[0]?.env as Record<string, string | undefined>;
    expect(startEnv.BOTMUX_SESSION_ID).toBeUndefined();

    apps = [{
      name: 'botmux-dashboard',
      status: 'online',
      script: '/Applications/Botmux.app/Contents/Resources/runtime/dist/index-supervisor.js',
    }];
    const live = await svc.getState();
    expect(live).toMatchObject({
      status: 'running',
      runtimeSource: 'bundled',
      runtimeManaged: true,
      botCount: 0,
      onlineDaemonCount: 0,
    });

    await svc.stopIfEmpty({ supervisorPid: 4321, timeoutMs: 3_000 });
    expect(run).toHaveBeenLastCalledWith(
      expect.objectContaining({
        args: [bundledRuntime().cliPath, 'stop', '--if-empty', '--supervisor-pid', '4321'],
      }),
      { timeoutMs: 3_000 },
    );
  });

  it('accepts local apiOnly bots without larkAppSecret instead of flipping to degraded', async () => {
    const localBotJson = JSON.stringify([
      { larkAppId: 'local_mybot', apiOnly: true, localIdentity: true, cliId: 'claude-code' },
    ]);
    const svc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => true, readFileSync: () => localBotJson },
      bundledRuntime: bundledRuntime(),
      fleetApps: async () => [],
    });

    const state = await svc.getState();
    expect(state).toMatchObject({
      status: 'stopped',
      runtimeSource: 'bundled',
      runtimeManaged: true,
      botCount: 1,
      onlineDaemonCount: 0,
    });
  });

  it('never sends --allow-empty to external fleetOwner CLIs and tags explicit degradedReason values', async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: 'ok', stderr: '' }));
    const owner = globalCli({ version: '3.40.0' });
    const svc = createRuntimeService({
      paths,
      appVersion: '3.60.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => false, readFileSync: () => '' },
      bundledRuntime: bundledRuntime(),
      fleetOwner: () => owner,
      run,
      fleetApps: async () => [{ name: 'botmux-dashboard', status: 'online', script: owner.cliPath }],
    });

    await svc.restart();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({
      command: owner.binPath,
      args: ['restart'],
    }));
    const env = run.mock.calls[0]?.[0]?.env as Record<string, string | undefined>;
    expect(env.BOTMUX_DASHBOARD_HOST).toBeUndefined();

    const invalidSvc = createRuntimeService({
      paths,
      appVersion: '3.60.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => true, readFileSync: () => '{bad' },
      bundledRuntime: bundledRuntime(),
    });
    expect((await invalidSvc.getState()).degradedReason).toBe('invalid_bots_json');

    const fleetErrSvc = createRuntimeService({
      paths,
      appVersion: '3.60.0',
      execPath: '/usr/bin/bun',
      env: {},
      fs: { existsSync: () => false, readFileSync: () => '' },
      bundledRuntime: bundledRuntime(),
      fleetApps: async () => { throw new Error('Invalid fleet state'); },
    });
    expect((await fleetErrSvc.getState()).degradedReason).toBe('fleet_discovery');
  });

  it('settles promptly with the real exit status when a grandchild inherits open stdout/stderr pipes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-runtime-pipe-leak-'));
    const pidFile = join(dir, 'grandchild.pid');
    const okScript = join(dir, 'spawn-and-exit-ok');
    const failScript = join(dir, 'spawn-and-exit-fail');
    const grandchildPids: number[] = [];

    const makeHolderScript = (exitCode: number, outputStream: 'stdout' | 'stderr', outputText: string) => [
      '#!/usr/bin/env node',
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      `const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {`,
      "  detached: true,",
      "  stdio: ['ignore', 1, 2],",
      '});',
      `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
      'child.unref();',
      `process.${outputStream}.write(${JSON.stringify(outputText)});`,
      `process.exit(${exitCode});`,
      '',
    ].join('\n');

    writeFileSync(okScript, makeHolderScript(0, 'stdout', 'started-before-grandchild-hold\n'));
    chmodSync(okScript, 0o755);
    writeFileSync(failScript, makeHolderScript(7, 'stderr', 'cli-failed-before-grandchild-hold\n'));
    chmodSync(failScript, 0o755);

    const recordGrandchildPid = () => {
      try {
        const raw = readFileSync(pidFile, 'utf-8').trim();
        const pid = Number(raw);
        if (Number.isSafeInteger(pid) && pid > 0) grandchildPids.push(pid);
      } catch { /* ignore */ }
    };

    try {
      const okSvc = createRuntimeService({
        paths,
        appVersion: '1.0.0',
        execPath: process.execPath,
        env: { PATH: process.env.PATH },
        fs: { existsSync: () => true, readFileSync: () => configuredBots },
        commandTimeoutMs: 5_000,
        postExitCloseTimeoutMs: 60,
        externalRuntime: {
          ...globalCli(),
          root: dir,
          cliPath: join(dir, 'dist/cli.js'),
          binPath: okScript,
        },
      });

      const startedAt = Date.now();
      const okResult = await okSvc.start();
      const elapsedMs = Date.now() - startedAt;
      recordGrandchildPid();

      expect(okResult).toMatchObject({
        code: 0,
        signal: null,
        stderr: '',
      });
      expect(okResult.stdout).toContain('started-before-grandchild-hold');
      expect(elapsedMs).toBeLessThan(2_500);

      const failSvc = createRuntimeService({
        paths,
        appVersion: '1.0.0',
        execPath: process.execPath,
        env: { PATH: process.env.PATH },
        fs: { existsSync: () => true, readFileSync: () => configuredBots },
        commandTimeoutMs: 5_000,
        postExitCloseTimeoutMs: 60,
        externalRuntime: {
          ...globalCli(),
          root: dir,
          cliPath: join(dir, 'dist/cli.js'),
          binPath: failScript,
        },
      });

      const failStartedAt = Date.now();
      const failResult = await failSvc.start();
      const failElapsedMs = Date.now() - failStartedAt;
      recordGrandchildPid();

      expect(failResult).toMatchObject({
        code: 7,
        signal: null,
      });
      expect(failResult.stderr).toContain('cli-failed-before-grandchild-hold');
      expect(failResult.stderr).not.toContain('timed out');
      expect(failElapsedMs).toBeLessThan(2_500);
    } finally {
      for (const pid of grandchildPids) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forwards AbortSignal through stopIfEmpty and aborts a running stop subprocess', async () => {
    const runSpy = vi.fn(async () => ({ code: 0, stdout: 'ok', stderr: '' }));
    const controller = new AbortController();
    const spySvc = createRuntimeService({
      paths,
      appVersion: '1.0.0',
      execPath: process.execPath,
      env: {},
      fs: { existsSync: () => false, readFileSync: () => '' },
      bundledRuntime: bundledRuntime(),
      run: runSpy,
    });

    await spySvc.stopIfEmpty({ supervisorPid: 4321, timeoutMs: 3_000, signal: controller.signal });
    expect(runSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        args: [bundledRuntime().cliPath, 'stop', '--if-empty', '--supervisor-pid', '4321'],
      }),
      { timeoutMs: 3_000, signal: controller.signal },
    );

    const dir = mkdtempSync(join(tmpdir(), 'botmux-stop-if-empty-abort-'));
    const hangScript = join(dir, 'hang-stop.sh');
    writeFileSync(hangScript, '#!/bin/sh\nsleep 10\n');
    chmodSync(hangScript, 0o755);
    try {
      const realSvc = createRuntimeService({
        paths,
        appVersion: '1.0.0',
        execPath: process.execPath,
        env: {},
        fs: { existsSync: () => false, readFileSync: () => '' },
        externalRuntime: {
          ...globalCli(),
          root: dir,
          cliPath: join(dir, 'dist/cli.js'),
          binPath: hangScript,
        },
      });

      const liveAbort = new AbortController();
      const abortTimer = setTimeout(() => liveAbort.abort(), 40);
      const startedAt = Date.now();
      const result = await realSvc.stopIfEmpty({
        supervisorPid: 4321,
        timeoutMs: 5_000,
        signal: liveAbort.signal,
      });
      clearTimeout(abortTimer);

      expect(result).toMatchObject({
        code: 1,
        stderr: 'Command aborted',
      });
      expect(Date.now() - startedAt).toBeLessThan(2_500);

      const preAborted = new AbortController();
      preAborted.abort();
      const immediate = await realSvc.stopIfEmpty({
        supervisorPid: 4321,
        timeoutMs: 5_000,
        signal: preAborted.signal,
      });
      expect(immediate).toMatchObject({
        code: 1,
        stderr: 'Command aborted',
        signal: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
