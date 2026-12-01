import {
  chmodSync,
  mkdirSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElectronFleetOwner } from '../../src/desktop/main/fleet-owner-wiring.js';
import { listFleetApps } from '../../src/desktop/main/fleet-apps.js';
import { createRuntimeService, type BundledRuntimeCandidate } from '../../src/desktop/main/runtime-service.js';

const configuredBots = '[{"larkAppId":"cli_x","larkAppSecret":"s3cret"}]';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-fleet-owner-wiring-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function homeDir(): string {
  const home = join(dir, '.botmux');
  mkdirSync(home, { recursive: true });
  return home;
}

interface FleetRecordOverrides {
  supervisorPid?: number;
  supervisorEntry?: string | null;
  supervisorCommand?: string | null;
  procs?: unknown[];
}

function writeFleetState(home: string, overrides: FleetRecordOverrides = {}): void {
  const record = {
    supervisorPid: process.pid,
    supervisorStartedAt: '2026-12-01T08:05:35.207Z',
    supervisorEntry: null as string | null,
    supervisorCommand: null as string | null,
    procs: [
      { name: 'botmux-0', appId: 'cli_x', pid: process.pid, generation: 2, status: 'online', restarts: 0, lastExitCode: null },
      { name: 'botmux-dashboard', appId: '', pid: process.pid, status: 'online', restarts: 0, lastExitCode: null },
    ],
    ...overrides,
  };
  writeFileSync(join(home, 'fleet-state.json'), JSON.stringify(record));
}

/** A stand-in for the install.sh standalone compiled binary: a tiny executable
 *  that answers `--version` the way the real Mach-O bun binary does. */
function makeCompiledOwner(home: string, version = '3.59.18'): string {
  const binDir = join(home, 'bin');
  mkdirSync(binDir, { recursive: true });
  const bin = join(binDir, 'botmux');
  writeFileSync(bin, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then',
    `  printf '%s\\n' "${version}"`,
    'fi',
  ].join('\n') + '\n');
  chmodSync(bin, 0o755);
  return bin;
}

function bundledCandidate(cliPath: string): BundledRuntimeCandidate {
  return {
    kind: 'bundled',
    root: join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime'),
    cliPath,
    nodePath: join(dir, 'Botmux.app', 'Contents', 'Resources', 'node', 'darwin-arm64', 'bin', 'node'),
    version: '3.59.39',
    runtimeSource: 'bundled',
  };
}

describe('Electron fleet owner wiring — the macOS "other botmux install" dead end', () => {
  it('recognizes the install.sh standalone-binary fleet, follows it, and routes actions to it', async () => {
    const home = homeDir();
    // Exact layout of a curl|sh install: ~/.botmux/bin/botmux is a compiled
    // binary and fleet-state.json records it as supervisorEntry.
    const ownerBin = makeCompiledOwner(home, '3.59.18');
    writeFleetState(home, {
      supervisorEntry: ownerBin,
      supervisorCommand: `${ownerBin} __supervisor`,
    });
    writeFileSync(join(home, 'bots.json'), configuredBots);

    const bundledCli = join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime', 'dist', 'cli.js');
    const fleetOwner = createElectronFleetOwner({
      botmuxHome: home,
      bundledExecPath: bundledCli,
      bundledRoot: join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime'),
      // The real shell-PATH probe spawns login shells; the composition
      // behavior under test does not depend on it.
      pathEnv: () => undefined,
    });

    // The resolver reconstructs the compiled-binary owner, probing its version
    // through the real `<binary> --version` path.
    const owner = fleetOwner();
    expect(owner).toMatchObject({
      kind: 'external',
      root: join(home, 'bin'),
      cliPath: ownerBin,
      binPath: ownerBin,
      runtimeSource: 'global-cli',
      version: '3.59.18',
    });
    expect(owner?.interpreterPath).toBeUndefined();

    const paths = { botmuxHome: home, dataDir: join(home, 'data'), logsDir: join(home, 'logs') };
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '3.59.39',
      execPath: process.execPath,
      env: {},
      fs: { existsSync, readFileSync: (path: string, encoding: BufferEncoding) => readFileSync(path, encoding) },
      bundledRuntime: bundledCandidate(bundledCli),
      run,
      fleetApps: () => listFleetApps(paths),
      fleetOwner,
    });

    const state = await svc.getState();
    // Before the fix this was status 'degraded' with the
    // 「检测到由其他 botmux 安装启动的运行时」 message and disabled controls.
    expect(state).toMatchObject({
      status: 'running',
      runtimeManaged: true,
      runtimeSource: 'global-cli',
      runtimePath: ownerBin,
      runtimeVersion: '3.59.18',
      botCount: 1,
      onlineDaemonCount: 1,
      attentionCount: 0,
    });
    // The follow branch populates a user-visible status message; its exact
    // wording is not pinned here (the runtime messages are hardcoded Chinese
    // pending a messageKey refactor).
    expect(state.message).toBeTruthy();

    await svc.restart();
    expect(run.mock.calls[0]?.[0]).toMatchObject({ command: ownerBin, args: ['restart'] });
    // The external command builder repairs PATH with the owner bin directory.
    const restartCommand = run.mock.calls[0]?.[0] as { env: { PATH: string } };
    expect(restartCommand.env.PATH.split(':')[0]).toBe(join(home, 'bin'));

    await svc.stop();
    expect(run.mock.calls[1]?.[0]).toMatchObject({ command: ownerBin, args: ['stop'] });
  });

  it('attaches the repaired shell PATH to the resolved owner', () => {
    const home = homeDir();
    const ownerBin = makeCompiledOwner(home, '3.59.18');
    writeFleetState(home, { supervisorEntry: ownerBin, supervisorCommand: `${ownerBin} __supervisor` });
    const resolve = createElectronFleetOwner({
      botmuxHome: home,
      bundledExecPath: join(dir, 'app', 'cli.js'),
      bundledRoot: join(dir, 'app'),
      pidAlive: () => true,
      pathEnv: () => '/custom/shell/path',
    });

    expect(resolve()).toMatchObject({ binPath: ownerBin, pathEnv: '/custom/shell/path' });
  });

  it('reconstructs a Node/npm-layout external install with interpreter and dist/cli.js', () => {
    const home = homeDir();
    const root = join(dir, 'global', 'botmux');
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'botmux', version: '3.54.1' }));
    writeFileSync(join(root, 'dist', 'cli.js'), '');
    const entry = join(root, 'dist', 'index-supervisor.js');
    writeFileSync(entry, '');
    const interpreter = join(dir, 'bun');
    writeFileSync(interpreter, '');
    writeFleetState(home, {
      supervisorEntry: entry,
      supervisorCommand: `${interpreter} --enable-source-maps ${entry}`,
      procs: [{ name: 'botmux-0', appId: 'cli_x', pid: process.pid, status: 'online' }],
    });

    const resolve = createElectronFleetOwner({
      botmuxHome: home,
      bundledExecPath: join(dir, 'app', 'cli.js'),
      bundledRoot: join(dir, 'app'),
      pidAlive: () => true,
      pathEnv: () => '/shell/path',
    });

    expect(resolve()).toMatchObject({
      kind: 'external',
      root,
      cliPath: join(root, 'dist', 'cli.js'),
      binPath: join(root, 'dist', 'cli.js'),
      interpreterPath: interpreter,
      version: '3.54.1',
      pathEnv: '/shell/path',
    });
  });

  it('returns null for absent record, dead supervisor, missing entry, or corrupt record', () => {
    const emptyHome = homeDir();
    const resolveEmpty = createElectronFleetOwner({
      botmuxHome: emptyHome,
      bundledExecPath: join(dir, 'app', 'cli.js'),
      bundledRoot: join(dir, 'app'),
      pidAlive: () => true,
      pathEnv: () => undefined,
    });
    expect(resolveEmpty()).toBeNull();

    const deadHome = homeDir();
    const deadBin = makeCompiledOwner(deadHome);
    writeFleetState(deadHome, { supervisorPid: 424_242, supervisorEntry: deadBin });
    const resolveDead = createElectronFleetOwner({
      botmuxHome: deadHome,
      bundledExecPath: join(dir, 'app', 'cli.js'),
      bundledRoot: join(dir, 'app'),
      pidAlive: () => false,
      pathEnv: () => undefined,
    });
    expect(resolveDead()).toBeNull();

    const goneHome = homeDir();
    const goneEntry = join(dir, 'gone', 'botmux');
    writeFleetState(goneHome, { supervisorEntry: goneEntry, supervisorCommand: `${goneEntry} __supervisor` });
    const resolveGone = createElectronFleetOwner({
      botmuxHome: goneHome,
      bundledExecPath: join(dir, 'app', 'cli.js'),
      bundledRoot: join(dir, 'app'),
      pidAlive: () => true,
      pathEnv: () => undefined,
    });
    expect(resolveGone()).toBeNull();

    const corruptHome = homeDir();
    writeFileSync(join(corruptHome, 'fleet-state.json'), '{not valid json');
    const resolveCorrupt = createElectronFleetOwner({
      botmuxHome: corruptHome,
      bundledExecPath: join(dir, 'app', 'cli.js'),
      bundledRoot: join(dir, 'app'),
      pidAlive: () => true,
      pathEnv: () => undefined,
    });
    expect(() => resolveCorrupt()).not.toThrow();
    expect(resolveCorrupt()).toBeNull();
  });

  it('returns null when the live fleet entry is exactly the bundled cli anchor', () => {
    const home = homeDir();
    const bundledRoot = join(dir, 'app', 'runtime');
    const bundledCli = join(bundledRoot, 'dist', 'cli.js');
    mkdirSync(join(bundledRoot, 'dist'), { recursive: true });
    writeFileSync(bundledCli, '');
    writeFleetState(home, {
      supervisorEntry: bundledCli,
      supervisorCommand: `${bundledCli} __supervisor`,
      procs: [{ name: 'botmux-0', appId: 'cli_x', pid: process.pid, status: 'online' }],
    });

    const resolve = createElectronFleetOwner({
      botmuxHome: home,
      bundledExecPath: bundledCli,
      bundledRoot,
      pidAlive: () => true,
      pathEnv: () => undefined,
    });
    expect(resolve()).toBeNull();
  });

  it('recognizes the real Electron bundled node+dist layout as app-owned (supervisor entry is dist/index-supervisor.js)', () => {
    // Production shape from electron-builder.yml + prepare-desktop-runtime:
    // Resources/runtime/dist/cli.js is the CLI anchor, but the supervisor
    // records process.argv[1] = Resources/runtime/dist/index-supervisor.js.
    // The classifier's exact-anchor app check misses this pair; the
    // bundledRoot containment guard must still resolve the owner to null.
    const home = homeDir();
    const bundledRoot = join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime');
    const bundledCli = join(bundledRoot, 'dist', 'cli.js');
    const supervisorEntry = join(bundledRoot, 'dist', 'index-supervisor.js');
    const bundledNode = join(dir, 'Botmux.app', 'Contents', 'Resources', 'node', 'darwin-arm64', 'bin', 'node');
    mkdirSync(join(bundledRoot, 'dist'), { recursive: true });
    mkdirSync(dirname(bundledNode), { recursive: true });
    writeFileSync(bundledCli, '');
    writeFileSync(supervisorEntry, '');
    writeFileSync(bundledNode, '');
    writeFleetState(home, {
      supervisorEntry,
      supervisorCommand: `${bundledNode} --enable-source-maps ${supervisorEntry}`,
      procs: [{ name: 'botmux-0', appId: 'cli_x', pid: process.pid, status: 'online' }],
    });

    const resolve = createElectronFleetOwner({
      botmuxHome: home,
      bundledExecPath: bundledCli,
      bundledRoot,
      pidAlive: () => true,
      pathEnv: () => undefined,
    });
    expect(resolve()).toBeNull();
  });

  it('keeps an app-owned 0-bot fleet on the bundled action path: restart gets --allow-empty and loopback env', async () => {
    // Regression: without the bundledRoot guard the wiring reconstructed
    // the app's own node+dist runtime as an "external" owner, so restart went
    // through buildExternalBotmuxCommand with bare `restart` (no
    // --allow-empty → CLI refuses a missing config during onboarding) and lost
    // the loopback pin and the bundled node directory in PATH.
    const home = homeDir();
    const bundledRoot = join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime');
    const bundledCli = join(bundledRoot, 'dist', 'cli.js');
    const supervisorEntry = join(bundledRoot, 'dist', 'index-supervisor.js');
    const bundledNode = join(dir, 'Botmux.app', 'Contents', 'Resources', 'node', 'darwin-arm64', 'bin', 'node');
    mkdirSync(join(bundledRoot, 'dist'), { recursive: true });
    mkdirSync(dirname(bundledNode), { recursive: true });
    writeFileSync(bundledCli, '');
    writeFileSync(supervisorEntry, '');
    writeFileSync(bundledNode, '');
    writeFleetState(home, {
      supervisorEntry,
      supervisorCommand: `${bundledNode} ${supervisorEntry}`,
      procs: [{ name: 'botmux-dashboard', appId: '', pid: process.pid, status: 'online' }],
    });
    // 0 configured bots — the onboarding state where --allow-empty matters.
    writeFileSync(join(home, 'bots.json'), '[]');

    const fleetOwner = createElectronFleetOwner({
      botmuxHome: home,
      bundledExecPath: bundledCli,
      bundledRoot,
      pidAlive: () => true,
      pathEnv: () => undefined,
    });

    const paths = { botmuxHome: home, dataDir: join(home, 'data'), logsDir: join(home, 'logs') };
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const svc = createRuntimeService({
      paths,
      appVersion: '3.59.39',
      execPath: process.execPath,
      env: { PATH: '/usr/bin:/bin', BOTMUX_DASHBOARD_HOST: '0.0.0.0' },
      fs: { existsSync, readFileSync: (path: string, encoding: BufferEncoding) => readFileSync(path, encoding) },
      bundledRuntime: bundledCandidate(bundledCli),
      run,
      fleetApps: () => listFleetApps(paths),
      fleetOwner,
    });

    const state = await svc.getState();
    expect(state).toMatchObject({ status: 'running', runtimeManaged: true, runtimeSource: 'bundled' });

    await svc.restart();
    const cmd = run.mock.calls[0]?.[0] as {
      command: string;
      args: string[];
      env: { PATH: string; BOTMUX_DASHBOARD_HOST?: string };
    };
    expect(cmd.command).toBe(bundledNode);
    expect(cmd.args).toEqual([bundledCli, 'restart', '--allow-empty']);
    expect(cmd.env.BOTMUX_DASHBOARD_HOST).toBe('127.0.0.1');
    expect(cmd.env.PATH.split(':')).toContain(dirname(bundledNode));
  });

  it('does not confuse a sibling runtime directory with the bundled root', () => {
    const home = homeDir();
    const bundledRoot = join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime');
    // A different install whose root merely shares the `runtime` name prefix.
    const siblingRoot = join(dir, 'Botmux.app', 'Contents', 'Resources', 'runtime-old');
    const siblingBin = join(siblingRoot, 'bin', 'botmux');
    mkdirSync(dirname(siblingBin), { recursive: true });
    writeFileSync(siblingBin, '#!/bin/sh\n');
    chmodSync(siblingBin, 0o755);
    writeFleetState(home, {
      supervisorEntry: siblingBin,
      supervisorCommand: `${siblingBin} __supervisor`,
    });

    const resolve = createElectronFleetOwner({
      botmuxHome: home,
      bundledExecPath: join(bundledRoot, 'dist', 'cli.js'),
      bundledRoot,
      pidAlive: () => true,
      pathEnv: () => undefined,
    });
    expect(resolve()).toMatchObject({ kind: 'external', binPath: siblingBin });
  });

  it('canonicalizes symlinked bundled roots so an app-owned fleet via an alias stays on the bundled path', async () => {
    // Production shape when the app bundle is reached through a symlink:
    // process.resourcesPath (hence bundledRoot/bundledExecPath) carries the
    // alias path, while the supervisor record holds the realpath'd entry under
    // the resolved Resources directory. Raw string containment misses the pair
    // and would route the app's own node+dist runtime as an external owner,
    // losing --allow-empty / loopback pinning on the 0-bot restart path.
    const home = homeDir();
    const realResources = join(dir, 'Real.app', 'Contents', 'Resources');
    const realRuntime = join(realResources, 'runtime');
    const realCli = join(realRuntime, 'dist', 'cli.js');
    const supervisorEntry = join(realRuntime, 'dist', 'index-supervisor.js');
    const realNode = join(realResources, 'node', 'darwin-arm64', 'bin', 'node');
    mkdirSync(join(realRuntime, 'dist'), { recursive: true });
    mkdirSync(dirname(realNode), { recursive: true });
    writeFileSync(realCli, '');
    writeFileSync(supervisorEntry, '');
    writeFileSync(realNode, '');

    const aliasContents = join(dir, 'Alias.app', 'Contents');
    mkdirSync(aliasContents, { recursive: true });
    const aliasResources = join(aliasContents, 'Resources');
    symlinkSync(realResources, aliasResources);
    const aliasRuntime = join(aliasResources, 'runtime');
    const aliasCli = join(aliasRuntime, 'dist', 'cli.js');
    const aliasNode = join(aliasResources, 'node', 'darwin-arm64', 'bin', 'node');

    writeFleetState(home, {
      supervisorEntry,
      supervisorCommand: `${realNode} --enable-source-maps ${supervisorEntry}`,
      procs: [
        { name: 'botmux-dashboard', appId: '', pid: process.pid, status: 'online', restarts: 0, lastExitCode: null },
      ],
    });
    // 0 configured bots — the onboarding state where --allow-empty matters.
    writeFileSync(join(home, 'bots.json'), '[]');

    const fleetOwner = createElectronFleetOwner({
      botmuxHome: home,
      bundledExecPath: aliasCli,
      bundledRoot: aliasRuntime,
      pidAlive: () => true,
      pathEnv: () => undefined,
    });
    expect(fleetOwner()).toBeNull();

    const paths = { botmuxHome: home, dataDir: join(home, 'data'), logsDir: join(home, 'logs') };
    const run = vi.fn().mockResolvedValue({ code: 0, stdout: '', stderr: '' });
    const bundled: BundledRuntimeCandidate = {
      kind: 'bundled',
      root: aliasRuntime,
      cliPath: aliasCli,
      nodePath: aliasNode,
      version: '3.59.39',
      runtimeSource: 'bundled',
    };
    const svc = createRuntimeService({
      paths,
      appVersion: '3.59.39',
      execPath: process.execPath,
      env: { PATH: '/usr/bin:/bin', BOTMUX_DASHBOARD_HOST: '0.0.0.0' },
      fs: { existsSync, readFileSync: (path: string, encoding: BufferEncoding) => readFileSync(path, encoding) },
      bundledRuntime: bundled,
      run,
      fleetApps: () => listFleetApps(paths),
      fleetOwner,
    });

    const state = await svc.getState();
    expect(state).toMatchObject({ status: 'running', runtimeManaged: true, runtimeSource: 'bundled' });

    await svc.restart();
    const cmd = run.mock.calls[0]?.[0] as {
      command: string;
      args: string[];
      env: { PATH: string; BOTMUX_DASHBOARD_HOST?: string };
    };
    expect(cmd.command).toBe(aliasNode);
    expect(cmd.args).toEqual([aliasCli, 'restart', '--allow-empty']);
    expect(cmd.env.BOTMUX_DASHBOARD_HOST).toBe('127.0.0.1');
    expect(cmd.env.PATH.split(':')).toContain(dirname(aliasNode));
  });
});
