import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { probeHostCredentialIsolationMechanism } from '../src/adapters/backend/sandbox.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { ensureGatewayEntry } from '../src/core/plugins/mcp/gateway-installer.js';
import {
  readSessionMcpRuntimeManifest,
  refreshSessionMcpRuntimeManifest,
} from '../src/core/plugins/mcp/session-runtime.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { lastJsonLine, privateMountNsAvailable, runInPrivateMountNs } from './helpers/private-mount-ns.js';
import { killProcessTree } from './helpers/process-tree.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';

const sandboxRuntime = (() => {
  if (process.platform !== 'linux') return false;
  const probe = probeHostCredentialIsolationMechanism();
  return probe.supported && probe.mechanism === 'bwrap';
})();
const privateNsRuntime = privateMountNsAvailable();

const children: ChildProcess[] = [];
// Direct fake runners only: a process.pid captured inside bwrap --unshare-pid
// belongs to the sandbox PID namespace, not this test runner's namespace.
const fakePids = new Set<number>();
const roots: string[] = [];
const sandboxRoots: string[] = [];
const scratchBases: string[] = [];
const sleep = (ms: number) => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

function installTestMcpPlugin(root: string, daemonHome: string, pluginId: string): void {
  const source = join(root, `plugin-source-${pluginId}`);
  mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
  writeFileSync(join(source, 'package.json'), JSON.stringify({
    name: `@botmux-ai/plugin-${pluginId}`,
    version: '0.1.0',
    type: 'module',
    keywords: ['botmux-plugin'],
    botmux: { schemaVersion: 1, id: pluginId },
  }));
  writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
    transport: 'stdio',
    command: [process.execPath, resolve('test/fixtures/plugin-mcp-server.mjs'), 'alpha'],
  }));
  installLocalPlugin(source);
  mkdirSync(join(daemonHome, '.botmux'), { recursive: true });
  writeFileSync(join(daemonHome, '.botmux', 'config.json'), JSON.stringify({
    plugins: [pluginId],
    mcpGatewayMaxToolTimeoutMs: 750_000,
  }));
}

function seedHostQoder(dir: string, settings: Record<string, unknown>): void {
  mkdirSync(join(dir, '.auth'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, '.auth', 'user'), 'HOST_QODER_AUTH', { mode: 0o600 });
  writeFileSync(join(dir, '.auth', 'machine_id'), '11111111-2222-4333-8444-555555555555', { mode: 0o600 });
  writeFileSync(join(dir, 'settings.json'), `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
}

afterEach(async () => {
  for (const child of children.splice(0)) await killProcessTree(child);
  for (const pid of fakePids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
  }
  fakePids.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const root of sandboxRoots.splice(0)) rmSandboxScratch(root);
  for (const base of scratchBases.splice(0)) rmSync(base, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('worker Qoder CLI MCP Gateway launch wiring', () => {
  it.each([
    { name: 'relocated QODER_CONFIG_DIR (absent manifest)', mode: 'qoder-config-dir', preseedEmpty: false },
    { name: 'relocated QODER_CONFIG_DIR (empty manifest)', mode: 'qoder-config-dir', preseedEmpty: true },
    { name: 'relocated HOME (absent manifest)', mode: 'home', preseedEmpty: false },
  ] as const)('installs settings.json and injects gateway env before runner launch: $name', async ({ mode, preseedEmpty }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-qoder-gateway-'));
    roots.push(root);
    const daemonHome = join(root, 'daemon-home');
    const relocatedHome = join(root, 'relocated-home');
    const relocatedQoderDir = join(root, 'relocated-qoder-dir');
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    const sessionId = `qoder-gw-${mode}-${preseedEmpty ? 'empty' : 'absent'}`;
    const pluginId = 'plugin-a';
    for (const dir of [daemonHome, relocatedHome, relocatedQoderDir, dataDir, workDir]) {
      mkdirSync(dir, { recursive: true });
    }
    vi.stubEnv('HOME', daemonHome);
    vi.stubEnv('QODER_CONFIG_DIR', '');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_SESSION_ID', sessionId);
    vi.stubEnv('BOTMUX_BIN_PATH', join(daemonHome, '.botmux', 'bin', 'botmux'));

    installTestMcpPlugin(root, daemonHome, pluginId);
    if (preseedEmpty) refreshSessionMcpRuntimeManifest({ sessionId, pluginIds: [], dataDir });

    const expectedConfig = mode === 'qoder-config-dir'
      ? join(relocatedQoderDir, 'settings.json')
      : join(relocatedHome, '.qoder', 'settings.json');
    const launchRecord = join(root, 'runner-launch.json');
    const fakeRunner = join(root, 'fake-qoder-runner.mjs');
    writeFileSync(fakeRunner, `
import { existsSync, renameSync, writeFileSync } from 'node:fs';
const outputPath = ${JSON.stringify(launchRecord)};
const outputTmp = outputPath + '.tmp-' + process.pid;
writeFileSync(outputTmp, JSON.stringify({
  pid: process.pid,
  home: process.env.HOME,
  qoderConfigDir: process.env.QODER_CONFIG_DIR ?? null,
  argv: process.argv.slice(2),
  gatewaySocketPresent: !!process.env.BOTMUX_MCP_GATEWAY_SOCKET,
  gatewayRequired: process.env.BOTMUX_MCP_GATEWAY_REQUIRED ?? null,
  installEntry: process.env.BOTMUX_MCP_GATEWAY_INSTALL_ENTRY ?? null,
  configExists: existsSync(${JSON.stringify(expectedConfig)}),
}));
renameSync(outputTmp, outputPath);
process.stdout.write('Qoder CLI runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    expect(ensureGatewayEntry(createQodercliAdapter('/bin/true')).state).toBe('installed');

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: daemonHome,
        QODER_CONFIG_DIR: '',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TIME_SCALE: '0.05',
        BOTMUX_BIN_PATH: join(daemonHome, '.botmux', 'bin', 'botmux'),
        BOTMUX_TEST_QODER_RUNNER_PATH: fakeRunner,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(worker);
    worker.on('message', raw => messages.push(raw as WorkerToDaemon));
    worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
    worker.stderr?.on('data', chunk => logs.push(chunk.toString()));
    worker.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'qodercli',
      cliPathOverride: '/bin/true',
      backendType: 'tmux',
      pluginBindings: [pluginId],
      env: mode === 'qoder-config-dir' ? { QODER_CONFIG_DIR: relocatedQoderDir } : { HOME: relocatedHome },
      sandbox: false,
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const deadline = Date.now() + 30_000;
    while ((!existsSync(launchRecord) || !readSessionMcpRuntimeManifest(sessionId, dataDir)?.entries.length)
      && Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error(`worker exited before runner launch\n${logs.join('')}`);
      }
      await sleep(50);
    }
    if (!existsSync(launchRecord)) {
      throw new Error(`runner did not launch\n${logs.join('')}\n${JSON.stringify(messages.filter(m => m.type === 'error'))}`);
    }

    const launch = JSON.parse(readFileSync(launchRecord, 'utf8'));
    fakePids.add(launch.pid);
    expect(readSessionMcpRuntimeManifest(sessionId, dataDir)?.entries).toHaveLength(1);
    expect(launch.gatewaySocketPresent).toBe(true);
    expect(launch.gatewayRequired).toBe('1');
    expect(JSON.parse(launch.installEntry)).toMatchObject({
      command: join(daemonHome, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
    });
    // Captured at runner entry: settings.json must already exist before Qoder launches.
    expect(launch.configExists).toBe(true);
    const installed = JSON.parse(readFileSync(expectedConfig, 'utf8'));
    expect(installed.mcpServers.botmux.command).toBe(join(daemonHome, '.botmux', 'bin', 'botmux'));
    expect(installed.mcpServers.botmux.args).toEqual(['mcp', 'serve']);
    expect(installed.mcpServers.botmux.timeout).toBe(750_000);
  }, 60_000);

  it.each([false, true])('omits gateway env and reconciles relocated settings.json when no plugin MCP entries are enabled (stale gateway preseeded: %s)', async (preseedOwned) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-qoder-nogw-'));
    roots.push(root);
    const daemonHome = join(root, 'daemon-home');
    const relocatedQoderDir = join(root, 'relocated-qoder-dir');
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    const sessionId = `qoder-no-plugin-mcp-${preseedOwned ? 'stale' : 'empty'}`;
    for (const dir of [daemonHome, relocatedQoderDir, dataDir, workDir]) mkdirSync(dir, { recursive: true });
    vi.stubEnv('HOME', daemonHome);
    vi.stubEnv('QODER_CONFIG_DIR', '');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_SESSION_ID', sessionId);

    const relocatedConfig = join(relocatedQoderDir, 'settings.json');
    if (preseedOwned) {
      expect(ensureGatewayEntry({
        id: 'qodercli',
        mcpGateway: { format: 'qoder-json', configPath: relocatedConfig },
      }).state).toBe('installed');
    }
    const launchRecord = join(root, 'runner-launch.json');
    const fakeRunner = join(root, 'fake-qoder-runner.mjs');
    writeFileSync(fakeRunner, `
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
const outputPath = ${JSON.stringify(launchRecord)};
const outputTmp = outputPath + '.tmp-' + process.pid;
writeFileSync(outputTmp, JSON.stringify({
  pid: process.pid,
  gatewaySocketPresent: !!process.env.BOTMUX_MCP_GATEWAY_SOCKET,
  gatewayRequired: process.env.BOTMUX_MCP_GATEWAY_REQUIRED ?? null,
  installEntry: process.env.BOTMUX_MCP_GATEWAY_INSTALL_ENTRY ?? null,
  configExists: existsSync(${JSON.stringify(relocatedConfig)}),
  botmuxPresent: existsSync(${JSON.stringify(relocatedConfig)})
    && !!JSON.parse(readFileSync(${JSON.stringify(relocatedConfig)}, 'utf8')).mcpServers?.botmux,
}));
renameSync(outputTmp, outputPath);
process.stdout.write('Qoder CLI runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    const logs: string[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: daemonHome,
        QODER_CONFIG_DIR: '',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TIME_SCALE: '0.05',
        BOTMUX_TEST_QODER_RUNNER_PATH: fakeRunner,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(worker);
    worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
    worker.stderr?.on('data', chunk => logs.push(chunk.toString()));
    worker.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'qodercli',
      cliPathOverride: '/bin/true',
      backendType: 'tmux',
      pluginBindings: [],
      env: { QODER_CONFIG_DIR: relocatedQoderDir },
      sandbox: false,
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const deadline = Date.now() + 30_000;
    while (!existsSync(launchRecord) && Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error(`worker exited before runner launch\n${logs.join('')}`);
      }
      await sleep(50);
    }
    expect(existsSync(launchRecord)).toBe(true);
    const launch = JSON.parse(readFileSync(launchRecord, 'utf8'));
    fakePids.add(launch.pid);
    expect(launch.gatewaySocketPresent).toBe(false);
    expect(launch.gatewayRequired).toBeNull();
    expect(launch.installEntry).toBeNull();
    expect(launch.configExists).toBe(preseedOwned);
    expect(launch.botmuxPresent).toBe(false);
  }, 60_000);

  it('honors envUnset QODER_CONFIG_DIR by installing settings.json into default HOME/.qoder instead of ambient QODER_CONFIG_DIR', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-qoder-unset-'));
    roots.push(root);
    const daemonHome = join(root, 'daemon-home');
    const ambientQoderDir = join(root, 'ambient-qoder');
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    const sessionId = 'qoder-gw-env-unset';
    const pluginId = 'plugin-a';
    for (const dir of [daemonHome, ambientQoderDir, dataDir, workDir]) mkdirSync(dir, { recursive: true });
    vi.stubEnv('HOME', daemonHome);
    vi.stubEnv('QODER_CONFIG_DIR', ambientQoderDir);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_SESSION_ID', sessionId);
    vi.stubEnv('BOTMUX_BIN_PATH', join(daemonHome, '.botmux', 'bin', 'botmux'));

    installTestMcpPlugin(root, daemonHome, pluginId);

    const expectedConfig = join(daemonHome, '.qoder', 'settings.json');
    const ambientConfig = join(ambientQoderDir, 'settings.json');
    const launchRecord = join(root, 'runner-launch.json');
    const fakeRunner = join(root, 'fake-qoder-runner.mjs');
    writeFileSync(fakeRunner, `
import { existsSync, renameSync, writeFileSync } from 'node:fs';
const outputPath = ${JSON.stringify(launchRecord)};
const outputTmp = outputPath + '.tmp-' + process.pid;
writeFileSync(outputTmp, JSON.stringify({
  pid: process.pid,
  expectedExists: existsSync(${JSON.stringify(expectedConfig)}),
  ambientExists: existsSync(${JSON.stringify(ambientConfig)}),
}));
renameSync(outputTmp, outputPath);
process.stdout.write('Qoder CLI runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    const logs: string[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: daemonHome,
        QODER_CONFIG_DIR: ambientQoderDir,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TIME_SCALE: '0.05',
        BOTMUX_BIN_PATH: join(daemonHome, '.botmux', 'bin', 'botmux'),
        BOTMUX_TEST_QODER_RUNNER_PATH: fakeRunner,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(worker);
    worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
    worker.stderr?.on('data', chunk => logs.push(chunk.toString()));
    worker.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'qodercli',
      cliPathOverride: '/bin/true',
      backendType: 'tmux',
      pluginBindings: [pluginId],
      envUnset: ['QODER_CONFIG_DIR'],
      sandbox: false,
      prompt: '',
      larkAppId: 'app_test',
      larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const deadline = Date.now() + 30_000;
    while (!existsSync(launchRecord) && Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error(`worker exited before runner launch\n${logs.join('')}`);
      }
      await sleep(50);
    }
    expect(existsSync(launchRecord)).toBe(true);
    const launch = JSON.parse(readFileSync(launchRecord, 'utf8'));
    fakePids.add(launch.pid);
    expect(launch.expectedExists).toBe(true);
    expect(launch.ambientExists).toBe(false);
  }, 60_000);

  it.skipIf(!sandboxRuntime)('read-isolation seeds <BOT_HOME>/qoder/settings.json with mcpServers.botmux while preserving seeded keys and leaving host ~/.qoder untouched', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-worker-qoder-iso-gw-')));
    sandboxRoots.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const workDir = join(root, 'work');
    const hostQoder = join(home, '.qoder');
    const appId = 'cli_qoder_iso_gw';
    const sessionId = 'qoder-iso-gw-standard';
    for (const dir of [dataDir, home, workDir]) mkdirSync(dir, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_BIN_PATH', join(home, '.botmux', 'bin', 'botmux'));
    installTestMcpPlugin(root, home, 'plugin-a');

    const hostSettings = {
      security: { auth: { selectedType: 'oauth' } },
      model: 'qoder-pro',
      mcpServers: { privateHostTool: { command: '/bin/host-secret', args: [] } },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/bin/true' }] }] },
    };
    seedHostQoder(hostQoder, hostSettings);
    const hostSettingsBefore = readFileSync(join(hostQoder, 'settings.json'), 'utf8');

    const runnerPath = join(workDir, 'fake-qoder-runner.mjs');
    const capturePath = join(workDir, 'capture.json');
    writeFileSync(runnerPath, `
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const configDir = process.env.QODER_CONFIG_DIR;
const settings = configDir ? JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')) : null;
const outputPath = ${JSON.stringify(capturePath)};
const outputTmp = outputPath + '.tmp-' + process.pid;
writeFileSync(outputTmp, JSON.stringify({
  configDir,
  settings,
}));
renameSync(outputTmp, outputPath);
process.stdout.write('Qoder CLI runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    const logs: string[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        HOME: home,
        QODER_CONFIG_DIR: '',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_BIN_PATH: join(home, '.botmux', 'bin', 'botmux'),
        BOTMUX_TEST_QODER_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(worker);
    worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
    worker.stderr?.on('data', chunk => logs.push(chunk.toString()));

    worker.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'qodercli',
      cliPathOverride: '/bin/true',
      backendType: 'tmux',
      prompt: '',
      turnId: 'om_test',
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      sandbox: true,
      pluginBindings: ['plugin-a'],
    } satisfies DaemonToWorker);

    const deadline = Date.now() + 30_000;
    while (!existsSync(capturePath) && Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error(`worker exited before runner launch\n${logs.join('')}`);
      }
      await sleep(50);
    }
    expect(existsSync(capturePath), logs.join('')).toBe(true);
    const capture = JSON.parse(readFileSync(capturePath, 'utf8'));

    const expectedIsolatedDir = realpathSync(join(botmuxHome, 'bots', appId, 'qoder'));
    expect(capture.configDir).toBe(expectedIsolatedDir);
    expect(capture.settings.security).toEqual({ auth: { selectedType: 'oauth' } });
    expect(capture.settings.model).toBe('qoder-pro');
    expect(capture.settings.permissions).toEqual({ trustDirectories: [workDir] });
    expect(capture.settings.hooks).toBeUndefined();
    expect(capture.settings.mcpServers.privateHostTool).toBeUndefined();
    expect(capture.settings.mcpServers.botmux).toMatchObject({
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
    });
    // Real host ~/.qoder/settings.json must remain byte-identical.
    expect(readFileSync(join(hostQoder, 'settings.json'), 'utf8')).toBe(hostSettingsBefore);
  }, 60_000);

  it.skipIf(!sandboxRuntime)('assistantMode read-isolation seeds <BOT_HOME>/users/<owner>/qoder/settings.json with mcpServers.botmux without touching host ~/.qoder', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-worker-qoder-asst-gw-')));
    sandboxRoots.push(root);
    const botmuxHome = join(root, '.botmux');
    const dataDir = join(botmuxHome, 'data');
    const home = join(root, 'home');
    const hostQoder = join(home, '.qoder');
    const appId = 'cli_qoder_asst_gw';
    const ownerId = 'ou_0123456789abcdef0123456789abcdef';
    const userHome = join(botmuxHome, 'bots', appId, 'users', ownerId);
    const workDir = join(userHome, 'work');
    const sessionId = 'qoder-iso-gw-assistant';
    for (const dir of [dataDir, home, workDir]) mkdirSync(dir, { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_BIN_PATH', join(home, '.botmux', 'bin', 'botmux'));
    installTestMcpPlugin(root, home, 'plugin-a');

    seedHostQoder(hostQoder, {
      model: 'qoder-assistant',
      mcpServers: { privateHostTool: { command: '/bin/host-only', args: [] } },
    });
    const hostSettingsBefore = readFileSync(join(hostQoder, 'settings.json'), 'utf8');

    const runnerPath = join(workDir, 'fake-qoder-runner.mjs');
    const capturePath = join(workDir, 'capture.json');
    writeFileSync(runnerPath, `
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const configDir = process.env.QODER_CONFIG_DIR;
const settings = configDir ? JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')) : null;
const outputPath = ${JSON.stringify(capturePath)};
const outputTmp = outputPath + '.tmp-' + process.pid;
writeFileSync(outputTmp, JSON.stringify({
  configDir,
  settings,
}));
renameSync(outputTmp, outputPath);
process.stdout.write('Qoder CLI runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    const logs: string[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        HOME: home,
        QODER_CONFIG_DIR: '',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_BIN_PATH: join(home, '.botmux', 'bin', 'botmux'),
        BOTMUX_TEST_QODER_RUNNER_PATH: runnerPath,
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(worker);
    worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
    worker.stderr?.on('data', chunk => logs.push(chunk.toString()));

    worker.send({
      type: 'init',
      sessionId,
      chatId: 'oc_test',
      rootMessageId: 'om_root',
      workingDir: workDir,
      cliId: 'qodercli',
      cliPathOverride: '/bin/true',
      backendType: 'tmux',
      prompt: '',
      turnId: 'om_test',
      larkAppId: appId,
      larkAppSecret: 'test-secret',
      sandbox: true,
      pluginBindings: ['plugin-a'],
      assistantOwnerOpenId: ownerId,
      env: { QODER_PAT: 'pat_test_only' },
    } satisfies DaemonToWorker);

    const deadline = Date.now() + 30_000;
    while (!existsSync(capturePath) && Date.now() < deadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error(`worker exited before runner launch\n${logs.join('')}`);
      }
      await sleep(50);
    }
    expect(existsSync(capturePath), logs.join('')).toBe(true);
    const capture = JSON.parse(readFileSync(capturePath, 'utf8'));

    const expectedUserQoder = realpathSync(join(userHome, 'qoder'));
    expect(capture.configDir).toBe(expectedUserQoder);
    expect(capture.settings.model).toBe('qoder-assistant');
    expect(capture.settings.permissions).toEqual({ trustDirectories: [realpathSync(workDir)] });
    expect(capture.settings.mcpServers.privateHostTool).toBeUndefined();
    expect(capture.settings.mcpServers.botmux).toMatchObject({
      command: join(home, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
    });
    expect(readFileSync(join(hostQoder, 'settings.json'), 'utf8')).toBe(hostSettingsBefore);
  }, 60_000);

  it.skipIf(!privateNsRuntime)('scratch mode skips host-side pre-spawn reconciliation so host ~/.qoder/settings.json is never written', () => {
    const base = mkdtempSync(join(resolve('.'), '.scratch-qoder-gw-'));
    scratchBases.push(base);
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(BOTMUX_|LARK_|QODER_)/.test(key)));
    // Bun freezes os.homedir() at process startup (Node honors runtime HOME
    // changes). The nested namespace snippet installs its fixture plugin through
    // homedir()/.botmux, so the namespace child's spawn env must already point
    // HOME at the snippet's relocated home; the in-body assignment below keeps
    // the same layout for the Node/tsx leg.
    env.HOME = join(base, 'home');
    const run = runInPrivateMountNs(`
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { installLocalPlugin } from './src/core/plugins/install.js';
import { killProcessTree } from './test/helpers/process-tree.js';
import { killPrivateTmuxServerSettled } from './scripts/test-process-reaper.mjs';
import { spawnNodeTsScript } from './test/helpers/ts-runner.js';

const base = ${JSON.stringify(base)};
const work = join(base, 'work');
const home = join(base, 'home');
const dataDir = join(base, 'botmux', 'data');
mkdirSync(work, { recursive: true });
mkdirSync(home, { recursive: true });
mkdirSync(dataDir, { recursive: true });
mkdirSync(join(base, 'bin'), { recursive: true });

process.env.HOME = home;
const pluginSource = join(base, 'plugin-source');
mkdirSync(join(pluginSource, 'dist', 'mcp'), { recursive: true });
writeFileSync(join(pluginSource, 'package.json'), JSON.stringify({
  name: '@botmux-ai/plugin-scratch-a',
  version: '0.1.0',
  type: 'module',
  keywords: ['botmux-plugin'],
  botmux: { schemaVersion: 1, id: 'scratch-a' },
}));
writeFileSync(join(pluginSource, 'dist', 'mcp', 'index.json'), JSON.stringify({
  transport: 'stdio',
  command: [process.execPath, resolve('test/fixtures/plugin-mcp-server.mjs'), 'alpha'],
}));
installLocalPlugin(pluginSource);
mkdirSync(join(home, '.botmux'), { recursive: true });
writeFileSync(join(home, '.botmux', 'config.json'), JSON.stringify({ plugins: ['scratch-a'] }));

const runnerPath = join(base, 'bin', 'fake-qoder-runner.mjs');
writeFileSync(runnerPath, \`
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const capture = {
  gatewayRequired: process.env.BOTMUX_MCP_GATEWAY_REQUIRED ?? null,
  hostSettingsInSandbox: existsSync(join(process.env.HOME, '.qoder', 'settings.json')),
};
const capturePath = join(process.env.BOTMUX_SEND_RELAY, 'capture.json');
const captureTmp = capturePath + '.tmp-' + process.pid;
writeFileSync(captureTmp, JSON.stringify(capture));
renameSync(captureTmp, capturePath);
process.stdout.write('Qoder scratch runner ready\\\\n›\\\\n');
setInterval(() => {}, 1000);
\`);

const sid = 'qoder-scratch-gw-nohostwrite';
const outbox = join(dataDir, 'sandboxes', sid, 'outbox');
const tmuxRoot = mkdtempSync('/tmp/bmx-qoder-ns-');
const childEnv = {
  ...process.env,
  HOME: home,
  TMUX_TMPDIR: tmuxRoot,
  SESSION_DATA_DIR: dataDir,
  BOTMUX_SANDBOX: 'scratch',
  BOTMUX_NO_CLAIM: '1',
  BOTMUX_BIN_PATH: join(home, '.botmux', 'bin', 'botmux'),
  BOTMUX_TEST_QODER_RUNNER_PATH: runnerPath,
  BOTMUX_TMUX_SERVER_LOG: join(base, 'tmux-servers.tsv'),
  BOTMUX_TMUX_FENCE_NAMESPACE_PID: '1',
};
delete childEnv.QODER_CONFIG_DIR;
delete childEnv.TMUX;
delete childEnv.TMUX_PANE;
const worker = spawnNodeTsScript('src/worker.ts', [], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
const messages = [];
let logs = '';
worker.on('message', m => messages.push(m));
worker.stdout.on('data', c => { logs += c; });
worker.stderr.on('data', c => { logs += c; });
worker.send({
  type: 'init',
  sessionId: sid,
  chatId: 'oc_fixture',
  rootMessageId: 'om_fixture',
  workingDir: work,
  cliId: 'qodercli',
  cliPathOverride: '/bin/true',
  backendType: 'tmux',
  pluginBindings: ['scratch-a'],
  prompt: '',
  larkAppId: 'app_test',
  larkAppSecret: 'fixture-secret',
});

const deadline = Date.now() + 60_000;
while (Date.now() < deadline && !existsSync(join(outbox, 'capture.json'))) {
  if (worker.exitCode !== null || worker.signalCode !== null) break;
  await new Promise(r => setTimeout(r, 50));
}
const capture = existsSync(join(outbox, 'capture.json'))
  ? JSON.parse(readFileSync(join(outbox, 'capture.json'), 'utf8'))
  : null;
await killProcessTree(worker);
// Settle every server this namespace started, including ensure-tmux's
// disposable bmx-probe-* socket. A bare kill leaves the fence's pending start
// intent unresolved when its client pid belongs to this PID namespace.
const uidDir = join(childEnv.TMUX_TMPDIR, 'tmux-' + (process.getuid?.() ?? 0));
for (const socketName of readdirSync(uidDir)) {
  const settled = killPrivateTmuxServerSettled('tmux', join(uidDir, socketName), {
    env: childEnv, registryRoot: base,
  });
  if (!settled.ok || settled.tmuxFailed.length > 0) throw new Error('tmux cleanup failed: ' + JSON.stringify(settled));
}
rmSync(tmuxRoot, { recursive: true, force: true });

console.log(JSON.stringify({
  capture,
  hostLowerHasSettings: existsSync(join(home, '.qoder', 'settings.json')),
  errors: messages.filter(m => m.type === 'error' || m.type === 'claude_exit').map(m => m.message ?? m.logTail ?? m),
  logTail: logs.split('\\n').slice(-60).join('\\n'),
}));
`, { tmpfs: [base], env, timeoutMs: 120_000 });
    const result = lastJsonLine<{
      capture: { gatewayRequired: string | null; hostSettingsInSandbox: boolean } | null;
      hostLowerHasSettings: boolean;
      errors: string[];
      logTail: string;
    }>(run);
    expect(result.errors, result.logTail).toEqual([]);
    expect(result.capture, result.logTail).toEqual({
      gatewayRequired: '1',
      hostSettingsInSandbox: false,
    });
    expect(result.hostLowerHasSettings).toBe(false);
  }, 150_000);
});
