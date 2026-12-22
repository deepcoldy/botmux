import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { PluginMcpGateway, type GatewayTrustedTurnIdentity } from '../src/core/plugins/mcp/gateway.js';
import { refreshSessionMcpRuntimeManifest, sessionMcpRuntimeManifestPath } from '../src/core/plugins/mcp/session-runtime.js';
import { prepareCliPluginGeneration } from '../src/core/plugins/cli-generation.js';
import { assertBytedcliLaunchSupported } from '../src/core/bytedcli-linux-containment.js';
import type { ProtectedMcpWorkerPolicy } from '../src/core/protected-mcp-capabilities.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { approvedReadOnlyTools, assertHostRestrictedMcpRuntime, isCurrentReadOnlyMcpExecution } from '../src/core/plugins/mcp/read-only-policy.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadBotConfigs } from '../src/bot-registry.js';
import { globalConfigPath, readGlobalConfig } from '../src/global-config.js';
import { resolveEffectivePluginIds } from '../src/core/plugins/effective.js';
import { readSessionMcpRuntimeManifest } from '../src/core/plugins/mcp/session-runtime.js';
import { startSessionProtectedHttpEgressHost } from '../src/core/protected-http-egress-host.js';
import { normalizeProtectedHttpEgressPolicy, protectedHttpEgressPolicyDigest } from '../src/core/protected-http-egress.js';

describe('restricted mixed MCP connections', () => {
  let home: string, dataDir: string, identity: GatewayTrustedTurnIdentity;
  let gateway: PluginMcpGateway | undefined, client: Client | undefined;
  let authorized: boolean;
  const tools = { reader: ['echo'] };
  const protectedMcpPolicy: ProtectedMcpWorkerPolicy = {
    capabilities: [{ id: 'fixture.actor-write.v1', allowedPluginIds: ['actor'], principal: 'verified-human-email', containmentProfile: 'local-stdio-secret-egress-guard-v1' }],
    protectedHomePaths: [], redactEnv: ['FIXTURE_SECRET'],
  };
  const egress = { id: 'fixture.platform-write.v1', targets: [{ scheme: 'https', host: 'upstream.example.test', port: 443, denyRoutes: [{ methods: ['POST'], path: '/update' }] }] };
  function install(id: string, protectedServer = false) {
    const source = join(home, id);
    mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({ name: `@botmux-ai/plugin-${id}`, version: '0.1.0', keywords: ['botmux-plugin'], botmux: { schemaVersion: 1, id } }));
    writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({ transport: 'stdio', command: [process.execPath, resolve(protectedServer ? 'test/fixtures/plugin-mcp-mixed-server.mjs' : 'test/fixtures/plugin-mcp-read-only-server.mjs'), home],
      ...(protectedServer ? { protectedCapability: 'fixture.actor-write.v1', protectedEgressPolicy: egress } : {}) }));
    installLocalPlugin(source);
  }
  function snapshot(policy = protectedMcpPolicy) {
    return refreshSessionMcpRuntimeManifest({ sessionId: 'mixed', pluginIds: ['reader', 'actor', 'unapproved', 'ordinary'], hostMcpEnabled: false, hostReadOnlyMcpTools: tools, protectedMcpPolicy: policy, dataDir });
  }
  async function connect(options: Record<string, unknown> = {}) {
    gateway = new PluginMcpGateway(undefined, { ...process.env, BOTMUX_SESSION_ID: 'mixed', SESSION_DATA_DIR: dataDir }, {
      readOnly: { tools, authorize: () => authorized }, protectedMcpPolicy, protectedEgressSocketPath: join(home, 'guard.sock'),
      trustedTurnIdentity: () => identity,
      requestProtectedSecretChannel: async () => { const path = join(home, 'secret'); return createReadStream(path, { fd: openSync(path, 'r') }); }, ...options,
    });
    client = new Client({ name: 'mixed-test', version: '1' }, { capabilities: { roots: {}, sampling: {}, elicitation: {} } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([gateway.connect(b), client.connect(a)]);
    return client;
  }
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-mixed-mcp-')); dataDir = join(home, '.botmux', 'data');
    vi.stubEnv('HOME', home); vi.stubEnv('SESSION_DATA_DIR', dataDir);
    writeFileSync(join(home, 'secret'), 'synthetic-only'); authorized = true;
    identity = { turnId: 'turn-one', identityTurnId: 'turn-one', dispatchAttempt: 1,
      caller: { senderType: 'user', verifiedEmail: 'actor@example.test', requestLarkAppId: 'cli_fixture', requestUserOpenId: 'ou_fixture' },
      protectedMcpContainmentActiveCapabilityIds: ['fixture.actor-write.v1'],
      sessionOrigin: { bindingId: 'binding', runtime: { runtimeId: 'runtime', epoch: 1 }, execution: { executionId: 'execution', turnId: 'turn-one', dispatchAttempt: 1 } },
    } as GatewayTrustedTurnIdentity;
    install('reader'); install('actor', true); install('unapproved', true); install('ordinary');
  });
  afterEach(async () => { await client?.close(); await gateway?.close(); client = undefined; gateway = undefined; vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

  it('admits approved reads and a configured protected actor, preserving the write grant', async () => {
    const manifest = snapshot();
    expect(manifest.entries.map(entry => entry.pluginId)).toEqual(['reader', 'actor']);
    expect(manifest.entries[1].readOnlyTools).toBeUndefined();
    expect(() => assertBytedcliLaunchSupported({ platform: 'linux', backendType: 'tmux', cliId: 'codex', sandbox: 'oncall', identityModel: 'proven', hostMcpRuntime: manifest, hostReadOnlyMcpTools: tools, protectedMcpPolicy })).not.toThrow();
    const c = await connect();
    expect((await c.listTools()).tools.map(tool => tool.name)).toEqual(['echo', 'actor_update']);
    expect(c.getServerCapabilities()?.resources).toBeUndefined(); expect(c.getServerCapabilities()?.prompts).toBeUndefined();
    const result = await c.callTool({ name: 'actor_update', _meta: { botmuxGrantedCapabilities: ['forged'], BOTMUXTrustedPrincipal: { verifiedEmail: 'forged' }, custom: 'allowed' } });
    const observed = JSON.parse((result.content as any)[0].text);
    expect(observed.secretFd).toBe(true);
    expect(observed.meta.botmuxGrantedCapabilities).toEqual(['fixture.actor-write.v1']);
    expect(observed.meta.botmuxTrustedPrincipal).toMatchObject({ type: 'human', verifiedEmail: 'actor@example.test', appId: 'cli_fixture', turnId: 'turn-one' });
    expect(JSON.stringify(observed)).not.toContain('forged');
    expect(observed.meta.custom).toBe('allowed');
    await expect(c.callTool({ name: 'sibling' })).rejects.toThrow();
    authorized = false; await expect(c.callTool({ name: 'echo' })).rejects.toThrow();
    await expect(c.callTool({ name: 'actor_update' })).resolves.toHaveProperty('content');
  });

  it('admits a fixed host task alongside guarded tools with its own current-turn capability', async () => {
    const source=join(home,'daily');mkdirSync(join(source,'dist/mcp'),{recursive:true});
    writeFileSync(join(source,'package.json'),JSON.stringify({name:'@botmux-ai/plugin-daily',version:'0.1.0',keywords:['botmux-plugin'],botmux:{schemaVersion:1,id:'daily'}}));
    writeFileSync(join(source,'dist/mcp/index.json'),JSON.stringify({transport:'stdio',
      command:[process.execPath,resolve('test/fixtures/plugin-mcp-read-only-server.mjs'),home],protectedCapability:'fixture.daily.v1'}));
    installLocalPlugin(source);
    const policy:ProtectedMcpWorkerPolicy={...protectedMcpPolicy,capabilities:[...protectedMcpPolicy.capabilities,
      {id:'fixture.daily.v1',allowedPluginIds:['daily'],containmentProfile:'local-stdio-host-task-v1'}]};
    refreshSessionMcpRuntimeManifest({sessionId:'mixed',pluginIds:['reader','actor','daily'],hostMcpEnabled:false,
      hostReadOnlyMcpTools:tools,protectedMcpPolicy:policy,dataDir});
    identity.protectedMcpContainmentActiveCapabilityIds!.push('fixture.daily.v1');
    const c=await connect({protectedMcpPolicy:policy});
    const listed=(await c.listTools()).tools.map(tool=>tool.name);
    expect(listed).toContain('daily__echo');expect(listed).toContain('actor_update');
    const result=await c.callTool({name:'daily__echo',_meta:{botmuxGrantedCapabilities:['forged']}});
    const observed=JSON.parse((result.content as any)[0].text);
    expect(observed.meta.botmuxGrantedCapabilities).toEqual(['fixture.daily.v1']);
    identity.protectedMcpContainmentActiveCapabilityIds=['fixture.actor-write.v1'];
    await expect(c.callTool({name:'daily__echo'})).rejects.toThrow(/protected_current_turn_required/);
  });

  it('the worker revokes cached host-task authority when its real guard closes or changes digest', async () => {
    const policy=normalizeProtectedHttpEgressPolicy(egress)!;
    const guard=await startSessionProtectedHttpEgressHost({policy,policyDigest:protectedHttpEgressPolicyDigest(policy),
      socketDir:join(home,'live-guard'),forward:async()=>({status:200,headers:{},body:Buffer.alloc(0)})});
    const expected=guard.policyDigest;
    const current=loadWorkerFunction('currentGatewayTrustedTurnIdentity',{
      activeTurnAuthority:{identity:()=>identity},workerSessionEventScope:undefined,currentBotmuxTurnId:identity.turnId,
      currentBotmuxLinkRefMode:undefined,localProtectedMcpContainmentActiveCapabilityIds:['fixture.daily.v1'],
      lastInitConfig:{protectedHttpEgressPolicy:{policyDigest:expected}},sessionProtectedHttpEgressHost:guard,
      workerHasInternalTaskExecution:()=>false,currentInternalTaskAuthority:undefined,
    });
    try{
      expect(current().protectedMcpContainmentActiveCapabilityIds).toEqual(['fixture.daily.v1']);
      guard.policyDigest='changed';expect(current().protectedMcpContainmentActiveCapabilityIds).toEqual([]);
      guard.policyDigest=expected;expect(current().protectedMcpContainmentActiveCapabilityIds).toEqual(['fixture.daily.v1']);
      const closing=guard.close();expect(current().protectedMcpContainmentActiveCapabilityIds).toEqual([]);await closing;
      expect(current().protectedMcpContainmentActiveCapabilityIds).toEqual([]);
    }finally{await guard.close();}
  });
  it('passes the configured protected policy through CLI generation', () => {
    prepareCliPluginGeneration({ sessionId: 'mixed', bot: { larkAppId: 'cli_fixture', plugins: ['reader', 'actor'] }, dataDir, cliId: 'codex', adapter: { id: 'codex' } as any,
      workingDir: home, prompt: '', replacesPriorGeneration: true, promptInjection: 'none', hostMcpEnabled: false, hostReadOnlyMcpTools: tools, protectedMcpPolicy });
    const manifest = JSON.parse(readFileSync(join(dataDir, 'sessions', 'mixed', 'plugin-mcp-runtime.json'), 'utf8'));
    expect(manifest.entries.map((entry: any) => entry.pluginId)).toEqual(['reader', 'actor']);
  });
  it.each(['unconfigured', 'unsupported', 'guardless'])('fails closed for %s protected capability admission', mode => {
    const policy = structuredClone(protectedMcpPolicy);
    if (mode === 'unconfigured') policy.capabilities = [];
    if (mode === 'unsupported') policy.capabilities[0].containmentProfile = 'unsupported' as any;
    if (mode === 'guardless') {
      const path = join(home, '.botmux', 'plugins', 'actor', 'private', 'mcp.json');
      // The install's host-only descriptor is the authority used by generation.
      const descriptor = JSON.parse(readFileSync(path, 'utf8')); delete descriptor.server.protectedEgressPolicy; writeFileSync(path, JSON.stringify(descriptor));
    }
    expect(snapshot(policy).entries.map(entry => entry.pluginId)).toEqual(['reader']);
  });
  it.each(['secret', 'guard'])('keeps protected tools unavailable without the active %s channel', async unavailable => {
    expect(snapshot().entries.map(entry => entry.pluginId)).toEqual(['reader', 'actor']);
    const c = await connect(unavailable === 'secret' ? { requestProtectedSecretChannel: async () => { throw new Error('unavailable'); } } : { protectedEgressSocketPath: undefined });
    expect((await c.listTools()).tools.map(tool => tool.name)).toEqual(['echo']);
    await expect(c.callTool({ name: 'actor_update' })).rejects.toThrow();
    expect(existsSync(join(home, 'dispatched'))).toBe(false);
  });
  it.each(['bot', 'scheduled', 'stale-identity', 'missing-containment', 'idle'])('rejects a protected dispatch for %s without granting authority', async mode => {
    snapshot(); const c = await connect(); await c.listTools();
    if (mode === 'bot') identity.caller!.senderType = 'bot';
    if (mode === 'scheduled') identity.caller!.source = 'task';
    if (mode === 'stale-identity') identity.identityTurnId = 'older';
    if (mode === 'missing-containment') identity.protectedMcpContainmentActiveCapabilityIds = [];
    if (mode === 'idle') identity.sessionOrigin = undefined;
    await expect(c.callTool({ name: 'actor_update', _meta: { botmuxGrantedCapabilities: ['fixture.actor-write.v1'] } })).rejects.toThrow();
    expect(existsSync(join(home, 'dispatched'))).toBe(false);
  });
  it('rejects a protected dispatch after the host revokes that connection', async () => {
    snapshot(); let allowed = true;
    const c = await connect({ readOnly: { tools, authorize: () => true, authorizeProtected: () => allowed } });
    await c.listTools(); allowed = false;
    await expect(c.callTool({ name: 'actor_update' })).rejects.toThrow();
    expect(existsSync(join(home, 'dispatched'))).toBe(false);
  });
  it.each(['permission', 'turn', 'epoch', 'execution', 'containment', 'principal'])('withholds a dispatched write result after %s changes without reporting a definitive rejection', async change => {
    snapshot(); let allowed = true;
    const c = await connect({ readOnly: { tools, authorize: () => true, authorizeProtected: () => allowed } });
    const pending = c.callTool({ name: 'actor_update', arguments: { mode: 'hold' } });
    const outcome = pending.then(value => ({ value }), error => ({ error }));
    const deadline = Date.now() + 3000;
    while (!existsSync(join(home, 'dispatched')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    expect(existsSync(join(home, 'dispatched'))).toBe(true);
    if (change === 'permission') allowed = false;
    if (change === 'turn') identity = { ...identity, turnId: 'turn-two' };
    if (change === 'epoch') identity.sessionOrigin!.runtime!.epoch = 2;
    if (change === 'execution') identity.sessionOrigin!.execution!.executionId = 'new-execution';
    if (change === 'containment') identity.protectedMcpContainmentActiveCapabilityIds = [];
    if (change === 'principal') identity.caller!.verifiedEmail = 'other@example.test';
    writeFileSync(join(home, 'release'), '1');
    const result = await outcome;
    expect(result).toHaveProperty('error');
    expect((result as any).error.code).not.toBe(-32601);
    expect((result as any).error.code).not.toBe(-32602);
  });
  it('forbids host delivery from the protected connection in a mixed gateway', async () => {
    snapshot(); const deliver = vi.fn(); const c = await connect({ trustedResultDelivery: deliver });
    await expect(c.callTool({ name: 'actor_update', arguments: { mode: 'delivery' } })).rejects.toThrow(/delivery/);
    expect(deliver).not.toHaveBeenCalled();
  });
  it.each(['disabled', 'plugin', 'profile', 'principal', 'bot'])('real worker rejects live protected %s config revocation inside the cache TTL', async mode => {
    snapshot(); const bots = join(home, 'bots.json'); vi.stubEnv('BOTS_CONFIG', bots);
    writeFileSync(bots, JSON.stringify([{ larkAppId: 'cli_fixture', larkAppSecret: 'synthetic', plugins: ['reader', 'actor'] }]));
    const global = { protectedMcpCapabilities: { 'fixture.actor-write.v1': { enabled: true, allowedPluginIds: ['actor'], principal: 'verified-human-email', secret: { source: 'file', path: '.secrets/fixture' }, containmentProfile: 'local-stdio-secret-egress-guard-v1' } } };
    writeFileSync(globalConfigPath(), JSON.stringify(global)); readGlobalConfig();
    const scope = new WorkerSessionEventScope({ appId: 'cli_fixture', sessionId: 'mixed' }, { workerId: 'worker', generation: 1 });
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, identity.sessionOrigin!.runtime!);
    identity.sessionOrigin!.bindingId = binding.bindingId;
    scope.noteAdmission({ ref: identity.sessionOrigin!.execution!, runtime: binding.runtime!, phase: 'accepted' });
    let captured: any;
    await loadWorkerFunction<any>('startAndRecordSessionMcpGatewayHost', {
      lastInitConfig: { larkAppId: 'cli_fixture', bytedcliContainment: { hostReadOnlyMcpTools: tools }, protectedMcpPolicy }, config: { session: { dataDir } },
      workerSessionEventScope: scope, isCurrentReadOnlyMcpExecution, readSessionMcpRuntimeManifest, assertHostRestrictedMcpRuntime,
      approvedReadOnlyTools, readOnlyMcpToolsForInit: (cfg: any, global: any) => global.bytedcliBroker?.hostReadOnlyMcpTools ?? cfg.bytedcliContainment?.hostReadOnlyMcpTools, loadBotConfigs, resolveEffectivePluginIds, readGlobalConfig, currentGatewayTrustedTurnIdentity: () => identity, refreshGatewayInternalTaskIdentity: async () => identity,
      deliverPluginResultThroughHost: () => {}, log: () => {}, writeMcpGatewayLaunchRecord: () => {},
      startSessionMcpGatewayHost: async (opts: any) => { captured = opts; return { socketPath: 'fixture' }; },
    })('mixed');
    const authorize = captured.readOnly.authorizeProtected;
    expect(authorize('actor', 'fixture.actor-write.v1', identity)).toBe(true);
    const capability = global.protectedMcpCapabilities['fixture.actor-write.v1'];
    if (mode === 'disabled') capability.enabled = false;
    if (mode === 'plugin') capability.allowedPluginIds = ['other'];
    if (mode === 'profile') capability.containmentProfile = 'local-stdio-secret-v1';
    if (mode === 'principal') delete (capability as any).principal;
    if (mode === 'bot') writeFileSync(bots, '[]');
    writeFileSync(globalConfigPath(), JSON.stringify(global));
    expect(authorize('actor', 'fixture.actor-write.v1', identity)).toBe(false);
  });
  it.each(['cancelled', 'queued', 'succeeded', 'stale-runtime'])('worker withholds protected containment evidence for a %s mixed execution', phase => {
    const scope = new WorkerSessionEventScope({ appId: 'cli_fixture', sessionId: 'mixed' }, { workerId: 'worker', generation: 1 });
    const binding = scope.beginRuntime(); scope.assign(binding.bindingId, identity.sessionOrigin!.runtime!);
    const execution = identity.sessionOrigin!.execution!;
    scope.rememberObservedExecution(binding.bindingId, binding.runtime!, execution);
    scope.noteAdmission({ ref: execution, runtime: binding.runtime!, phase: phase === 'stale-runtime' ? 'accepted' : phase });
    if (phase === 'stale-runtime') { const next = scope.beginRuntime(); scope.assign(next.bindingId, { runtimeId: 'new-runtime', epoch: 2 }); }
    const run = loadWorkerFunction<any>('currentGatewayTrustedTurnIdentity', {
      activeTurnAuthority: { identity: () => identity }, workerSessionEventScope: scope, currentBotmuxTurnId: identity.turnId,
      localProtectedMcpContainmentActiveCapabilityIds: ['fixture.actor-write.v1'], currentBotmuxLinkRefMode: undefined,
      lastInitConfig: { bytedcliContainment: {} }, isCurrentReadOnlyMcpExecution, workerHasInternalTaskExecution: () => false, currentInternalTaskAuthority: undefined,
    });
    expect(run().protectedMcpContainmentActiveCapabilityIds).toEqual([]);
  });
  it('rejects an unapproved protected entry in a previously generated private snapshot', () => {
    const manifest = snapshot(); manifest.entries[1].pluginId = 'unapproved';
    writeFileSync(sessionMcpRuntimeManifestPath('mixed', dataDir), JSON.stringify(manifest));
    expect(() => new PluginMcpGateway(undefined, { BOTMUX_SESSION_ID: 'mixed', SESSION_DATA_DIR: dataDir }, { readOnly: { tools, authorize: () => true }, protectedMcpPolicy })).toThrow(/unapproved/);
  });
  it('revalidates the protected frozen tree at gateway startup', () => {
    snapshot(); symlinkSync('index.json', join(home, '.botmux', 'plugins', 'actor', 'dist', 'mcp', 'link'));
    expect(() => new PluginMcpGateway(undefined, { BOTMUX_SESSION_ID: 'mixed', SESSION_DATA_DIR: dataDir }, { readOnly: { tools, authorize: () => true }, protectedMcpPolicy })).toThrow(/frozen/);
  });
});
