import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import { PassThrough, Writable } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import {
  bindGatewayInputLifecycle,
  PluginMcpGateway,
  resolveBunMcpCommand,
  resolveGatewayEnvironment,
  runReconnectingMcpRelay,
} from '../src/core/plugins/mcp/gateway.js';
import { refreshSessionMcpRuntimeManifest } from '../src/core/plugins/mcp/session-runtime.js';
import { pluginMcpToolTimeoutOptions } from '../src/core/plugins/mcp/runtime-options.js';
import {
  sessionMcpGatewayPathRegex,
  sessionMcpGatewaySocketDir,
  sessionMcpGatewaySocketPath,
  startSessionMcpGatewayHost,
} from '../src/core/plugins/mcp/host.js';
import {
  MCP_GATEWAY_RELAY_PROTOCOL_VERSION,
  mcpGatewayPaneReattachSafe,
  readMcpGatewayLaunchRecord,
  clearMcpGatewayLaunchRecord,
  writeMcpGatewayLaunchRecord,
} from '../src/core/plugins/mcp/launch-record.js';
import {
  MCP_GATEWAY_REQUIRED_ENV,
  MCP_GATEWAY_SOCKET_ENV,
} from '../src/core/plugins/mcp/environment.js';
import { acceptMcpGatewayHandshake, mcpGatewayAuthTokenPath } from '../src/core/plugins/mcp/socket-auth.js';
import { buildSeatbeltProfile } from '../src/adapters/cli/read-isolation.js';
import { prepareProtectedMcpWorkerProvisioning } from '../src/core/protected-mcp-capabilities.js';
import { isBunRuntime, spawnSyncTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

// Writable that parks every _write callback until the test releases it, so the
// relay's backpressure state can be held open deterministically.
class GatedWritable extends Writable {
  readonly chunks: string[] = [];
  private parked: Array<(error?: Error | null) => void> = [];
  constructor() {
    super({ highWaterMark: 1 });
  }
  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(chunk.toString());
    this.parked.push(callback);
  }
  get held(): number {
    return this.parked.length;
  }
  releaseOne(): void {
    this.parked.shift()?.();
  }
  async flush(): Promise<void> {
    for (let guard = 0; guard < 500 && this.parked.length > 0; guard++) {
      this.releaseOne();
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  }
}

describe('plugin MCP Gateway', () => {
  let home: string;
  let fixture: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-mcp-gateway-'));
    fixture = resolve('test/fixtures/plugin-mcp-server.mjs');
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', join(home, '.botmux', 'data'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('resolves literal Bun MCP commands for PATH, Bun, JIT standalone, and AOT hosts', () => {
    const script = '/plugin/mcp/server.js';
    expect(resolveBunMcpCommand('bun', [script], {
      standalone: false, aot: false, bun: false, executable: '/host/node',
    })).toEqual({ command: 'bun', args: [script] });
    expect(resolveBunMcpCommand('bun', [script], {
      standalone: false, aot: false, bun: true, executable: '/host/bun',
    })).toEqual({ command: '/host/bun', args: [script] });
    expect(resolveBunMcpCommand('bun', [script], {
      standalone: true, aot: false, bun: true, executable: '/host/botmux',
    })).toEqual({ command: '/host/botmux', args: [script], env: { BUN_BE_BUN: '1' } });
    expect(resolveBunMcpCommand('bun', [script, '--port', '1'], {
      standalone: true, aot: false, bun: true, executable: '/host/botmux', preloadPath: '/home/u/.botmux/plugin-supervisor/service-preload.cjs',
    })).toEqual({
      command: '/host/botmux',
      args: ['--preload', '/home/u/.botmux/plugin-supervisor/service-preload.cjs', script, '--port', '1'],
      env: { BUN_BE_BUN: '1' },
    });
    expect(resolveBunMcpCommand('bun', [script], {
      standalone: true, aot: true, bun: true, executable: '/host/botmux',
    })).toEqual({ command: '/host/botmux', args: ['__external-service', '--no-dotenv', script] });
    expect(resolveBunMcpCommand('node', [script], {
      standalone: true, aot: false, bun: true, executable: '/host/botmux',
    })).toEqual({ command: 'node', args: [script] });
  });

  it('applies a configured downstream tool timeout without changing the default', () => {
    expect(pluginMcpToolTimeoutOptions(120_000)).toEqual({
      timeout: 120_000,
      maxTotalTimeout: 120_000,
    });
    expect(pluginMcpToolTimeoutOptions()).toEqual({});
  });

  it('enforces the session snapshot timeout across the real Gateway tool route', async () => {
    installFixturePlugin('plugin-slow', 'slow');
    const dataDir = join(home, '.botmux', 'data');
    refreshSessionMcpRuntimeManifest({
      sessionId: 'configured-timeout',
      pluginIds: ['plugin-slow'],
      pluginRuntime: { 'plugin-slow': { toolTimeoutMs: 100 } },
      dataDir,
    });
    const gateway = new PluginMcpGateway(undefined, {
      ...process.env,
      BOTMUX_SESSION_ID: 'configured-timeout',
      SESSION_DATA_DIR: dataDir,
    });
    const client = new Client({ name: 'gateway-timeout-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    const startedAt = Date.now();
    try {
      await expect(client.callTool({
        name: 'echo',
        arguments: { delayMs: 2_000 },
      })).rejects.toThrow(/timed out|-32001/i);
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeGreaterThanOrEqual(75);
      expect(elapsedMs).toBeLessThan(1_000);
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('keeps the downstream SDK default when the snapshot omits a timeout', async () => {
    installFixturePlugin('plugin-slow', 'slow');
    const dataDir = join(home, '.botmux', 'data');
    refreshSessionMcpRuntimeManifest({
      sessionId: 'default-timeout',
      pluginIds: ['plugin-slow'],
      dataDir,
    });
    const gateway = new PluginMcpGateway(undefined, {
      ...process.env,
      BOTMUX_SESSION_ID: 'default-timeout',
      SESSION_DATA_DIR: dataDir,
    });
    const client = new Client({ name: 'gateway-default-timeout-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const result = await client.callTool({ name: 'echo', arguments: { delayMs: 150 } });
      expect((result.content[0] as any).text).toContain('slow:echo');
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('does not let progress notifications extend a plugin call past its total timeout', async () => {
    installFixturePlugin('plugin-progress', 'progress');
    const dataDir = join(home, '.botmux', 'data');
    refreshSessionMcpRuntimeManifest({
      sessionId: 'progress-timeout',
      pluginIds: ['plugin-progress'],
      pluginRuntime: { 'plugin-progress': { toolTimeoutMs: 500 } },
      dataDir,
    });
    const gateway = new PluginMcpGateway(undefined, {
      ...process.env,
      BOTMUX_SESSION_ID: 'progress-timeout',
      SESSION_DATA_DIR: dataDir,
    });
    const client = new Client({ name: 'gateway-progress-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    const startedAt = Date.now();
    try {
      await expect(client.callTool(
        { name: 'echo', arguments: {}, _meta: { progressToken: 'progress-token' } },
        undefined,
        { timeout: 10_000 },
      )).rejects.toThrow(/timed out|-32001/i);
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeGreaterThanOrEqual(400);
      expect(elapsedMs).toBeLessThan(1_500);
    } finally {
      await client.close().catch(() => undefined);
      await gateway.close();
    }
  });

  it('injects runtime env into only the configured plugin process', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    installFixturePlugin('plugin-b', 'beta');
    const dataDir = join(home, '.botmux', 'data');
    refreshSessionMcpRuntimeManifest({
      sessionId: 'runtime-env-isolation',
      pluginIds: ['plugin-a', 'plugin-b'],
      pluginRuntime: { 'plugin-a': { env: { PRIVATE_MCP_TOKEN: 'runtime-token' } } },
      dataDir,
    });
    const gateway = new PluginMcpGateway(undefined, {
      ...process.env,
      BOTMUX_SESSION_ID: 'runtime-env-isolation',
      SESSION_DATA_DIR: dataDir,
    });
    const client = new Client({ name: 'gateway-runtime-env-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const withEnv = await client.callTool({ name: 'plugin-a__echo', arguments: {} });
      expect((withEnv.content[0] as { text: string }).text).toContain('token=runtime-token');
      const withoutEnv = await client.callTool({ name: 'plugin-b__echo', arguments: {} });
      expect((withoutEnv.content[0] as { text: string }).text).toMatch(/token=$/);
    } finally {
      await client.close().catch(() => undefined);
      await gateway.close();
    }
  });

  it('passes an explicit host-side egress socket only to the protected stdio plugin without ambient env mutation', async () => {
    installFixturePlugin('plugin-egress', 'egress-env', undefined, 'fixture.write.v1', {
      id: 'fixture.write.v1',
      targets: [{
        scheme: 'https',
        host: 'fixture.internal.example',
        port: 443,
        denyRoutes: [{ methods: ['POST'], path: '/v1/items/update' }],
      }],
    });
    installFixturePlugin('plugin-plain', 'egress-env');
    const priorProcessSocket = process.env.BOTMUX_PROTECTED_EGRESS_SOCKET;
    delete process.env.BOTMUX_PROTECTED_EGRESS_SOCKET;
    const gateway = new PluginMcpGateway(
      ['plugin-egress', 'plugin-plain'],
      { ...process.env, BOTMUX_PROTECTED_EGRESS_SOCKET: '/ambient/must-not-be-used.sock' },
      { protectedEgressSocketPath: '/host/private/e.sock' },
    );
    const client = new Client({ name: 'gateway-egress-env-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: 'plugin-egress__echo', arguments: {} });
      expect((result.content[0] as { text: string }).text)
        .toBe('egress=/host/private/e.sock');
      const plain = await client.callTool({ name: 'plugin-plain__echo', arguments: {} });
      expect((plain.content[0] as { text: string }).text).toBe('egress=');
      expect(process.env.BOTMUX_PROTECTED_EGRESS_SOCKET).toBeUndefined();
    } finally {
      await client.close();
      await gateway.close();
      if (priorProcessSocket === undefined) delete process.env.BOTMUX_PROTECTED_EGRESS_SOCKET;
      else process.env.BOTMUX_PROTECTED_EGRESS_SOCKET = priorProcessSocket;
    }
  });

  function installFixturePlugin(
    pluginId: string,
    fixtureName: string,
    env?: Record<string, string>,
    protectedCapability?: string,
    protectedEgressPolicy?: Record<string, unknown>,
  ) {
    const source = join(home, `${pluginId}-src`);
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
      command: [process.execPath, fixture, fixtureName],
      ...(env ? { env } : {}),
      ...(protectedCapability ? { protectedCapability } : {}),
      ...(protectedEgressPolicy ? { protectedEgressPolicy } : {}),
    }));
    installLocalPlugin(source);
  }

  function openProtectedFixtureChannel() {
    const secretPath = join(home, 'fixture-grant-secret');
    writeFileSync(secretPath, 'grant-fixture-secret');
    return createReadStream(secretPath, {
      fd: openSync(secretPath, 'r'),
      autoClose: true,
    }) as any;
  }

  function mcpServeEnvironment(sessionId: string): Record<string, string> {
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    delete env.SESSION_DATA_DIR;
    // Tests spawning a fresh standalone Gateway must not become relays for the
    // Botmux session that happens to run the test process. Managed-relay cases
    // explicitly add both variables back after spreading this environment.
    delete env[MCP_GATEWAY_SOCKET_ENV];
    delete env[MCP_GATEWAY_REQUIRED_ENV];
    return {
      ...env,
      HOME: home,
      USERPROFILE: home,
      BOTMUX_SESSION_ID: sessionId,
    };
  }

  async function connectMcpServe(
    sessionId: string,
    options: { dataDir?: string; cwd?: string } = {},
  ): Promise<Client> {
    const env = mcpServeEnvironment(sessionId);
    if (options.dataDir !== undefined) env.SESSION_DATA_DIR = options.dataDir;
    // Node needs an ABSOLUTE tsx specifier here (not the shared prefix's bare
    // `tsx`): one case below runs with `cwd` outside the repo, where a bare
    // specifier cannot be resolved. Bun runs TypeScript natively, so no prefix.
    const tsxPrefix = isBunRuntime() ? [] : ['--import', import.meta.resolve('tsx')];
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [...tsxPrefix, resolve('src/cli.ts'), 'mcp', 'serve'],
      cwd: options.cwd ?? resolve('.'),
      env,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'mcp-serve-test', version: '1.0.0' });
    await client.connect(transport);
    return client;
  }

  it('aggregates paginated lists, aliases collisions, and routes direct operations', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    installFixturePlugin('plugin-b', 'beta');

    const gateway = new PluginMcpGateway(['plugin-a', 'plugin-b']);
    const client = new Client({ name: 'gateway-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    const tools = await client.listTools();
    expect(tools.tools.map(tool => tool.name).sort()).toEqual([
      'alpha_unique',
      'beta_unique',
      'plugin-a__echo',
      'plugin-b__echo',
    ]);
    const alphaCall = await client.callTool({ name: 'plugin-a__echo', arguments: { value: 1 } });
    const betaCall = await client.callTool({ name: 'plugin-b__echo', arguments: { value: 2 } });
    expect((alphaCall.content[0] as any).text).toContain('alpha:echo');
    expect((betaCall.content[0] as any).text).toContain('beta:echo');

    const prompts = await client.listPrompts();
    expect(prompts.prompts.map(prompt => prompt.name).sort()).toEqual(['plugin-a__welcome', 'plugin-b__welcome']);
    expect((await client.getPrompt({ name: 'plugin-b__welcome' })).description).toBe('beta:welcome');
    expect((await client.complete({
      ref: { type: 'ref/prompt', name: 'plugin-a__welcome' },
      argument: { name: 'value', value: 'go' },
    })).completion.values).toEqual(['alpha:go']);

    const resources = await client.listResources();
    expect(resources.resources).toHaveLength(2);
    expect(resources.resources.every(resource => resource.uri.startsWith('botmux+'))).toBe(true);
    const first = resources.resources[0];
    const read = await client.readResource({ uri: first.uri });
    expect(read.contents[0].uri).toBe(first.uri);

    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates).toHaveLength(2);
    expect(templates.resourceTemplates.every(template => template.uriTemplate.startsWith('botmux+'))).toBe(true);

    await client.close();
    await gateway.close();
  });

  it('isolates a failed downstream server', async () => {
    const connectSpy = vi.spyOn(Client.prototype, 'connect');
    installFixturePlugin('plugin-a', 'alpha');
    installFixturePlugin('plugin-fail', 'fail');
    const gateway = new PluginMcpGateway(['plugin-a', 'plugin-fail']);
    const client = new Client({ name: 'gateway-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(['alpha_unique', 'echo']);
    expect(connectSpy).toHaveBeenCalledWith(expect.anything(), { timeout: 10_000 });
    await client.close();
    await gateway.close();
  });

  it('uses one Botmux session id resolver for marker and isolated-env contexts', () => {
    const markerPid = 24680;
    const markerDataDir = join(home, 'custom-marker-data');
    const markerDir = join(markerDataDir, '.botmux-cli-pids');
    mkdirSync(markerDir, { recursive: true });
    writeFileSync(join(markerDir, String(markerPid)), JSON.stringify({ sessionId: 'session-from-marker' }));

    const resolved = resolveGatewayEnvironment({ HOME: home, SESSION_DATA_DIR: markerDataDir }, markerPid);
    expect(resolved.BOTMUX_SESSION_ID).toBe('session-from-marker');
    rmSync(markerDir, { recursive: true, force: true });
    expect(resolveGatewayEnvironment({ BOTMUX_SESSION_ID: 'session-from-env' }, markerPid).BOTMUX_SESSION_ID)
      .toBe('session-from-env');
  });

  it('forwards the Botmux session to plugin MCP processes', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    const gateway = new PluginMcpGateway(
      ['plugin-a'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-downstream' },
    );
    const client = new Client({ name: 'gateway-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    const result = await client.callTool({ name: 'echo', arguments: {} });
    expect((result.content[0] as any).text).toContain('session=session-downstream');

    await client.close();
    await gateway.close();
  });

  it('delivers a protected secret only through an inherited one-shot fd', async () => {
    installFixturePlugin('fixture-plugin', 'secret-fd', undefined, 'fixture.secret.v1');
    const secretPath = join(home, 'fixture-secret');
    writeFileSync(secretPath, 'fd-only-secret');
    const gateway = new PluginMcpGateway(
      ['fixture-plugin'],
      {
        ...process.env,
        FIXTURE_SECRET: 'generic-env-must-be-removed',
      },
      {
        requestProtectedSecretChannel: async capabilityId => {
          expect(capabilityId).toBe('fixture.secret.v1');
          return createReadStream(secretPath, {
            fd: openSync(secretPath, 'r'),
            autoClose: true,
          }) as any;
        },
        protectedMcpPolicy: {
          capabilities: [{
            id: 'fixture.secret.v1',
            allowedPluginIds: ['fixture-plugin'],
            principal: 'verified-human-email',
            containmentProfile: 'local-stdio-secret-v1',
          }],
          protectedHomePaths: [],
          redactEnv: ['FIXTURE_SECRET'],
        },
      },
    );
    const client = new Client({ name: 'gateway-secret-fd-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: 'echo', arguments: {} });
      expect((result.content[0] as { text: string }).text).toContain(
        'secretFd=true:secretEnv=false:secretArgv=false',
      );
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('does not provision a protected secret fd to a plugin outside the capability allowlist', async () => {
    installFixturePlugin('plugin-allowed', 'secret-fd', undefined, 'fixture.secret.v1');
    installFixturePlugin('plugin-claimant', 'secret-fd', undefined, 'fixture.secret.v1');
    const secretPath = join(home, 'fixture-shared-secret');
    writeFileSync(secretPath, 'fd-only-secret');
    const requestedCapabilities: string[] = [];
    const gateway = new PluginMcpGateway(
      ['plugin-allowed', 'plugin-claimant'],
      { ...process.env, FIXTURE_SECRET: 'ambient-secret-must-be-redacted' },
      {
        requestProtectedSecretChannel: async capabilityId => {
          requestedCapabilities.push(capabilityId);
          return createReadStream(secretPath, {
            fd: openSync(secretPath, 'r'),
            autoClose: true,
          }) as any;
        },
        protectedMcpPolicy: {
          capabilities: [{
            id: 'fixture.secret.v1',
            allowedPluginIds: ['plugin-allowed'],
            principal: 'verified-human-email',
            containmentProfile: 'local-stdio-secret-v1',
          }],
          protectedHomePaths: [],
          redactEnv: ['FIXTURE_SECRET'],
        },
      },
    );
    const client = new Client({ name: 'gateway-secret-allowlist-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const allowed = await client.callTool({ name: 'plugin-allowed__echo', arguments: {} });
      expect((allowed.content[0] as { text: string }).text).toContain(
        'secretFd=true:secretEnv=false:secretArgv=false',
      );
      const claimant = await client.callTool({ name: 'plugin-claimant__echo', arguments: {} });
      expect((claimant.content[0] as { text: string }).text).toContain(
        'secretFd=false:secretEnv=false:secretArgv=false',
      );
      expect((claimant.content[0] as { text: string }).text).not.toContain('botmuxTrustedPrincipal');
      expect((claimant.content[0] as { text: string }).text).not.toContain('botmuxGrantedCapabilities');
      expect(requestedCapabilities).toEqual(['fixture.secret.v1']);
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it.each([
    { label: 'disabled', enabled: false, containmentConfigured: true },
    { label: 'without static containment', enabled: true, containmentConfigured: false },
  ])('starts a protected MCP as read-only when its capability is $label', async ({ enabled, containmentConfigured }) => {
    installFixturePlugin('plugin-readonly', 'secret-fd', undefined, 'fixture.secret.v1');
    const provisioning = prepareProtectedMcpWorkerProvisioning(
      ['plugin-readonly'],
      home,
      {
        'fixture.secret.v1': {
          enabled,
          allowedPluginIds: ['plugin-readonly'],
          secret: { source: 'file', path: '.secrets/mcp-secret' },
          principal: 'verified-human-email',
          containmentProfile: 'local-stdio-secret-v1',
          isolation: { redactEnv: ['FIXTURE_SECRET'] },
        },
      },
      containmentConfigured,
    );
    expect(provisioning.workerPolicy.capabilities).toEqual([]);
    const requestProtectedSecretChannel = vi.fn(async () => {
      throw new Error('secret channel must not be requested');
    });
    const gateway = new PluginMcpGateway(
      ['plugin-readonly'],
      { ...process.env, FIXTURE_SECRET: 'ambient-secret-must-be-redacted' },
      {
        requestProtectedSecretChannel,
        protectedMcpPolicy: provisioning.workerPolicy,
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_reader',
            verifiedEmail: 'reader@bytedance.com',
            requestLarkAppId: 'cli_reader',
            senderType: 'user',
          },
          turnId: 'om_readonly',
          protectedMcpContainmentActiveCapabilityIds: ['fixture.secret.v1'],
        }),
      },
    );
    const client = new Client({ name: 'gateway-readonly-capability-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: 'echo', arguments: {} });
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain('secretFd=false:secretEnv=false:secretArgv=false');
      expect(text).not.toContain('botmuxTrustedPrincipal');
      expect(text).not.toContain('botmuxGrantedCapabilities');
      expect(requestProtectedSecretChannel).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('falls back to a read-only MCP when the daemon cannot provide an allowed secret channel', async () => {
    installFixturePlugin('plugin-readonly', 'secret-fd', undefined, 'fixture.secret.v1');
    const requestProtectedSecretChannel = vi.fn(async () => {
      throw new Error('protected channel unavailable');
    });
    const gateway = new PluginMcpGateway(
      ['plugin-readonly'],
      { ...process.env, FIXTURE_SECRET: 'ambient-secret-must-be-redacted' },
      {
        requestProtectedSecretChannel,
        protectedMcpPolicy: {
          capabilities: [{
            id: 'fixture.secret.v1',
            allowedPluginIds: ['plugin-readonly'],
            principal: 'verified-human-email',
            containmentProfile: 'local-stdio-secret-v1',
          }],
          protectedHomePaths: [],
          redactEnv: ['FIXTURE_SECRET'],
        },
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_reader',
            verifiedEmail: 'reader@bytedance.com',
            requestLarkAppId: 'cli_reader',
            senderType: 'user',
          },
          turnId: 'om_readonly',
          protectedMcpContainmentActiveCapabilityIds: ['fixture.secret.v1'],
        }),
      },
    );
    const client = new Client({ name: 'gateway-unavailable-secret-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({ name: 'echo', arguments: {} });
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain('secretFd=false:secretEnv=false:secretArgv=false');
      expect(text).not.toContain('botmuxTrustedPrincipal');
      expect(text).not.toContain('botmuxGrantedCapabilities');
      expect(requestProtectedSecretChannel).toHaveBeenCalledOnce();
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('injects a host-owned principal and one granted capability only for its protected stdio route', async () => {
    installFixturePlugin('plugin-protected', 'alpha', undefined, 'fixture.secret.v1');
    installFixturePlugin('plugin-plain', 'beta');
    const gateway = new PluginMcpGateway(
      ['plugin-protected', 'plugin-plain'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-trusted' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_trusted',
            requestUserUnionId: 'on_trusted',
            verifiedEmail: 'alice@bytedance.com',
            requestLarkAppId: 'cli_trusted',
            senderType: 'user',
          },
          turnId: 'om_turn',
          dispatchAttempt: 2,
          protectedMcpContainmentActiveCapabilityIds: ['fixture.secret.v1'],
        }),
        requestProtectedSecretChannel: async () => openProtectedFixtureChannel(),
        protectedMcpPolicy: {
          capabilities: [{
            id: 'fixture.secret.v1',
            allowedPluginIds: ['plugin-protected'],
            principal: 'verified-human-email',
            containmentProfile: 'local-stdio-secret-v1',
          }],
          protectedHomePaths: [],
          redactEnv: ['FIXTURE_SECRET'],
        },
      },
    );
    const client = new Client({ name: 'gateway-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    const result = await client.callTool({
      name: 'plugin-protected__echo',
      arguments: {},
      _meta: {
        botmuxTrustedCaller: {
          requestUserOpenId: 'ou_forged',
          requestUserUnionId: 'on_forged',
        },
        botmuxTrustedPrincipal: { verifiedEmail: 'forged@example.test' },
        botmuxGrantedCapabilities: ['fixture.other.v1'],
        botmuxImpersonatedUnionId: 'on_sibling_forged',
        customTrace: 'keep-me',
      },
    } as any);
    const text = (result.content[0] as any).text;
    expect(text).toContain('"requestUserOpenId":"ou_trusted"');
    expect(text).toContain('"requestUserUnionId":"on_trusted"');
    expect(text).toContain('"requestLarkAppId":"cli_trusted"');
    expect(text).toContain('"senderType":"user"');
    expect(text).toContain('"turnId":"om_turn"');
    expect(text).toContain('"dispatchAttempt":2');
    expect(text).toContain('"botmuxTrustedPrincipal":{"type":"human","openId":"ou_trusted","unionId":"on_trusted","verifiedEmail":"alice@bytedance.com","appId":"cli_trusted","turnId":"om_turn","dispatchAttempt":2}');
    expect(text).toContain('"botmuxGrantedCapabilities":["fixture.secret.v1"]');
    expect(text).toContain('"sessionId":"session-trusted"');
    expect(text).toContain('"customTrace":"keep-me"');
    expect(text).not.toContain('ou_forged');
    expect(text).not.toContain('on_forged');
    expect(text).not.toContain('on_sibling_forged');
    expect(text).not.toContain('forged@example.test');
    expect(text).not.toContain('fixture.other.v1');

    const plainResult = await client.callTool({ name: 'plugin-plain__echo', arguments: {} });
    const plainText = (plainResult.content[0] as any).text;
    expect(plainText).toContain('botmuxTrustedCaller');
    expect(plainText).not.toContain('botmuxTrustedPrincipal');
    expect(plainText).not.toContain('botmuxGrantedCapabilities');
    expect(plainText).not.toContain('alice@bytedance.com');

    const protectedRoute = (gateway as any).toolRoutes.get('plugin-protected__echo');
    protectedRoute.connection.server = {
      ...protectedRoute.connection.server,
      transport: 'streamable-http',
    };
    const remoteResult = await client.callTool({ name: 'plugin-protected__echo', arguments: {} });
    const remoteText = (remoteResult.content[0] as any).text;
    expect(remoteText).not.toContain('botmuxTrustedPrincipal');
    expect(remoteText).not.toContain('botmuxGrantedCapabilities');
    expect(remoteText).not.toContain('alice@bytedance.com');

    await client.close();
    await gateway.close();
  });

  it('uses capability-specific containment evidence instead of granting every provisioned capability', async () => {
    installFixturePlugin('plugin-egress', 'alpha', undefined, 'fixture.write.v1');
    installFixturePlugin('plugin-unrelated', 'beta', undefined, 'fixture.unrelated.v1');
    const gateway = new PluginMcpGateway(
      ['plugin-egress', 'plugin-unrelated'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-capability-specific' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_trusted',
            verifiedEmail: 'alice@bytedance.com',
            requestLarkAppId: 'cli_trusted',
            senderType: 'user',
          },
          turnId: 'om_capability_specific',
          protectedMcpContainmentActiveCapabilityIds: ['fixture.write.v1'],
        }),
        requestProtectedSecretChannel: async () => openProtectedFixtureChannel(),
        protectedMcpPolicy: {
          capabilities: [
            {
              id: 'fixture.write.v1',
              allowedPluginIds: ['plugin-egress'],
              principal: 'verified-human-email',
              containmentProfile: 'local-stdio-secret-egress-guard-v1',
            },
            {
              id: 'fixture.unrelated.v1',
              allowedPluginIds: ['plugin-unrelated'],
              principal: 'verified-human-email',
              containmentProfile: 'local-stdio-secret-v1',
            },
          ],
          protectedHomePaths: [],
          redactEnv: [],
        },
      },
    );
    const client = new Client({ name: 'gateway-capability-specific-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const guarded = await client.callTool({ name: 'plugin-egress__echo', arguments: {} });
      expect((guarded.content[0] as { text: string }).text)
        .toContain('"botmuxGrantedCapabilities":["fixture.write.v1"]');

      const unrelated = await client.callTool({ name: 'plugin-unrelated__echo', arguments: {} });
      expect((unrelated.content[0] as { text: string }).text)
        .not.toContain('botmuxGrantedCapabilities');
      expect((unrelated.content[0] as { text: string }).text)
        .not.toContain('botmuxTrustedPrincipal');
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('withholds protected principal metadata when the turn envelope belongs to another caller', async () => {
    installFixturePlugin('plugin-a', 'alpha', undefined, 'fixture.secret.v1');
    const gateway = new PluginMcpGateway(
      ['plugin-a'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-mismatched-actor' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_alice',
            verifiedEmail: 'alice@bytedance.com',
            requestLarkAppId: 'cli_trusted',
            senderType: 'user',
          },
          turnId: 'om_bob',
          identityTurnId: 'om_alice',
          protectedMcpContainmentActiveCapabilityIds: ['fixture.secret.v1'],
        }),
        requestProtectedSecretChannel: async () => openProtectedFixtureChannel(),
        protectedMcpPolicy: {
          capabilities: [{
            id: 'fixture.secret.v1',
            allowedPluginIds: ['plugin-a'],
            principal: 'verified-human-email',
            containmentProfile: 'local-stdio-secret-v1',
          }],
          protectedHomePaths: [],
          redactEnv: [],
        },
      },
    );
    const client = new Client({ name: 'gateway-mismatched-actor-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: 'echo', arguments: {} });
    const text = (result.content[0] as any).text;
    expect(text).toContain('"requestUserOpenId":"ou_alice"');
    expect(text).toContain('"turnId":"om_bob"');
    expect(text).not.toContain('verifiedEmail');
    expect(text).not.toContain('botmuxTrustedPrincipal');
    expect(text).not.toContain('botmuxGrantedCapabilities');
    await client.close();
    await gateway.close();
  });

  it.each([
    ['bot-authored turn', { senderType: 'bot' as const }],
    ['scheduled turn', { senderType: 'user' as const, source: 'schedule_creator' as const, taskId: 'task_123' }],
    ['failed-turn recovery', { senderType: 'user' as const, source: 'failed_turn_recovery' as const,
      failedTurnOrigin: { messageId: 'om_original_report', chatId: 'oc_source' } }],
  ])('withholds protected principal metadata for a %s', async (_label, callerFields) => {
    installFixturePlugin('plugin-a', 'alpha', undefined, 'fixture.secret.v1');
    const gateway = new PluginMcpGateway(
      ['plugin-a'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-non-human-action' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_sender',
            requestUserUnionId: 'on_sender',
            verifiedEmail: 'sender@bytedance.com',
            requestLarkAppId: 'cli_trusted',
            ...callerFields,
          },
          turnId: 'om_turn',
          protectedMcpContainmentActiveCapabilityIds: ['fixture.secret.v1'],
        }),
        requestProtectedSecretChannel: async () => openProtectedFixtureChannel(),
        protectedMcpPolicy: {
          capabilities: [{
            id: 'fixture.secret.v1',
            allowedPluginIds: ['plugin-a'],
            principal: 'verified-human-email',
            containmentProfile: 'local-stdio-secret-v1',
          }],
          protectedHomePaths: [],
          redactEnv: [],
        },
      },
    );
    const client = new Client({ name: 'gateway-non-human-action-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: 'echo', arguments: {} });
    const text = (result.content[0] as any).text;
    expect(text).not.toContain('botmuxTrustedPrincipal');
    expect(text).not.toContain('botmuxGrantedCapabilities');
    expect(text).not.toContain('sender@bytedance.com');
    if (callerFields.source === 'failed_turn_recovery') {
      expect(text).toContain('"failedTurnOrigin":{"messageId":"om_original_report","chatId":"oc_source"}');
      expect(text).toContain('"turnId":"om_turn"');
    } else {
      expect(text).not.toContain('failedTurnOrigin');
    }
    await client.close();
    await gateway.close();
  });

  it('binds the original listener message to a local continuation despite forged client metadata', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    let turnId = 'bmx-recovery-abc123';
    const gateway = new PluginMcpGateway(['plugin-a'], { ...process.env, BOTMUX_SESSION_ID: 'listener' }, {
      trustedTurnIdentity: () => ({ turnId, caller: { observedByListener: true, senderType: 'bot',
        requestLarkAppId: 'cli_test', requestUserOpenId: 'ou_bot', listenerSourceMessageId: 'om_alarm' } }),
    });
    const client = new Client({ name: 'listener-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const read = async () => {
        const result = await client.callTool({ name: 'echo', arguments: {},
          _meta: { botmuxTrustedCaller: { listenerSourceMessageId: 'om_forged' } } });
        return (result.content[0] as { text: string }).text;
      };
      const text = await read();
      expect(text).toContain('"listenerSourceMessageId":"om_alarm"');
      expect(text).not.toContain('om_forged');
      turnId = 'om_next';
      expect(await read()).not.toContain('listenerSourceMessageId');
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('publishes a host-attested task continuation to local MCP without rewriting the bot actor', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    const gateway = new PluginMcpGateway(
      ['plugin-a'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-continuation' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_reply_bot',
            requestUserUnionId: 'on_reply_bot',
            requestLarkAppId: 'cli_continuation',
            senderType: 'bot',
            taskContinuation: {
              appId: 'cli_continuation',
              openId: 'ou_original_human',
              unionId: 'on_original_human',
              // Persisted callers from older workers can still have extra fields.
              ...{ verifiedEmail: 'legacy-human@example.test', unexpectedSecret: 'legacy-secret' },
              sourceSessionId: 'source-session',
              sourceTurnId: 'om_source_turn',
            },
          },
          turnId: 'om_bot_reply',
        }),
      },
    );
    const client = new Client({ name: 'gateway-continuation-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const result = await client.callTool({
        name: 'echo',
        arguments: {},
        _meta: {
          botmuxTrustedCaller: {
            senderType: 'user',
            taskContinuation: { openId: 'ou_forged', sourceTurnId: 'om_forged' },
          },
        },
      } as any);
      const text = (result.content[0] as any).text;
      expect(text).toContain('"requestUserOpenId":"ou_reply_bot"');
      expect(text).toContain('"senderType":"bot"');
      expect(text).toContain('"taskContinuation":{"appId":"cli_continuation","openId":"ou_original_human","unionId":"on_original_human","sourceSessionId":"source-session","sourceTurnId":"om_source_turn"}');
      expect(text).not.toContain('ou_forged');
      expect(text).not.toContain('om_forged');
      expect(text).not.toContain('verifiedEmail');
      expect(text).not.toContain('legacy-human@example.test');
      expect(text).not.toContain('legacy-secret');
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('withholds task continuation metadata from a streamable-http downstream', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    const gateway = new PluginMcpGateway(
      ['plugin-a'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-http-continuation' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_reply_bot',
            requestUserUnionId: 'on_reply_bot',
            requestLarkAppId: 'cli_continuation',
            senderType: 'bot',
            taskContinuation: {
              appId: 'cli_continuation',
              openId: 'ou_original_human',
              unionId: 'on_original_human',
              verifiedEmail: 'original-human@example.test',
              sourceSessionId: 'source-session',
              sourceTurnId: 'om_source_turn',
            },
          },
          turnId: 'om_bot_reply',
        }),
      },
    );
    const client = new Client({ name: 'gateway-http-continuation-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await client.callTool({ name: 'echo', arguments: {} });
      const route = (gateway as any).toolRoutes.get('echo');
      route.connection.server = { ...route.connection.server, transport: 'streamable-http' };
      const result = await client.callTool({ name: 'echo', arguments: {} });
      const text = (result.content[0] as any).text;
      expect(text).not.toContain('botmuxTrustedCaller');
      expect(text).not.toContain('taskContinuation');
      expect(text).not.toContain('ou_original_human');
      expect(text).not.toContain('original-human@example.test');
    } finally {
      await client.close();
      await gateway.close();
    }
  });

  it('delivers local plugin results through the trusted host without exposing downstream rows', async () => {
    installFixturePlugin('plugin-delivery', 'delivery');
    const delivered: any[] = [];
    const gateway = new PluginMcpGateway(
      ['plugin-delivery'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-delivery' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_trusted',
            requestUserUnionId: 'on_trusted',
            verifiedEmail: 'alice@bytedance.com',
            requestLarkAppId: 'cli_trusted',
            source: 'gateway_meta',
            senderType: 'user',
          },
          turnId: 'om_delivery',
        }),
        trustedResultDelivery: async input => {
          delivered.push(input);
          return {
            delivered: true,
            deliveryId: input.delivery.deliveryId,
            fileCount: input.delivery.files?.length ?? 0,
          };
        },
      },
    );
    const client = new Client({ name: 'gateway-delivery-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    const result = await client.callTool({ name: 'echo', arguments: {} });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].pluginId).toBe('plugin-delivery');
    expect(delivered[0].identity.caller.requestUserUnionId).toBe('on_trusted');
    expect(delivered[0].delivery.markdown).toBe('分析摘要');
    expect(delivered[0].delivery.files).toHaveLength(1);
    const visible = JSON.stringify(result);
    expect(visible).toContain('delivery_fixture_001');
    expect(visible).not.toContain('PRIVATE_ROWS_MUST_NOT_REACH_CALLER');
    expect(visible).not.toContain('private-result-row');
    expect(visible).not.toContain('messageIds');

    await client.close();
    await gateway.close();
  });

  it('exposes only bound metadata from the host status tool and rejects malformed callbacks', async () => {
    installFixturePlugin('plugin-status', 'plain');
    let senderType: 'user' | 'bot' = 'user';
    let invalid = false;
    const handler = vi.fn(async () => invalid
      ? { status: 'delivered', messageIds: ['PRIVATE_BODY'] }
      : { status: 'delivered', deliveryId: 'delivery_status_001', messageIds: ['om_safe'], attachmentCount: 0, privateRows: 'PRIVATE_BODY' });
    const gateway = new PluginMcpGateway(['plugin-status'], process.env, {
      trustedTurnIdentity: () => ({ caller: { requestUserUnionId: 'on_status', requestUserOpenId: 'ou_status',
        requestLarkAppId: 'cli_status', source: 'gateway_meta', senderType }, turnId: 'om_status' }),
      trustedResultStatus: handler as any,
    });
    const client = new Client({ name: 'status-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(b), client.connect(a)]);
    try {
      expect((await client.listTools()).tools.some(tool => tool.name === 'botmux_result_delivery_status')).toBe(true);
      const args = { plugin_id: 'plugin-status', delivery_id: 'delivery_status_001' };
      const result = await client.callTool({ name: 'botmux_result_delivery_status', arguments: args });
      expect(JSON.stringify(result)).toContain('om_safe');
      expect(JSON.stringify(result)).not.toContain('PRIVATE_BODY');
      await expect(client.callTool({ name: 'botmux_result_delivery_status', arguments: { ...args, session_id: 'other' } })).rejects.toThrow();
      senderType = 'bot';
      await expect(client.callTool({ name: 'botmux_result_delivery_status', arguments: args })).rejects.toThrow();
      expect(handler).toHaveBeenCalledTimes(1);
      senderType = 'user'; invalid = true;
      await expect(client.callTool({ name: 'botmux_result_delivery_status', arguments: args })).rejects.toThrow(/protected_result_status_invalid/);
    } finally { await client.close(); await gateway.close(); }
  });

  it.each([false, true])('requires protected capability before receipt-only delivery (enabled=%s)', async enabled => {
    installFixturePlugin('plugin-protected', 'delivery-protected');
    const delivered = vi.fn(async () => ({ delivered: true, deliveryId: 'delivery_fixture_001', fileCount: 1, messageIds: ['om_result'] }));
    const gateway = new PluginMcpGateway(['plugin-protected'], process.env, {
      trustedTurnIdentity: () => ({ caller: { requestUserUnionId: 'on_status', requestUserOpenId: 'ou_status',
        requestLarkAppId: 'cli_status', source: 'gateway_meta', senderType: 'user' }, turnId: 'om_status' }),
      trustedResultDelivery: delivered,
      protectedResultDeliveryAvailable: () => enabled,
    });
    const client = new Client({ name: 'protected-capability-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(b), client.connect(a)]);
    try {
      if (!enabled) {
        await expect(client.callTool({ name: 'echo', arguments: {} })).rejects.toThrow(/protected_result_profile_required/);
        expect(delivered).not.toHaveBeenCalled();
        return;
      }
      const result = await client.callTool({ name: 'echo', arguments: {} });
      expect(delivered).toHaveBeenCalledTimes(1);
      const visible = JSON.stringify(result);
      expect(visible).not.toContain('PRIVATE_ROWS_MUST_NOT_REACH_CALLER');
      expect(visible).not.toContain('private-result-row');
      expect(visible).toContain('om_result');
    } finally { await client.close(); await gateway.close(); }
  });

  it('pins one trusted identity snapshot across downstream execution and host delivery', async () => {
    installFixturePlugin('plugin-delivery', 'delivery');
    const identities = [
      {
        caller: {
          requestUserOpenId: 'ou_a', requestUserUnionId: 'on_a', requestLarkAppId: 'cli_a',
          source: 'gateway_meta', senderType: 'user' as const,
        },
        turnId: 'om_a',
      },
      {
        caller: {
          requestUserOpenId: 'ou_b', requestUserUnionId: 'on_b', requestLarkAppId: 'cli_b',
          source: 'gateway_meta', senderType: 'user' as const,
        },
        turnId: 'om_b',
      },
    ];
    let reads = 0;
    let deliveredIdentity: any;
    const gateway = new PluginMcpGateway(
      ['plugin-delivery'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-delivery-snapshot' },
      {
        trustedTurnIdentity: () => identities[Math.min(reads++, identities.length - 1)],
        trustedResultDelivery: async input => {
          deliveredIdentity = input.identity;
          return { delivered: true, deliveryId: input.delivery.deliveryId, fileCount: 1 };
        },
      },
    );
    const client = new Client({ name: 'gateway-delivery-snapshot-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    await client.callTool({ name: 'echo', arguments: {} });
    expect(reads).toBe(1);
    expect(deliveredIdentity.turnId).toBe('om_a');
    expect(deliveredIdentity.caller.requestUserUnionId).toBe('on_a');

    await client.close();
    await gateway.close();
  });

  it('fails closed when a plugin asks for host delivery without a trusted human turn', async () => {
    installFixturePlugin('plugin-delivery', 'delivery');
    const gateway = new PluginMcpGateway(['plugin-delivery']);
    const client = new Client({ name: 'gateway-delivery-untrusted-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    await expect(client.callTool({ name: 'echo', arguments: {} }))
      .rejects.toThrow(/trusted_human_identity/);
    await client.close();
    await gateway.close();
  });

  it('rejects a bot-authored trusted identity before invoking host delivery', async () => {
    installFixturePlugin('plugin-delivery', 'delivery');
    const delivered = vi.fn();
    const gateway = new PluginMcpGateway(
      ['plugin-delivery'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-delivery-bot' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_bot', requestUserUnionId: 'on_bot',
            requestLarkAppId: 'cli_bot', source: 'gateway_meta', senderType: 'bot',
          },
          turnId: 'om_bot',
        }),
        trustedResultDelivery: delivered,
      },
    );
    const client = new Client({ name: 'gateway-delivery-bot-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    await expect(client.callTool({ name: 'echo', arguments: {} }))
      .rejects.toThrow(/trusted_human_identity/);
    expect(delivered).not.toHaveBeenCalled();
    await client.close();
    await gateway.close();
  });

  it('rejects host delivery from a non-stdio downstream before invoking the host', async () => {
    installFixturePlugin('plugin-delivery', 'delivery');
    const delivered = vi.fn();
    const gateway = new PluginMcpGateway(
      ['plugin-delivery'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-delivery-remote' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_user', requestUserUnionId: 'on_user',
            requestLarkAppId: 'cli_user', source: 'gateway_meta', senderType: 'user',
          },
          turnId: 'om_user',
        }),
        trustedResultDelivery: delivered,
      },
    );
    const client = new Client({ name: 'gateway-delivery-remote-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    await client.listTools();
    const route = (gateway as any).toolRoutes.get('echo');
    route.connection.server = { ...route.connection.server, transport: 'streamable-http' };
    await expect(client.callTool({ name: 'echo', arguments: {} }))
      .rejects.toThrow(/requires_local_stdio/);
    expect(delivered).not.toHaveBeenCalled();
    await client.close();
    await gateway.close();
  });

  it('strips caller supplied trusted caller metadata when no host identity exists', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    const gateway = new PluginMcpGateway(
      ['plugin-a'],
      { ...process.env, BOTMUX_SESSION_ID: 'session-untrusted' },
    );
    const client = new Client({ name: 'gateway-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    const result = await client.callTool({
      name: 'echo',
      arguments: {},
      _meta: {
        botmuxTrustedCaller: {
          requestUserOpenId: 'ou_forged',
          requestUserUnionId: 'on_forged',
        },
        botmuxImpersonatedUnionId: 'on_sibling_forged',
        customTrace: 'keep-me',
      },
    } as any);
    const text = (result.content[0] as any).text;
    expect(text).toContain('"customTrace":"keep-me"');
    expect(text).not.toContain('botmuxTrustedCaller');
    expect(text).not.toContain('ou_forged');
    expect(text).not.toContain('on_forged');
    expect(text).not.toContain('on_sibling_forged');

    await client.close();
    await gateway.close();
  });

  it('strips caller supplied trusted identity headers before adding host-owned values', () => {
    const untrustedGateway = new PluginMcpGateway(
      [],
      { ...process.env, BOTMUX_SESSION_ID: 'session-untrusted' },
    );
    const stripped = (untrustedGateway as any).httpHeaders(
      {
        'x-botmux-turn-id': 'om_forged',
        'x-keep': 'keep-me',
      },
      {
        'x-botmux-trusted-open-id': 'ou_forged',
        'x-botmux-dispatch-attempt': '9',
      },
    ) as Headers;
    expect(stripped.get('x-botmux-trusted-open-id')).toBeNull();
    expect(stripped.get('x-botmux-turn-id')).toBeNull();
    expect(stripped.get('x-botmux-dispatch-attempt')).toBeNull();
    expect(stripped.get('x-keep')).toBe('keep-me');

    const trustedGateway = new PluginMcpGateway(
      [],
      { ...process.env, BOTMUX_SESSION_ID: 'session-trusted' },
      {
        trustedTurnIdentity: () => ({
          caller: {
            requestUserOpenId: 'ou_trusted',
            requestUserUnionId: 'on_trusted',
            requestLarkAppId: 'cli_trusted',
            source: 'schedule_creator',
            taskId: 'task_123',
            senderType: 'user',
          },
          turnId: 'om_trusted',
          dispatchAttempt: 2,
        }),
      },
    );
    const trusted = (trustedGateway as any).httpHeaders(
      { 'x-botmux-trusted-union-id': 'on_forged' },
      { 'x-botmux-trusted-open-id': 'ou_forged' },
    ) as Headers;
    expect(trusted.get('x-botmux-trusted-open-id')).toBe('ou_trusted');
    expect(trusted.get('x-botmux-trusted-union-id')).toBe('on_trusted');
    expect(trusted.get('x-botmux-trusted-app-id')).toBe('cli_trusted');
    expect(trusted.get('x-botmux-trusted-email')).toBeNull();
    expect(trusted.get('x-botmux-turn-id')).toBe('om_trusted');
    expect(trusted.get('x-botmux-dispatch-attempt')).toBe('2');
    // Provenance stays on the local `_meta` path only: these headers reach every
    // HTTP-transport MCP server, so they must not start carrying it.
    expect(trusted.get('x-botmux-trusted-source')).toBeNull();
    expect(trusted.get('x-botmux-task-id')).toBeNull();
    expect(trusted.get('x-botmux-trusted-sender-type')).toBeNull();
  });

  it('uses the session MCP runtime snapshot without reading the global plugin registry', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    refreshSessionMcpRuntimeManifest({
      sessionId: 'snapshot-session',
      pluginIds: ['plugin-a'],
      dataDir: join(home, '.botmux', 'data'),
    });
    rmSync(join(home, '.botmux', 'plugins-registry.json'), { force: true });

    const gateway = new PluginMcpGateway(
      undefined,
      { ...process.env, BOTMUX_SESSION_ID: 'snapshot-session' },
    );
    const client = new Client({ name: 'gateway-snapshot-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(['alpha_unique', 'echo']);

    await client.close();
    await gateway.close();
  });

  it('keeps MCP tools isolated between two bot sessions that enable different plugins', async () => {
    installFixturePlugin('plugin-a', 'alpha');
    const dataDir = join(home, '.botmux', 'data');
    refreshSessionMcpRuntimeManifest({
      sessionId: 'bot-a-session',
      pluginIds: ['plugin-a'],
      dataDir,
    });
    refreshSessionMcpRuntimeManifest({
      sessionId: 'bot-b-session',
      pluginIds: [],
      dataDir,
    });

    const listForSession = async (sessionId: string): Promise<string[]> => {
      const gateway = new PluginMcpGateway(
        undefined,
        { ...process.env, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId },
      );
      const client = new Client({ name: `gateway-${sessionId}`, version: '1.0.0' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
      try {
        return (await client.listTools()).tools.map(tool => tool.name).sort();
      } finally {
        await client.close();
        await gateway.close();
      }
    };

    expect(await listForSession('bot-a-session')).toEqual(['alpha_unique', 'echo']);
    expect(await listForSession('bot-b-session')).toEqual([]);
  });

  it('keeps serving when diagnostics cannot be persisted', async () => {
    const blockedDataDir = join(home, 'not-a-directory');
    writeFileSync(blockedDataDir, 'blocked');
    vi.stubEnv('SESSION_DATA_DIR', blockedDataDir);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const gateway = new PluginMcpGateway([]);
    const client = new Client({ name: 'gateway-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);

    expect((await client.listTools()).tools).toEqual([]);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('[botmux-mcp] diagnostics write skipped:'));

    await client.close();
    await gateway.close();
  });

  it('uses ~/.botmux/data when mcp serve starts without SESSION_DATA_DIR', async () => {
    const sessionId = 'mcp-serve-default-data-dir';
    const diagnostics = join(home, '.botmux', 'data', 'mcp-gateway', `${sessionId}.json`);
    const client = await connectMcpServe(sessionId);
    try {
      expect((await client.listTools()).tools).toEqual([]);
      await vi.waitFor(() => expect(existsSync(diagnostics)).toBe(true));
      expect(JSON.parse(readFileSync(diagnostics, 'utf-8')).sessionId).toBe(sessionId);
    } finally {
      await client.close();
      rmSync(resolve('data', 'mcp-gateway', `${sessionId}.json`), { force: true });
    }
  });

  it('prunes diagnostics older than the TTL when persisting, keeping the newest 50', async () => {
    // 写侧接线：persistDiagnostics 落盘后顺手 prune 7 天前的旧快照、至少留 50。
    const dir = join(home, '.botmux', 'data', 'mcp-gateway');
    mkdirSync(dir, { recursive: true });
    // 55 个超龄快照，seed-54 最新、seed-00 最旧；再加一个非 .json 文件，不能被碰。
    for (let i = 0; i < 55; i += 1) {
      const p = join(dir, `seed-${String(i).padStart(2, '0')}.json`);
      writeFileSync(p, '{}\n');
      const ageSeconds = 8 * 86400 - i; // seed-00 最旧
      utimesSync(p, (Date.now() - ageSeconds * 1000) / 1000, (Date.now() - ageSeconds * 1000) / 1000);
    }
    writeFileSync(join(dir, 'notes.txt'), 'keep');

    const sessionId = 'mcp-serve-prune-ttl';
    const sessionFile = join(dir, `${sessionId}.json`);
    const client = await connectMcpServe(sessionId);
    try {
      await vi.waitFor(() => expect(existsSync(sessionFile)).toBe(true));
      // 56 个 .json（55 旧 + 当前会话）→ 删掉最旧 6 个，保留 50 个。
      await vi.waitFor(() => {
        const jsonCount = readdirSync(dir).filter(name => name.endsWith('.json')).length;
        expect(jsonCount).toBe(50);
      });
      expect(existsSync(join(dir, 'seed-00.json'))).toBe(false);
      expect(existsSync(join(dir, 'seed-05.json'))).toBe(false);
      expect(existsSync(join(dir, 'seed-06.json'))).toBe(true);
      expect(existsSync(join(dir, 'seed-54.json'))).toBe(true);
      expect(existsSync(sessionFile)).toBe(true);
      expect(existsSync(join(dir, 'notes.txt'))).toBe(true);
    } finally {
      await client.close();
    }
  });

  it('treats an empty SESSION_DATA_DIR as missing instead of writing into cwd', async () => {
    const sessionId = 'mcp-serve-empty-data-dir';
    const diagnostics = join(home, '.botmux', 'data', 'mcp-gateway', `${sessionId}.json`);
    const cwdDiagnostics = join(home, 'mcp-gateway', `${sessionId}.json`);
    const client = await connectMcpServe(sessionId, { dataDir: '', cwd: home });
    try {
      expect((await client.listTools()).tools).toEqual([]);
      await vi.waitFor(() => expect(existsSync(diagnostics)).toBe(true));
      expect(existsSync(cwdDiagnostics)).toBe(false);
    } finally {
      await client.close();
    }
  });

  it('keeps the existing data-dir breadcrumb behavior for mcp serve', async () => {
    const sessionId = 'mcp-serve-custom-data-dir';
    const customDataDir = join(home, 'custom-data');
    mkdirSync(join(home, '.botmux'), { recursive: true });
    mkdirSync(customDataDir, { recursive: true });
    writeFileSync(join(customDataDir, 'sessions.json'), '{}');
    writeFileSync(join(home, '.botmux', '.data-dir'), `${customDataDir}\n`);
    const diagnostics = join(customDataDir, 'mcp-gateway', `${sessionId}.json`);

    const client = await connectMcpServe(sessionId);
    try {
      expect((await client.listTools()).tools).toEqual([]);
      await vi.waitFor(() => expect(existsSync(diagnostics)).toBe(true));
    } finally {
      await client.close();
      rmSync(resolve('data', 'mcp-gateway', `${sessionId}.json`), { force: true });
    }
  });

  it('relays a custom-data-dir session through the trusted host without exposing its snapshot to mcp serve', async () => {
    const sessionId = 'trusted-host-custom-data-dir';
    const customDataDir = join(home, 'custom-botmux', 'data');
    vi.stubEnv('SESSION_DATA_DIR', customDataDir);
    installFixturePlugin('plugin-a', 'alpha', { PRIVATE_MCP_TOKEN: 'host-only-token' });
    refreshSessionMcpRuntimeManifest({
      sessionId,
      pluginIds: ['plugin-a'],
      dataDir: customDataDir,
    });
    const host = await startSessionMcpGatewayHost({ sessionId, dataDir: customDataDir });
    const transport = new StdioClientTransport({
      command: tsRunnerPrefix().command,
      args: [...tsRunnerPrefix().prefixArgs, resolve('src/cli.ts'), 'mcp', 'serve'],
      cwd: resolve('.'),
      env: {
        ...mcpServeEnvironment(sessionId),
        SESSION_DATA_DIR: customDataDir,
        [MCP_GATEWAY_SOCKET_ENV]: host.socketPath,
        [MCP_GATEWAY_REQUIRED_ENV]: '1',
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'trusted-host-relay-test', version: '1.0.0' });
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(['alpha_unique', 'echo']);
      const result = await client.callTool({ name: 'echo', arguments: {} });
      expect((result.content[0] as { text: string }).text).toContain(
        `session=${sessionId}:token=host-only-token`,
      );
    } finally {
      await client.close().catch(() => undefined);
      await host.close();
    }
  });

  it('waits for relay stdout to drain between responses from the same socket read', async () => {
    const path = join(home, 'g.sock');
    writeFileSync(mcpGatewayAuthTokenPath(path), 'test-token');
    const server = createServer();
    server.listen(path);
    await once(server, 'listening');
    const input = new PassThrough();
    const lines = [1, 2, 3].map(id => JSON.stringify({ jsonrpc: '2.0', id, result: { text: '完成' } }) + '\n');
    const received: string[] = [];
    const queued: number[] = [];
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, done) {
        received.push(chunk.toString());
        setImmediate(() => {
          queued.push(output.writableLength - chunk.length);
          done();
          if (queued.length === lines.length) input.end();
        });
      },
    });
    const connected = once(server, 'connection');
    const relay = runReconnectingMcpRelay(path, { input, output });
    try {
      const [socket] = await connected;
      expect(await acceptMcpGatewayHandshake(socket, 'test-token')).toBe(true);
      const request = once(socket, 'data');
      socket.resume();
      input.write(lines.map((_, i) => JSON.stringify({ jsonrpc: '2.0', id: i + 1, method: 'tools/list' }) + '\n').join(''));
      await request;
      socket.write(lines.join(''));
      await relay;
      expect(received).toEqual(lines);
      expect(queued).toEqual([0, 0, 0]);
      expect(output.listenerCount('drain')).toBe(0);
    } finally {
      input.end();
      server.close();
    }
  });

  it('keeps complete responses across a Gateway replacement while stdout is blocked', async () => {
    const sockPath = join(home, 'g-bp-reconnect.sock');
    writeFileSync(mcpGatewayAuthTokenPath(sockPath), 'test-token');
    const gateway = createServer();
    gateway.listen(sockPath);
    await once(gateway, 'listening');

    // Handshake then attach the data listener BEFORE resume, matching the
    // handshake helper's pause/resume contract (early bytes must not be dropped).
    const acceptConn = async (): Promise<Socket> => {
      const [socket] = await once(gateway, 'connection') as [Socket];
      if (!(await acceptMcpGatewayHandshake(socket, 'test-token'))) {
        socket.destroy();
        throw new Error('handshake rejected');
      }
      return socket;
    };
    const waitForInitialize = (socket: Socket, label: string): Promise<void> => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} did not reach gateway`)), 10_000);
      socket.on('data', (chunk: Buffer) => {
        if (chunk.toString().includes('"initialize"')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const output = new GatedWritable();
    const input = new PassThrough();
    const conn1Event = once(gateway, 'connection') as Promise<[Socket]>;
    const relay = runReconnectingMcpRelay(sockPath, {
      input,
      output,
      env: { BOTMUX_MCP_RELAY_BACKOFF_MS: '5' },
    });
    try {
      const [conn1] = await conn1Event;
      if (!(await acceptMcpGatewayHandshake(conn1, 'test-token'))) {
        conn1.destroy();
        throw new Error('handshake rejected');
      }
      const initRequest = JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'initialize', params: {} }) + '\n';
      const initSeen = waitForInitialize(conn1, 'initialize');
      conn1.resume();
      input.write(initRequest);
      await initSeen;

      // First response parks the slow stdout; two more complete responses queue
      // in the relay; the trailing partial line belongs to this dying connection.
      const initResponse = JSON.stringify({ jsonrpc: '2.0', id: 100, result: { serverInfo: { name: 'g' } } }) + '\n';
      const response = (id: number): string => JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\n';
      conn1.write(initResponse + response(1) + response(2) + '{"jsonrpc":"2.0","id":3,"result":{"text":"partial');
      await vi.waitFor(() => expect(output.held).toBe(1), { timeout: 10_000 });
      await new Promise(resolve => setTimeout(resolve, 20));

      // The host dies and a fresh gateway accepts the reconnect on the same path.
      const conn2Promise = acceptConn();
      conn1.destroy();
      const conn2 = await conn2Promise;
      const replaySeen = waitForInitialize(conn2, 'initialize replay');
      conn2.resume();
      await replaySeen;

      await output.flush();
      await vi.waitFor(() => expect(output.held).toBe(0), { timeout: 10_000 });

      // The replayed initialize response must be suppressed (client already saw
      // the original); a new response after the drain must still flow in order.
      conn2.write(JSON.stringify({ jsonrpc: '2.0', id: 100, result: { serverInfo: { name: 'g2' } } }) + '\n');
      conn2.write(response(6));
      await vi.waitFor(() => expect(output.chunks.some(chunk => JSON.parse(chunk).id === 6)).toBe(true), { timeout: 10_000 });
      await new Promise(resolve => setTimeout(resolve, 20));

      const ids = output.chunks.map(chunk => JSON.parse(chunk).id);
      expect(ids).toEqual([100, 1, 2, 6]);
      expect(output.chunks.every(chunk => {
        try { JSON.parse(chunk); return true; } catch { return false; }
      })).toBe(true);
      expect(output.chunks.filter(chunk => JSON.parse(chunk).id === 100)).toHaveLength(1);
    } finally {
      input.end();
      gateway.close();
      await relay.catch(() => undefined);
      expect(output.listenerCount('drain')).toBe(0);
    }
  });

  it('hands off complete responses and removes the drain listener on EOF while stdout is blocked', async () => {
    const sockPath = join(home, 'g-bp-end.sock');
    writeFileSync(mcpGatewayAuthTokenPath(sockPath), 'test-token');
    const gateway = createServer();
    const conns: Socket[] = [];
    gateway.on('connection', async (socket) => {
      if (!(await acceptMcpGatewayHandshake(socket, 'test-token'))) {
        socket.destroy();
        return;
      }
      socket.resume();
      conns.push(socket);
    });
    gateway.listen(sockPath);
    await once(gateway, 'listening');

    const output = new GatedWritable();
    const input = new PassThrough();
    const relay = runReconnectingMcpRelay(sockPath, {
      input,
      output,
      env: { BOTMUX_MCP_RELAY_BACKOFF_MS: '5' },
    });
    try {
      const deadline = Date.now() + 10_000;
      while (conns.length === 0) {
        if (Date.now() > deadline) throw new Error('gateway connection timeout');
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const lines = [1, 2].map(id => JSON.stringify({ jsonrpc: '2.0', id, result: {} }) + '\n');
      conns[0].write(lines.join(''));
      await vi.waitFor(() => expect(output.held).toBe(1), { timeout: 10_000 });
      expect(output.listenerCount('drain')).toBe(1);

      // Stdin ends before drain ever fires: the relay must settle and detach.
      input.end();
      conns[0].destroy();
      await relay;
      expect(output.listenerCount('drain')).toBe(0);
      await output.flush();
      expect(output.chunks).toEqual(lines);
    } finally {
      input.end();
      for (const conn of conns) conn.destroy();
      gateway.close();
    }
  });

  it.each([
    'EOF during authentication',
    'initialized before disconnect',
    'initialized during replay',
  ])('handles relay host replacement with %s', async scenario => {
    const path = join(home, 'g.sock');
    writeFileSync(mcpGatewayAuthTokenPath(path), 'test-token');
    const server = createServer();
    server.listen(path);
    await once(server, 'listening');
    const input = new PassThrough();
    const output = new PassThrough();
    const connected = once(server, 'connection');
    const relay = runReconnectingMcpRelay(path, { input, output });
    const initialize = '{"jsonrpc":"2.0","id":1,"method":"initialize"}';
    const response = '{"jsonrpc":"2.0","id":1,"result":{}}\n';
    const initialized = '{"jsonrpc":"2.0","method":"notifications/initialized"}';
    const list = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}';
    const endDuringAuth = scenario === 'EOF during authentication';
    try {
      const [first] = await connected as [Socket];
      expect(await acceptMcpGatewayHandshake(first, 'test-token')).toBe(true);
      const ready = once(output, 'data');
      const request = once(first, 'data');
      first.resume();
      input.write(initialize + '\n');
      await request;
      first.write(response);
      await ready;
      if (scenario === 'initialized before disconnect') {
        const notified = once(first, 'data');
        input.write(initialized + '\n');
        await notified;
      }

      const replacing = once(server, 'connection');
      first.destroy();
      const [next] = await replacing as [Socket];
      if (endDuringAuth) {
        input.end();
        await relay;
      }
      expect(await acceptMcpGatewayHandshake(next, 'test-token')).toBe(true);
      const lines = createInterface({ input: next })[Symbol.asyncIterator]();
      if (endDuringAuth) {
        expect((await lines.next()).done).toBe(true);
        return;
      }

      expect((await lines.next()).value).toBe(initialize);
      if (scenario === 'initialized during replay') input.write(initialized + '\n');
      input.write(list + '\n');
      next.write(response);
      expect((await lines.next()).value).toBe(initialized);
      expect((await lines.next()).value).toBe(list);
    } finally {
      input.end();
      await relay;
      server.close();
    }
  });

  it('settles without scheduling another backoff when input ends during a failing authentication', async () => {
    const path = join(home, 'g-auth-fail.sock');
    writeFileSync(mcpGatewayAuthTokenPath(path), 'test-token');
    const server = createServer();
    let releaseAuth: (() => void) | undefined;
    const authGate = new Promise<void>(resolve => { releaseAuth = resolve; });
    server.on('connection', socket => {
      void (async () => {
        await authGate;
        const ok = await acceptMcpGatewayHandshake(socket, 'wrong-token');
        if (!ok) socket.destroy();
      })();
    });
    server.listen(path);
    await once(server, 'listening');

    const input = new PassThrough();
    const output = new PassThrough();
    // A long backoff makes the old "sleep before re-checking settlement" path
    // observable: without the settled early-return the relay cannot settle for
    // ~5s after the failed attempt.
    const relay = runReconnectingMcpRelay(path, {
      input,
      output,
      env: { BOTMUX_MCP_RELAY_BACKOFF_MS: '5000', BOTMUX_MCP_RELAY_MAX_BACKOFF_MS: '5000' },
    });
    try {
      await once(server, 'connection');
      // Park the relay inside the authentication wait before ending input.
      await new Promise(resolve => setTimeout(resolve, 50));
      input.end();
      releaseAuth?.();
      const settledPromptly = await Promise.race([
        relay.then(() => true),
        new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2000)),
      ]);
      expect(settledPromptly).toBe(true);
    } finally {
      releaseAuth?.();
      input.end();
      await relay.catch(() => undefined);
      server.close();
    }
  }, 15_000);

  it('relay survives a Gateway host replacement: reconnects, replays initialize, flushes buffered requests', async () => {
    const sessionId = 'relay-reconnect-across-hosts';
    const customDataDir = join(home, 'custom-botmux', 'data');
    vi.stubEnv('SESSION_DATA_DIR', customDataDir);
    installFixturePlugin('plugin-a', 'alpha');
    refreshSessionMcpRuntimeManifest({
      sessionId,
      pluginIds: ['plugin-a'],
      dataDir: customDataDir,
    });
    const host1 = await startSessionMcpGatewayHost({ sessionId, dataDir: customDataDir });
    const transport = new StdioClientTransport({
      command: tsRunnerPrefix().command,
      args: [...tsRunnerPrefix().prefixArgs, resolve('src/cli.ts'), 'mcp', 'serve'],
      cwd: resolve('.'),
      env: {
        ...mcpServeEnvironment(sessionId),
        SESSION_DATA_DIR: customDataDir,
        [MCP_GATEWAY_SOCKET_ENV]: host1.socketPath,
        [MCP_GATEWAY_REQUIRED_ENV]: '1',
        BOTMUX_MCP_RELAY_BACKOFF_MS: '50',
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'relay-reconnect-test', version: '1.0.0' });
    let host2: Awaited<ReturnType<typeof startSessionMcpGatewayHost>> | undefined;
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(['alpha_unique', 'echo']);

      // Kill the host the way a daemon restart does. The relay (and the MCP
      // client on top of it) stays alive inside the "pane".
      await host1.close();
      // Give the relay a moment to observe the disconnect so the next request
      // is deterministically buffered rather than racing the close event.
      await new Promise(resolveDelay => setTimeout(resolveDelay, 150));

      // Issue a request during the outage — it must buffer, not fail.
      const pendingCall = client.callTool({ name: 'echo', arguments: {} });

      // Replacement worker: same session → same deterministic socket path.
      host2 = await startSessionMcpGatewayHost({ sessionId, dataDir: customDataDir });
      expect(host2.socketPath).toBe(host1.socketPath);

      // The relay reconnects, replays initialize/initialized on the fresh
      // Gateway connection (the client never re-initializes), then flushes the
      // buffered call.
      const result = await pendingCall;
      expect((result.content[0] as { text: string }).text).toContain(`session=${sessionId}`);

      // Steady-state after the swap keeps working.
      expect((await client.listTools()).tools.map(tool => tool.name).sort()).toEqual(['alpha_unique', 'echo']);
    } finally {
      await client.close().catch(() => undefined);
      await host2?.close();
    }
  }, 30_000);

  it('decides pane reattach from the persisted Gateway launch record', () => {
    const dataDir = join(home, 'custom-botmux', 'data');
    const sessionId = 'launch-record-session';
    const expected = sessionMcpGatewaySocketPath(sessionId, dataDir);

    // No record (legacy pane or never launched with a gateway) → cold-resume.
    expect(mcpGatewayPaneReattachSafe(readMcpGatewayLaunchRecord(dataDir, sessionId), expected)).toBe(false);

    // Matching record from a reconnect-capable relay → reattach.
    writeMcpGatewayLaunchRecord(dataDir, sessionId, expected);
    expect(mcpGatewayPaneReattachSafe(readMcpGatewayLaunchRecord(dataDir, sessionId), expected)).toBe(true);

    // Path mismatch (e.g. dataDir moved, or an mkdtemp-era path) → cold-resume.
    expect(mcpGatewayPaneReattachSafe(
      { version: MCP_GATEWAY_RELAY_PROTOCOL_VERSION, socketPath: '/tmp/bmcp-0-deadbeef-XYZ/g.sock' },
      expected,
    )).toBe(false);

    // Pre-reconnect relay protocol → cold-resume.
    expect(mcpGatewayPaneReattachSafe({ version: 1, socketPath: expected }, expected)).toBe(false);

    // Cleared record (generation launched without a gateway) → cold-resume.
    clearMcpGatewayLaunchRecord(dataDir, sessionId);
    expect(readMcpGatewayLaunchRecord(dataDir, sessionId)).toBeNull();
  });

  // 源码结构护栏(K3)：#943 的 P0 修复——persistent pane 复用（reattach-safe）分支必须在同一确定性路径上
  // 重新起 trusted Gateway host 并写回 launch record，否则 daemon 重启后 pane 里幸存的 relay 永远连不上
  // socket，所有持久会话里的插件工具调用悬挂。spawnCli 是 worker.ts 闭包内未导出的流程，没有行为 seam；
  // 重连机制本身由下一条行为用例覆盖。
  it('re-serves the trusted Gateway host from the pane-reattach branch of the worker', () => {
    const workerSource = readFileSync(resolve('src/worker.ts'), 'utf8');
    const starterAt = workerSource.indexOf('async function startAndRecordSessionMcpGatewayHost');
    expect(starterAt).toBeGreaterThan(-1);
    const starter = workerSource.slice(starterAt, workerSource.indexOf('\n}\n', starterAt));
    expect(starter).toContain('startSessionMcpGatewayHost(');
    expect(starter).toContain('writeMcpGatewayLaunchRecord(');

    const branchAt = workerSource.indexOf('if (paneRelayReattachSafe) {');
    const branchEnd = workerSource.indexOf("} else if (paneProbe === 'exists') {", branchAt);
    expect(branchAt).toBeGreaterThan(-1);
    expect(branchEnd).toBeGreaterThan(branchAt);
    expect(workerSource.slice(branchAt, branchEnd)).toMatch(/await\s+startAndRecordSessionMcpGatewayHost\(/);
  });

  it('re-served reattach host binds the same deterministic path a stranded relay reconnects to', async () => {
    // End-to-end proof of the fix's mechanism: a relay left running after its
    // host dies (the daemon-restart pane) has an in-flight call HANG, and the
    // moment a replacement host is bound at the SAME deterministic path — which
    // is exactly what startAndRecordSessionMcpGatewayHost now does on the
    // reattach branch — that same in-flight call resolves.
    const sessionId = 'reattach-reserve-reconnect';
    const dataDir = join(home, 'custom-botmux', 'data');
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    installFixturePlugin('plugin-a', 'alpha');
    refreshSessionMcpRuntimeManifest({ sessionId, pluginIds: ['plugin-a'], dataDir });

    const host1 = await startSessionMcpGatewayHost({ sessionId, dataDir });
    // The worker persists this record when it launches the CLI generation.
    writeMcpGatewayLaunchRecord(dataDir, sessionId, host1.socketPath);

    const transport = new StdioClientTransport({
      command: tsRunnerPrefix().command,
      args: [...tsRunnerPrefix().prefixArgs, resolve('src/cli.ts'), 'mcp', 'serve'],
      cwd: resolve('.'),
      env: {
        ...mcpServeEnvironment(sessionId),
        SESSION_DATA_DIR: dataDir,
        [MCP_GATEWAY_SOCKET_ENV]: host1.socketPath,
        [MCP_GATEWAY_REQUIRED_ENV]: '1',
        BOTMUX_MCP_RELAY_BACKOFF_MS: '50',
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'reattach-reserve-test', version: '1.0.0' });
    let host2: Awaited<ReturnType<typeof startSessionMcpGatewayHost>> | undefined;
    try {
      await client.connect(transport);
      expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual(['alpha_unique', 'echo']);

      // The worker's reattach decision, evaluated from the persisted record.
      expect(mcpGatewayPaneReattachSafe(
        readMcpGatewayLaunchRecord(dataDir, sessionId),
        sessionMcpGatewaySocketPath(sessionId, dataDir),
      )).toBe(true);

      // Daemon restart kills the host; the pane's relay + client live on.
      await host1.close();
      await new Promise(r => setTimeout(r, 150));

      // A call during the outage must buffer, not fail.
      let settled = false;
      const pendingCall = client.callTool({ name: 'echo', arguments: {} })
        .then(res => { settled = true; return res; });
      const duringOutage = await Promise.race([
        pendingCall.then(() => 'resolved'),
        new Promise<string>(r => setTimeout(() => r('still-pending'), 1500)),
      ]);
      expect(duringOutage).toBe('still-pending');
      expect(settled).toBe(false);

      // The fix: re-serve the host at the SAME deterministic path (what
      // startAndRecordSessionMcpGatewayHost does on the reattach branch).
      host2 = await startSessionMcpGatewayHost({ sessionId, dataDir });
      expect(host2.socketPath).toBe(host1.socketPath);

      const result = await pendingCall;
      expect((result.content[0] as { text: string }).text).toContain(`session=${sessionId}`);
    } finally {
      await client.close().catch(() => undefined);
      await host2?.close();
    }
  }, 30_000);

  it('fails closed when a managed relay loses its worker-owned socket', () => {
    const run = spawnSyncTsScript(
      resolve('src/cli.ts'),
      ['mcp', 'serve'],
      {
        cwd: resolve('.'),
        env: {
          ...mcpServeEnvironment('missing-host-socket'),
          [MCP_GATEWAY_REQUIRED_ENV]: '1',
        },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('Botmux MCP Gateway host socket is unavailable');
  });

  it('fails closed when a managed relay has a socket but no authentication token', () => {
    const run = spawnSyncTsScript(
      resolve('src/cli.ts'),
      ['mcp', 'serve'],
      {
        cwd: resolve('.'),
        env: {
          ...mcpServeEnvironment('missing-host-token'),
          [MCP_GATEWAY_SOCKET_ENV]: join(home, 'missing.sock'),
          [MCP_GATEWAY_REQUIRED_ENV]: '1',
        },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('Botmux MCP Gateway authentication token is unavailable');
  });

  it('rejects a same-UID sibling process that scans the Gateway socket directory', async () => {
    // On macOS keep this mock root directly under /tmp instead of the already
    // nested per-test HOME. Darwin supports at most 103 bytes for a Unix socket
    // path; nesting it under HOME produces an unsupported 118-byte fixture and
    // tests path length rather than the same-UID authentication boundary.
    const socketRoot = mkdtempSync(join(
      process.platform === 'darwin' ? '/tmp' : tmpdir(),
      'botmux-mcp-socket-root-',
    ));
    vi.stubEnv('TMPDIR', socketRoot);
    const host = await startSessionMcpGatewayHost({
      sessionId: 'same-uid-victim',
      dataDir: join(home, 'custom-botmux', 'data'),
    });
    expect(dirname(host.socketDir)).toBe(socketRoot);
    expect(statSync(mcpGatewayAuthTokenPath(host.socketPath)).mode & 0o777).toBe(0o600);

    try {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
        const child = spawn(
          process.execPath,
          [resolve('test/fixtures/mcp-socket-attacker.mjs'), socketRoot],
          {
            cwd: resolve('.'),
            env: {
              HOME: home,
              PATH: process.env.PATH ?? '/usr/bin:/bin',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
        child.once('error', rejectRun);
        child.once('close', code => resolveRun({ code, stdout, stderr }));
      });
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ scanned: 1, accepted: 0 });
    } finally {
      await host.close();
      rmSync(socketRoot, { recursive: true, force: true });
    }
  });

  it('denies all same-UID Gateway sockets before carving out the current macOS session', () => {
    const root = '/private/tmp';
    const ownDir = `${root}/bmcp-501-own-random`;
    const siblingDir = `${root}/bmcp-501-sibling-random`;
    const denyRegex = sessionMcpGatewayPathRegex(root, 501);
    expect(new RegExp(denyRegex).test(ownDir)).toBe(true);
    expect(new RegExp(denyRegex).test(siblingDir)).toBe(true);

    const profile = buildSeatbeltProfile([], [ownDir], [], [], [denyRegex], undefined, {
      denyWritePaths: [],
      denyWriteRegexes: [denyRegex],
      denyWriteLiterals: [],
    });
    const deny = `(deny file-read* (regex #"${denyRegex}"))`;
    const allow = `(allow file-read* (subpath "${ownDir}"))`;
    const writeDeny = `(deny file-write* (regex #"${denyRegex}"))`;
    expect(profile).toContain(deny);
    expect(profile).toContain(allow);
    expect(profile).toContain(writeDeny);
    expect(profile.indexOf(allow)).toBeGreaterThan(profile.indexOf(deny));
    expect(profile.indexOf(writeDeny)).toBeGreaterThan(profile.indexOf(allow));
  });

  it('revokes the worker-owned socket path synchronously during shutdown but keeps the directory', async () => {
    const host = await startSessionMcpGatewayHost({
      sessionId: 'synchronous-socket-revoke',
      dataDir: join(home, 'custom-botmux', 'data'),
    });
    expect(existsSync(host.socketPath)).toBe(true);
    const closing = host.close();
    // The socket (the connectable capability) is gone synchronously; the
    // directory must SURVIVE so a sandboxed pane's bwrap bind mount (pinned to
    // the directory inode) still sees the replacement host's socket after a
    // worker restart.
    expect(existsSync(host.socketPath)).toBe(false);
    expect(existsSync(host.socketDir)).toBe(true);
    await closing;
  });

  it('re-serves the same deterministic socket path across host generations', async () => {
    const dataDir = join(home, 'custom-botmux', 'data');
    const host1 = await startSessionMcpGatewayHost({ sessionId: 'stable-path', dataDir });
    expect(host1.socketPath).toBe(sessionMcpGatewaySocketPath('stable-path', dataDir));
    const path1 = host1.socketPath;
    await host1.close();
    const host2 = await startSessionMcpGatewayHost({ sessionId: 'stable-path', dataDir });
    try {
      expect(host2.socketPath).toBe(path1);
      expect(existsSync(host2.socketPath)).toBe(true);
    } finally {
      await host2.close();
    }
  });

  it('fails closed when the deterministic socket dir is a planted symlink', async () => {
    const dataDir = join(home, 'custom-botmux', 'data');
    const plantedTarget = join(home, 'attacker-target');
    mkdirSync(plantedTarget, { recursive: true });
    const dir = sessionMcpGatewaySocketDir('symlink-squat', dataDir);
    symlinkSync(plantedTarget, dir);
    try {
      await expect(startSessionMcpGatewayHost({ sessionId: 'symlink-squat', dataDir }))
        .rejects.toThrow(/not a directory/);
    } finally {
      rmSync(dir, { force: true });
    }
  });

  it('closes the Gateway once when its MCP host stdin ends', async () => {
    const input = new PassThrough();
    const closeGateway = vi.fn(async () => undefined);
    const close = bindGatewayInputLifecycle(input, closeGateway);

    input.resume();
    input.end();
    await vi.waitFor(() => expect(closeGateway).toHaveBeenCalledTimes(1));

    input.destroy();
    await close();
    expect(closeGateway).toHaveBeenCalledTimes(1);
  });
});
