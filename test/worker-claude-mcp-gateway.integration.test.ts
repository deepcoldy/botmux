import './helpers/require-fenced-data-dir.js';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { botmuxGatewayServerConfig } from '../src/core/plugins/mcp/gateway-installer.js';
import { ensureCliEnv } from '../src/core/worker-pool.js';
import type { DaemonToWorker } from '../src/types.js';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { waitForJsonFile } from './helpers/wait-for-json-file.js';

let root: string;
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it.each([true, false])('launches Claude with a session gateway only for a live host (active %s)', async active => {
  root = mkdtempSync(join(tmpdir(), 'botmux-claude-gateway-'));
  const home = join(root, 'home');
  const dataDir = join(home, '.botmux', 'data');
  const workingDir = join(root, 'work');
  const sessionId = randomUUID();
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workingDir);
  vi.stubEnv('HOME', home);
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  vi.stubEnv('BOTMUX_SESSION_ID', sessionId);
  vi.stubEnv('BOTMUX_BIN_PATH', join(home, '.botmux', 'bin', 'botmux'));

  const plugins = active ? ['plugin-a'] : [];
  if (active) {
    const source = join(root, 'plugin');
    mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: '@botmux-ai/plugin-plugin-a', version: '0.1.0', type: 'module',
      keywords: ['botmux-plugin'], botmux: { schemaVersion: 1, id: 'plugin-a' },
    }));
    writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
      transport: 'stdio', command: [process.execPath, resolve('test/fixtures/plugin-mcp-server.mjs'), 'alpha'],
    }));
    installLocalPlugin(source);
  }
  writeFileSync(join(home, '.botmux', 'config.json'), JSON.stringify({ plugins }));
  const state = join(home, '.claude.json');
  const original = JSON.stringify({ theme: 'dark', mcpServers: { user: { command: 'keep' } } });
  writeFileSync(state, original);

  // 在替身 CLI 入口记录最终参数和环境，只捕获网关需要的字段。
  const capture = join(root, 'launch.json');
  const fake = join(root, 'claude');
  writeFileSync(fake, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('2.1.305 (Claude Code)'); process.exit(0); }
const env = process.env;
require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  args: process.argv.slice(2), session: env.BOTMUX_SESSION_ID, data: env.SESSION_DATA_DIR,
  socket: env.BOTMUX_MCP_GATEWAY_SOCKET, required: env.BOTMUX_MCP_GATEWAY_REQUIRED,
}));
process.stdin.resume();
`, { mode: 0o755 });
  ensureCliEnv('claude-code', fake);
  const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    env: {
      ...process.env, CLI_EXTRA_ARGS: '', LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'fixture',
      BOTMUX_MCP_GATEWAY_SOCKET: join(root, 'stale.sock'), BOTMUX_MCP_GATEWAY_REQUIRED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const logs: string[] = [];
  worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
  worker.stderr?.on('data', chunk => logs.push(chunk.toString()));
  try {
    worker.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root', workingDir,
      cliId: 'claude-code', cliPathOverride: fake, backendType: 'tmux', promptInjection: 'none',
      pluginBindings: plugins, sandbox: false, prompt: '', larkAppId: 'app_test', larkAppSecret: 'fixture',
    } satisfies DaemonToWorker);
    const launch = await waitForJsonFile<{
      args: string[]; session: string; data: string; socket?: string; required?: string;
    }>(capture, {
      timeoutMs: 30_000,
      shouldStop: () => worker.exitCode !== null || worker.signalCode !== null,
    }).catch(error => { throw new Error(`${error.message}\n${logs.join('')}`); });
    expect(readFileSync(state, 'utf8')).toBe(original);
    expect(launch.args).not.toContain('--strict-mcp-config');
    const index = launch.args.indexOf('--mcp-config');
    if (active) {
      expect(launch.session).toBe(sessionId);
      expect(realpathSync(launch.data)).toBe(realpathSync(dataDir));
      expect(launch.required).toBe('1');
      expect(statSync(launch.socket!).isSocket()).toBe(true);
      expect(index).toBeGreaterThan(-1);
      expect(JSON.parse(launch.args[index + 1])).toEqual({ mcpServers: { botmux: botmuxGatewayServerConfig() } });
    } else {
      expect(index).toBe(-1);
      expect(launch.socket).toBeUndefined();
      expect(launch.required).toBeUndefined();
    }
  } finally {
    await killProcessTree(worker);
  }
}, 60_000);

it('starts the substitute host with no plugin grants, including an external chat', async () => {
  root = mkdtempSync(join(tmpdir(), 'botmux-substitute-empty-gateway-'));
  const home = join(root, 'home');
  const dataDir = join(home, '.botmux', 'data');
  const workingDir = join(root, 'work');
  const sessionId = randomUUID();
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workingDir);
  vi.stubEnv('HOME', home);
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  vi.stubEnv('BOTMUX_SESSION_ID', sessionId);
  vi.stubEnv('BOTMUX_BIN_PATH', join(home, '.botmux', 'bin', 'botmux'));
  writeFileSync(join(home, '.botmux', 'config.json'), JSON.stringify({ plugins: [], bytedcliBroker: { hostReadOnlyMcpTools: {} } }));

  const capture = join(root, 'launch.json');
  const fake = join(root, 'claude');
  writeFileSync(fake, `#!/usr/bin/env node
if (process.argv.includes('--version')) { console.log('2.1.305 (Claude Code)'); process.exit(0); }
const env = process.env;
require('node:fs').writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  args: process.argv.slice(2), socket: env.BOTMUX_MCP_GATEWAY_SOCKET, required: env.BOTMUX_MCP_GATEWAY_REQUIRED,
}));
process.stdin.resume();
`, { mode: 0o755 });
  ensureCliEnv('claude-code', fake);
  const worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    env: { ...process.env, CLI_EXTRA_ARGS: '', LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'fixture' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const logs: string[] = [];
  worker.stdout?.on('data', chunk => logs.push(chunk.toString()));
  worker.stderr?.on('data', chunk => logs.push(chunk.toString()));
  try {
    worker.send({
      type: 'init', sessionId, chatId: 'oc_external', rootMessageId: 'om_root', workingDir,
      cliId: 'claude-code', cliPathOverride: fake, backendType: 'tmux', promptInjection: 'none',
      pluginBindings: [], sandbox: false, prompt: '', larkAppId: 'app_test', larkAppSecret: 'fixture',
      substituteReadOnly: { schemaVersion: 1, external: true, trust: 'external' },
    } satisfies DaemonToWorker);
    const launch = await waitForJsonFile<{ args: string[]; socket?: string; required?: string }>(capture, {
      timeoutMs: 30_000,
      shouldStop: () => worker.exitCode !== null || worker.signalCode !== null,
    }).catch(error => { throw new Error(`${error.message}\n${logs.join('')}`); });
    expect(launch.required).toBe('1');
    expect(statSync(launch.socket!).isSocket()).toBe(true);
    expect(launch.args).toContain('--strict-mcp-config');
    const mcpIndex = launch.args.indexOf('--mcp-config');
    expect(JSON.parse(launch.args[mcpIndex + 1])).toEqual({ mcpServers: { botmux: botmuxGatewayServerConfig() } });
    const denied = launch.args[launch.args.indexOf('--disallowed-tools') + 1].split(',');
    expect(denied).toContain('Bash');
  } finally {
    await killProcessTree(worker);
  }
}, 60_000);
