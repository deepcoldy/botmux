import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { waitForJsonFile } from './helpers/wait-for-json-file.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { ensureGatewayEntry } from '../src/core/plugins/mcp/gateway-installer.js';
import {
  readSessionMcpRuntimeManifest,
  refreshSessionMcpRuntimeManifest,
} from '../src/core/plugins/mcp/session-runtime.js';
import { createAtomcodeAdapter } from '../src/adapters/cli/atomcode.js';

const children: ChildProcess[] = [];
const fakePids = new Set<number>();
const roots: string[] = [];
const sleep = (ms: number) => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

async function stopChild(child: ChildProcess): Promise<void> {
  await killProcessTree(child);
}

async function waitForLaunchRecord<T>(
  launchRecord: string,
  worker: ChildProcess,
  getLogs: () => string,
  getErrorMessages?: () => unknown[],
  timeoutMs = 30_000,
): Promise<T> {
  try {
    return await waitForJsonFile<T>(launchRecord, {
      timeoutMs,
      shouldStop: () => worker.exitCode !== null || worker.signalCode !== null,
    });
  } catch (err) {
    const errors = getErrorMessages ? `\n${JSON.stringify(getErrorMessages())}` : '';
    throw new Error(`${(err as Error).message}\n${getLogs()}${errors}`);
  }
}

afterEach(async () => {
  for (const child of children.splice(0)) await stopChild(child);
  for (const pid of fakePids) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
  }
  fakePids.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('worker AtomCode MCP Gateway launch wiring', () => {
  it.each([
    { name: 'relocated ATOMCODE_HOME (absent manifest)', mode: 'atomcode-home', preseedEmpty: false },
    { name: 'relocated ATOMCODE_HOME (empty manifest)', mode: 'atomcode-home', preseedEmpty: true },
    { name: 'relocated HOME (absent manifest)', mode: 'home', preseedEmpty: false },
  ] as const)('installs mcp.json and injects gateway env before runner launch: $name', async ({ mode, preseedEmpty }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-atomcode-gateway-'));
    roots.push(root);
    const daemonHome = join(root, 'daemon-home');
    const relocatedHome = join(root, 'relocated-home');
    const relocatedAtomHome = join(root, 'relocated-atomcode-home');
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    const sessionId = `atomcode-gw-${mode}-${preseedEmpty ? 'empty' : 'absent'}`;
    const pluginId = 'plugin-a';
    for (const dir of [daemonHome, relocatedHome, relocatedAtomHome, dataDir, workDir]) {
      mkdirSync(dir, { recursive: true });
    }
    vi.stubEnv('HOME', daemonHome);
    vi.stubEnv('ATOMCODE_HOME', '');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_SESSION_ID', sessionId);
    vi.stubEnv('BOTMUX_BIN_PATH', join(daemonHome, '.botmux', 'bin', 'botmux'));

    const source = join(root, 'plugin-source');
    mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: '@botmux-ai/plugin-plugin-a', version: '0.1.0', type: 'module',
      keywords: ['botmux-plugin'], botmux: { schemaVersion: 1, id: pluginId },
    }));
    writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
      transport: 'stdio',
      command: [process.execPath, resolve('test/fixtures/plugin-mcp-server.mjs'), 'alpha'],
    }));
    installLocalPlugin(source);
    mkdirSync(join(daemonHome, '.botmux'), { recursive: true });
    writeFileSync(join(daemonHome, '.botmux', 'config.json'), JSON.stringify({ plugins: [pluginId] }));
    if (preseedEmpty) refreshSessionMcpRuntimeManifest({ sessionId, pluginIds: [], dataDir });

    const expectedConfig = mode === 'atomcode-home'
      ? join(relocatedAtomHome, 'mcp.json')
      : join(relocatedHome, '.atomcode', 'mcp.json');
    const launchRecord = join(root, 'runner-launch.json');
    const fakeRunner = join(root, 'fake-atomcode-runner.mjs');
    writeFileSync(fakeRunner, `
import { existsSync, renameSync, writeFileSync } from 'node:fs';
const launchRecord = ${JSON.stringify(launchRecord)};
const tmpRecord = \`\${launchRecord}.\${process.pid}.tmp\`;
writeFileSync(tmpRecord, JSON.stringify({
  pid: process.pid,
  home: process.env.HOME,
  atomcodeHome: process.env.ATOMCODE_HOME,
  argv: process.argv.slice(2),
  gatewaySocketPresent: !!process.env.BOTMUX_MCP_GATEWAY_SOCKET,
  gatewayRequired: process.env.BOTMUX_MCP_GATEWAY_REQUIRED,
  installEntry: process.env.BOTMUX_MCP_GATEWAY_INSTALL_ENTRY ?? null,
  configExists: existsSync(${JSON.stringify(expectedConfig)}),
}));
renameSync(tmpRecord, launchRecord);
process.stdout.write('AtomCode runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    expect(ensureGatewayEntry(createAtomcodeAdapter('/bin/true')).state).toBe('installed');

    const messages: WorkerToDaemon[] = [];
    const logs: string[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: daemonHome,
        ATOMCODE_HOME: '',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TIME_SCALE: '0.05',
        BOTMUX_BIN_PATH: join(daemonHome, '.botmux', 'bin', 'botmux'),
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: fakeRunner,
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
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: workDir,
      cliId: 'atomcode', cliPathOverride: '/bin/true', backendType: 'tmux',
      pluginBindings: [pluginId],
      env: mode === 'atomcode-home' ? { ATOMCODE_HOME: relocatedAtomHome } : { HOME: relocatedHome },
      sandbox: false,
      prompt: '', larkAppId: 'app_test', larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const launch = await waitForLaunchRecord<{
      pid: number;
      home?: string;
      atomcodeHome?: string;
      argv: string[];
      gatewaySocketPresent: boolean;
      gatewayRequired?: string;
      installEntry: string | null;
      configExists: boolean;
    }>(
      launchRecord,
      worker,
      () => logs.join(''),
      () => messages.filter(m => m.type === 'error'),
    );
    fakePids.add(launch.pid);
    const manifestDeadline = Date.now() + 10_000;
    while (!readSessionMcpRuntimeManifest(sessionId, dataDir)?.entries.length && Date.now() < manifestDeadline) {
      if (worker.exitCode !== null || worker.signalCode !== null) {
        throw new Error(`worker exited before manifest populated\n${logs.join('')}`);
      }
      await sleep(50);
    }
    expect(readSessionMcpRuntimeManifest(sessionId, dataDir)?.entries).toHaveLength(1);
    expect(launch.gatewaySocketPresent).toBe(true);
    expect(launch.gatewayRequired).toBe('1');
    expect(JSON.parse(launch.installEntry)).toMatchObject({
      command: join(daemonHome, '.botmux', 'bin', 'botmux'),
      args: ['mcp', 'serve'],
    });
    // Captured at runner entry: config must already exist before AtomCode launches.
    expect(launch.configExists).toBe(true);
    const installed = JSON.parse(readFileSync(expectedConfig, 'utf8'));
    expect(installed.mcpServers.botmux.command).toBe(join(daemonHome, '.botmux', 'bin', 'botmux'));
    expect(installed.mcpServers.botmux.disabled).toBe(false);
    expect(installed.mcpServers.botmux.timeout_ms).toBe(600_000);
  }, 60_000);

  it.each([false, true])('omits gateway env and reconciles relocated mcp.json when no plugin MCP entries are enabled (stale gateway preseeded: %s)', async (preseedOwned) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-atomcode-nogw-'));
    roots.push(root);
    const daemonHome = join(root, 'daemon-home');
    const relocatedAtomHome = join(root, 'relocated-atomcode-home');
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    const sessionId = `atomcode-no-plugin-mcp-${preseedOwned ? 'stale' : 'empty'}`;
    for (const dir of [daemonHome, relocatedAtomHome, dataDir, workDir]) mkdirSync(dir, { recursive: true });
    vi.stubEnv('HOME', daemonHome);
    vi.stubEnv('ATOMCODE_HOME', '');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_SESSION_ID', sessionId);

    const relocatedConfig = join(relocatedAtomHome, 'mcp.json');
    if (preseedOwned) {
      expect(ensureGatewayEntry({
        id: 'atomcode',
        mcpGateway: { format: 'atomcode-json', configPath: relocatedConfig },
      }).state).toBe('installed');
    }
    const launchRecord = join(root, 'runner-launch.json');
    const fakeRunner = join(root, 'fake-atomcode-runner.mjs');
    writeFileSync(fakeRunner, `
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
const launchRecord = ${JSON.stringify(launchRecord)};
const tmpRecord = \`\${launchRecord}.\${process.pid}.tmp\`;
writeFileSync(tmpRecord, JSON.stringify({
  pid: process.pid,
  gatewaySocketPresent: !!process.env.BOTMUX_MCP_GATEWAY_SOCKET,
  gatewayRequired: process.env.BOTMUX_MCP_GATEWAY_REQUIRED ?? null,
  installEntry: process.env.BOTMUX_MCP_GATEWAY_INSTALL_ENTRY ?? null,
  configExists: existsSync(${JSON.stringify(relocatedConfig)}),
  botmuxPresent: existsSync(${JSON.stringify(relocatedConfig)})
    && !!JSON.parse(readFileSync(${JSON.stringify(relocatedConfig)}, 'utf8')).mcpServers?.botmux,
}));
renameSync(tmpRecord, launchRecord);
process.stdout.write('AtomCode runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    const logs: string[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: daemonHome,
        ATOMCODE_HOME: '',
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TIME_SCALE: '0.05',
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: fakeRunner,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(worker);
    worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
    worker.stderr?.on('data', chunk => logs.push(chunk.toString()));
    worker.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: workDir,
      cliId: 'atomcode', cliPathOverride: '/bin/true', backendType: 'tmux',
      pluginBindings: [],
      env: { ATOMCODE_HOME: relocatedAtomHome },
      sandbox: false,
      prompt: '', larkAppId: 'app_test', larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const launch = await waitForLaunchRecord<{
      pid: number;
      gatewaySocketPresent: boolean;
      gatewayRequired: string | null;
      installEntry: string | null;
      configExists: boolean;
      botmuxPresent: boolean;
    }>(launchRecord, worker, () => logs.join(''));
    fakePids.add(launch.pid);
    expect(launch.gatewaySocketPresent).toBe(false);
    expect(launch.gatewayRequired).toBeNull();
    expect(launch.installEntry).toBeNull();
    expect(launch.configExists).toBe(preseedOwned);
    expect(launch.botmuxPresent).toBe(false);
  }, 60_000);

  it('honors envUnset ATOMCODE_HOME by installing mcp.json into default HOME/.atomcode instead of ambient ATOMCODE_HOME', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-atomcode-unset-'));
    roots.push(root);
    const daemonHome = join(root, 'daemon-home');
    const ambientAtomHome = join(root, 'ambient-atomcode');
    const dataDir = join(root, 'data');
    const workDir = join(root, 'work');
    const sessionId = 'atomcode-gw-env-unset';
    const pluginId = 'plugin-a';
    for (const dir of [daemonHome, ambientAtomHome, dataDir, workDir]) mkdirSync(dir, { recursive: true });
    vi.stubEnv('HOME', daemonHome);
    vi.stubEnv('ATOMCODE_HOME', ambientAtomHome);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_SESSION_ID', sessionId);
    vi.stubEnv('BOTMUX_BIN_PATH', join(daemonHome, '.botmux', 'bin', 'botmux'));

    const source = join(root, 'plugin-source');
    mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: '@botmux-ai/plugin-plugin-a', version: '0.1.0', type: 'module',
      keywords: ['botmux-plugin'], botmux: { schemaVersion: 1, id: pluginId },
    }));
    writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
      transport: 'stdio',
      command: [process.execPath, resolve('test/fixtures/plugin-mcp-server.mjs'), 'alpha'],
    }));
    installLocalPlugin(source);
    mkdirSync(join(daemonHome, '.botmux'), { recursive: true });
    writeFileSync(join(daemonHome, '.botmux', 'config.json'), JSON.stringify({ plugins: [pluginId] }));

    const expectedConfig = join(daemonHome, '.atomcode', 'mcp.json');
    const ambientConfig = join(ambientAtomHome, 'mcp.json');
    const launchRecord = join(root, 'runner-launch.json');
    const fakeRunner = join(root, 'fake-atomcode-runner.mjs');
    writeFileSync(fakeRunner, `
import { existsSync, renameSync, writeFileSync } from 'node:fs';
const launchRecord = ${JSON.stringify(launchRecord)};
const tmpRecord = \`\${launchRecord}.\${process.pid}.tmp\`;
writeFileSync(tmpRecord, JSON.stringify({
  pid: process.pid,
  expectedExists: existsSync(${JSON.stringify(expectedConfig)}),
  ambientExists: existsSync(${JSON.stringify(ambientConfig)}),
}));
renameSync(tmpRecord, launchRecord);
process.stdout.write('AtomCode runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    const logs: string[] = [];
    const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: daemonHome,
        ATOMCODE_HOME: ambientAtomHome,
        SESSION_DATA_DIR: dataDir,
        BOTMUX_SESSION_ID: sessionId,
        BOTMUX_TIME_SCALE: '0.05',
        BOTMUX_BIN_PATH: join(daemonHome, '.botmux', 'bin', 'botmux'),
        BOTMUX_TEST_ATOMCODE_RUNNER_PATH: fakeRunner,
        LARK_APP_ID: 'app_test',
        LARK_APP_SECRET: 'secret',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(worker);
    worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
    worker.stderr?.on('data', chunk => logs.push(chunk.toString()));
    worker.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir: workDir,
      cliId: 'atomcode', cliPathOverride: '/bin/true', backendType: 'tmux',
      pluginBindings: [pluginId],
      envUnset: ['ATOMCODE_HOME'],
      sandbox: false,
      prompt: '', larkAppId: 'app_test', larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    const launch = await waitForLaunchRecord<{
      pid: number;
      expectedExists: boolean;
      ambientExists: boolean;
    }>(launchRecord, worker, () => logs.join(''));
    fakePids.add(launch.pid);
    expect(launch.expectedExists).toBe(true);
    expect(launch.ambientExists).toBe(false);
  }, 60_000);
});
