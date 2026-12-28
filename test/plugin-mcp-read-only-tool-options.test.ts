import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { prepareCliPluginGeneration } from '../src/core/plugins/cli-generation.js';
import { PluginMcpGateway, type GatewayTrustedTurnIdentity } from '../src/core/plugins/mcp/gateway.js';
import {
  readSessionMcpRuntimeManifest,
  sessionMcpRuntimeHostOnlyPaths,
  sessionMcpRuntimeManifestPath,
} from '../src/core/plugins/mcp/session-runtime.js';
import {
  DEFAULT_READ_ONLY_TOOLS,
  type ReadOnlyExtensionConfig,
  type ReadOnlyToolOptions,
} from '../src/core/read-only-tool-options.js';
import { HOST_SESSION_READ_TOOL_NAMES } from '../src/core/plugins/mcp/session-read-tools.js';
import {
  HOST_EXTENSION_READ_TOOL,
  HOST_GH_READ_TOOL,
  HOST_GIT_READ_TOOL,
  HOST_LARK_READ_TOOL,
} from '../src/core/plugins/mcp/runtime-options.js';
import { substituteReadOnlyToolOptions } from '../src/core/substitute-mode-policy.js';

const execMocks = vi.hoisted(() => ({
  git: vi.fn(),
  lark: vi.fn(),
  gh: vi.fn(),
  extension: vi.fn(),
}));

vi.mock('../src/core/plugins/mcp/host-read-only-exec.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/plugins/mcp/host-read-only-exec.js')>();
  return {
    ...actual,
    runBotmuxGitRead: execMocks.git,
    runBotmuxLarkRead: execMocks.lark,
    runBotmuxGhRead: execMocks.gh,
    runBotmuxExtensionRead: execMocks.extension,
  };
});

const ALL_HOST_EXEC_TOOLS = [
  HOST_GIT_READ_TOOL,
  HOST_LARK_READ_TOOL,
  HOST_GH_READ_TOOL,
  HOST_EXTENSION_READ_TOOL,
] as const;
const PLUGIN_FIXTURE = resolve(process.cwd(), 'test/fixtures/plugin-mcp-server.mjs');

let home: string;
let workspace: string;
let dataDir: string;
let identity: GatewayTrustedTurnIdentity;
let gateway: PluginMcpGateway | undefined;
let client: Client | undefined;
let authorized: boolean;
let sessionHandle: ReturnType<typeof vi.fn>;
let extensions: ReadOnlyExtensionConfig[];

function options(overrides: Partial<ReadOnlyToolOptions> = {}): ReadOnlyToolOptions {
  return { ...DEFAULT_READ_ONLY_TOOLS, ...overrides };
}

function installReader() {
  const source = join(home, 'reader-source');
  mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
  writeFileSync(join(source, 'package.json'), JSON.stringify({
    name: '@botmux-ai/plugin-reader', version: '0.1.0', keywords: ['botmux-plugin'],
    botmux: { schemaVersion: 1, id: 'reader' },
  }));
  writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
    transport: 'stdio', command: [process.execPath, PLUGIN_FIXTURE, 'fixture'],
  }));
  installLocalPlugin(source);
}

function snapshot(readOnlyTools: ReadOnlyToolOptions) {
  // Exercise the same generation boundary as worker launch. Dropping either
  // option here must fail both the persisted manifest and Gateway tests below.
  prepareCliPluginGeneration({
    sessionId: 'readonly-options',
    bot: { larkAppId: 'readonly-options', plugins: ['reader'] },
    global: { plugins: [] },
    dataDir,
    cliId: 'codex',
    adapter: { id: 'codex' } as import('../src/adapters/cli/types.js').CliAdapter,
    workingDir: workspace,
    prompt: '',
    replacesPriorGeneration: false,
    hostMcpEnabled: false,
    hostReadOnlyMcpTools: { reader: ['echo'] },
    readOnlyTools,
    readOnlyExtensions: extensions,
  });
  const manifest = readSessionMcpRuntimeManifest('readonly-options', dataDir);
  if (!manifest) throw new Error('expected readonly runtime manifest');
  return manifest;
}

async function connect(readOnlyTools: ReadOnlyToolOptions) {
  const manifest = snapshot(readOnlyTools);
  gateway = new PluginMcpGateway(undefined, {
    ...process.env, BOTMUX_SESSION_ID: 'readonly-options', SESSION_DATA_DIR: dataDir,
  }, {
    trustedTurnIdentity: () => identity,
    readOnly: {
      tools: { reader: ['echo'] }, readOnlyTools: manifest.readOnlyTools,
      readOnlyExtensions: manifest.readOnlyExtensions,
      authorize: () => authorized,
    },
    substituteSessionRead: { authorize: () => authorized, handle: sessionHandle },
  });
  client = new Client({ name: 'readonly-options-test', version: '1' }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([gateway.connect(b), client.connect(a)]);
  return client;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-readonly-options-'));
  workspace = join(home, 'workspace');
  dataDir = join(home, '.botmux', 'data');
  mkdirSync(workspace, { recursive: true });
  vi.stubEnv('HOME', home);
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  vi.spyOn(process, 'cwd').mockReturnValue(workspace);
  identity = {
    turnId: 'turn-one', dispatchAttempt: 1,
    sessionOrigin: {
      bindingId: 'binding-one', runtime: { runtimeId: 'runtime-one', epoch: 1 },
      execution: { executionId: 'execution-one', turnId: 'turn-one', dispatchAttempt: 1 },
    },
  } as GatewayTrustedTurnIdentity;
  authorized = true;
  sessionHandle = vi.fn(async () => ({ text: '{"session":true}' }));
  const executable = join(home, 'fixture-reader');
  writeFileSync(executable, 'fixture');
  extensions = [{ name: 'fixture-reader', executable, commands: { lookup: ['lookup', '--read-only'] } }];
  for (const mock of Object.values(execMocks)) mock.mockReset();
  execMocks.git.mockResolvedValue({ ok: true, output: 'git result' });
  execMocks.lark.mockResolvedValue({ ok: true, output: 'lark result' });
  execMocks.gh.mockResolvedValue({ ok: true, output: 'gh result' });
  execMocks.extension.mockResolvedValue({ ok: true, output: 'extension result' });
  installReader();
});

afterEach(async () => {
  await client?.close();
  await gateway?.close();
  client = undefined;
  gateway = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('read-only tool option snapshots', () => {
  it('defaults all six categories on and detaches extension commands from later caller mutation', () => {
    const originalExecutable = extensions[0].executable;
    const originalPrefix = [...extensions[0].commands.lookup];
    const manifest = snapshot({} as ReadOnlyToolOptions);
    expect(manifest.readOnlyTools).toEqual(DEFAULT_READ_ONLY_TOOLS);
    expect(manifest.readOnlyExtensions).toEqual(extensions);
    expect(readSessionMcpRuntimeManifest('readonly-options', dataDir)?.readOnlyTools).toEqual(DEFAULT_READ_ONLY_TOOLS);
    expect(sessionMcpRuntimeHostOnlyPaths(manifest, dataDir)).toContain(sessionMcpRuntimeManifestPath('readonly-options', dataDir));

    extensions[0].executable = '/bin/sh';
    (extensions[0].commands.lookup as string[])[0] = 'delete';
    const stored = readSessionMcpRuntimeManifest('readonly-options', dataDir);
    expect(stored?.readOnlyExtensions?.[0].executable).toBe(originalExecutable);
    expect(stored?.readOnlyExtensions?.[0].commands.lookup).toEqual(originalPrefix);
  });

  it('removes every administrator plugin read from the manifest when extensionsRead is off', () => {
    const enabled = snapshot(options());
    expect(enabled.entries).toMatchObject([{ pluginId: 'reader', readOnlyTools: ['echo'] }]);
    const disabled = snapshot(options({ extensionsRead: false }));
    expect(disabled.entries).toEqual([]);
    expect(disabled.readOnlyTools?.extensionsRead).toBe(false);
    expect(() => readSessionMcpRuntimeManifest('readonly-options', dataDir)).not.toThrow();
    expect(readSessionMcpRuntimeManifest('readonly-options', dataDir)?.entries).toEqual([]);
  });
});

describe('read-only built-in MCP tools', () => {
  it('lists all host read categories by default, executes through the host, and keeps resources/prompts closed', async () => {
    const c = await connect(options());
    expect((await c.listTools()).tools.map(tool => tool.name)).toEqual([
      'echo', ...HOST_SESSION_READ_TOOL_NAMES, ...ALL_HOST_EXEC_TOOLS,
    ]);
    expect(c.getServerCapabilities()?.resources).toBeUndefined();
    expect(c.getServerCapabilities()?.prompts).toBeUndefined();
    await expect(c.readResource({ uri: 'demo://secret' })).rejects.toThrow();
    await expect(c.getPrompt({ name: 'secret' })).rejects.toThrow();

    const git = await c.callTool({ name: HOST_GIT_READ_TOOL, arguments: { repo: '.', args: ['status', '--short'] } });
    const lark = await c.callTool({ name: HOST_LARK_READ_TOOL, arguments: { args: ['docs', '+fetch', '--doc', 'doc_1'] } });
    const gh = await c.callTool({ name: HOST_GH_READ_TOOL, arguments: { args: ['issue', 'list'] } });
    const extension = await c.callTool({
      name: HOST_EXTENSION_READ_TOOL,
      arguments: { extension: 'fixture-reader', operation: 'lookup', args: ['item-123'] },
    });
    for (const [result, output] of [[git, 'git result'], [lark, 'lark result'], [gh, 'gh result'], [extension, 'extension result']] as const) {
      expect(result.isError).not.toBe(true);
      expect(result.content).toEqual([{ type: 'text', text: output }]);
    }
    for (const mock of Object.values(execMocks)) {
      expect(mock).toHaveBeenCalledOnce();
      expect(mock.mock.calls[0][1]).toMatchObject({ homeDir: home, cwd: workspace, extensions });
    }
    expect(execMocks.git.mock.calls[0][0]).toEqual({ repo: '.', args: ['status', '--short'] });
    expect(execMocks.lark.mock.calls[0][0]).toEqual(['docs', '+fetch', '--doc', 'doc_1']);
    expect(execMocks.gh.mock.calls[0][0]).toEqual(['issue', 'list']);
    expect(execMocks.extension.mock.calls[0][0]).toEqual({ extension: 'fixture-reader', operation: 'lookup', args: ['item-123'] });
  });

  it('hides and rejects all three current-chat tools when chatHistory is off', async () => {
    const c = await connect(options({ chatHistory: false }));
    expect(readSessionMcpRuntimeManifest('readonly-options', dataDir)?.readOnlyTools?.chatHistory).toBe(false);
    const names = (await c.listTools()).tools.map(tool => tool.name);
    for (const name of HOST_SESSION_READ_TOOL_NAMES) {
      expect(names).not.toContain(name);
      await expect(c.callTool({ name, arguments: {} })).rejects.toThrow(/chat_history_disabled/);
    }
    expect(sessionHandle).not.toHaveBeenCalled();
  });

  it.each([
    ['workspaceCode', HOST_GIT_READ_TOOL, 'git'],
    ['larkRead', HOST_LARK_READ_TOOL, 'lark'],
    ['ghRead', HOST_GH_READ_TOOL, 'gh'],
    ['extensionsRead', HOST_EXTENSION_READ_TOOL, 'extension'],
  ] as const)('hides and rejects %s when its category is off', async (key, tool, mockName) => {
    const c = await connect(options({ [key]: false } as Partial<ReadOnlyToolOptions>));
    expect(readSessionMcpRuntimeManifest('readonly-options', dataDir)?.readOnlyTools?.[key]).toBe(false);
    expect((await c.listTools()).tools.map(tool => tool.name)).not.toContain(tool);
    const args = tool === HOST_GIT_READ_TOOL
      ? { repo: '.', args: ['status'] }
      : tool === HOST_EXTENSION_READ_TOOL
        ? { extension: 'fixture-reader', operation: 'lookup' }
        : { args: ['status'] };
    await expect(c.callTool({ name: tool, arguments: args })).rejects.toThrow(/disabled|turn/i);
    expect(execMocks[mockName]).not.toHaveBeenCalled();
  });

  it('extensionsRead removes administrator plugin tools and rejects their direct calls', async () => {
    const c = await connect(options());
    expect((await c.listTools()).tools.map(tool => tool.name)).toContain('echo');
    await c.close();
    await gateway?.close();

    // A legacy/tampered snapshot may still contain a route. The live option must
    // deny it even when manifest generation was not involved in this connection.
    const manifest = snapshot(options());
    gateway = new PluginMcpGateway(undefined, {
      ...process.env, BOTMUX_SESSION_ID: 'readonly-options', SESSION_DATA_DIR: dataDir,
    }, {
      trustedTurnIdentity: () => identity,
      readOnly: {
        tools: { reader: ['echo'] }, readOnlyTools: options({ extensionsRead: false }),
        readOnlyExtensions: manifest.readOnlyExtensions, authorize: () => authorized,
      },
    });
    client = new Client({ name: 'readonly-options-revoked-test', version: '1' }, { capabilities: {} });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(b), client.connect(a)]);
    expect((await client.listTools()).tools.map(tool => tool.name)).not.toContain('echo');
    await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow();
  });

  it('ignores model-supplied context overrides and keeps the frozen extension snapshot after caller mutation', async () => {
    const c = await connect(options());
    const originalExecutable = extensions[0].executable;
    extensions[0].executable = '/bin/sh';
    (extensions[0].commands.lookup as string[])[0] = 'delete';

    await expect(c.callTool({
      name: HOST_EXTENSION_READ_TOOL,
      arguments: {
        extension: 'fixture-reader', operation: 'lookup', executable: '/bin/sh', homeDir: '/', cwd: '/',
      },
    })).rejects.toThrow(/invalid_arguments/);
    expect(execMocks.extension).not.toHaveBeenCalled();

    await c.callTool({ name: HOST_EXTENSION_READ_TOOL, arguments: { extension: 'fixture-reader', operation: 'lookup' } });
    expect(execMocks.extension).toHaveBeenCalledOnce();
    const context = execMocks.extension.mock.calls[0][1];
    expect(context.extensions[0].executable).toBe(originalExecutable);
    expect(context.extensions[0].commands.lookup).toEqual(['lookup', '--read-only']);
    expect(context.homeDir).toBe(home);
    expect(context.cwd).toBe(workspace);
    expect(Object.isFrozen(context.extensions)).toBe(true);
    expect(Object.isFrozen(context.extensions[0].commands.lookup)).toBe(true);
  });

  it('crops legacy external substitute host reads from both listing and direct execution', async () => {
    const c = await connect(substituteReadOnlyToolOptions(options(), { external: true, trust: 'external' }));
    const names = (await c.listTools()).tools.map(tool => tool.name);
    for (const tool of [HOST_LARK_READ_TOOL, HOST_GH_READ_TOOL, HOST_EXTENSION_READ_TOOL, 'echo']) {
      expect(names).not.toContain(tool);
    }
    for (const [tool, mockName, args] of [
      [HOST_LARK_READ_TOOL, 'lark', { args: ['docs', '+search', '--keyword', 'private'] }],
      [HOST_GH_READ_TOOL, 'gh', { args: ['repo', 'view'] }],
      [HOST_EXTENSION_READ_TOOL, 'extension', { extension: 'fixture-reader', operation: 'lookup' }],
    ] as const) {
      await expect(c.callTool({ name: tool, arguments: args })).rejects.toThrow(/disabled|turn/i);
      expect(execMocks[mockName]).not.toHaveBeenCalled();
    }
    expect(names).toContain(HOST_GIT_READ_TOOL);
    expect(names).toEqual(expect.arrayContaining([...HOST_SESSION_READ_TOOL_NAMES]));
  });
});
