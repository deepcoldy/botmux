import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CreateMessageRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { pluginHome } from '../src/core/plugins/paths.js';
import { PluginMcpGateway, type GatewayTrustedTurnIdentity, type GatewayTrustedResultDeliveryHandler } from '../src/core/plugins/mcp/gateway.js';
import { startSessionMcpGatewayHost } from '../src/core/plugins/mcp/host.js';
import { readMcpGatewayAuthToken, sendMcpGatewayHandshake } from '../src/core/plugins/mcp/socket-auth.js';
import { refreshSessionMcpRuntimeManifest } from '../src/core/plugins/mcp/session-runtime.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';
import { hostResultDeliveryId, protectedResultEgressPolicy } from '../src/core/plugins/mcp/result-egress-policy.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { createHash } from 'node:crypto';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { ProtectedMcpTurnLifetime } from '../src/core/plugins/mcp/protected-turn-lifetime.js';
import { trustedCallerForScheduledTask } from '../src/core/scheduled-turn-provenance.js';
import type { ScheduledTask, Session } from '../src/types.js';
import { recordScheduledProtectedHandoffUnknown, settleScheduledSend } from '../src/core/scheduled-send.js';

const CANARY = 'PRIVATE_RESULT_CANARY_82719';
const SUBMITTED = { content: [{ type: 'text', text: '{"status":"submitted"}' }] };

describe('host-required MCP result isolation', () => {
  let home: string;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-result-egress-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', join(home, 'data'));
    vi.stubEnv('BOTMUX_SESSION_ID', 'result-egress-test');
  });

  afterEach(async () => {
    vi.useRealTimers();
    for (const close of closers.splice(0).reverse()) await close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  function install(pluginId = 'test-plugin') {
    const source = join(home, pluginId);
    mkdirSync(join(source, 'dist', 'mcp'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: `@botmux-ai/plugin-${pluginId}`, version: '0.1.0', type: 'module',
      keywords: ['botmux-plugin'], botmux: { schemaVersion: 1, id: pluginId },
    }));
    writeFileSync(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
      transport: 'stdio', command: [process.execPath, resolve('test/fixtures/plugin-mcp-result-egress-canary.mjs')],
    }));
    installLocalPlugin(source);
  }

  function identity(): GatewayTrustedTurnIdentity {
    return { turnId: 'human-turn', identityTurnId: 'human-turn', caller: {
      senderType: 'user', requestUserUnionId: 'on_human', requestLarkAppId: 'cli_host',
    } };
  }

  function scheduledIdentity(claimed = false): GatewayTrustedTurnIdentity {
    const task = { id: 'synthetic_task', ownerOpenId: 'ou_creator', ownerUnionId: 'on_creator',
      ...(claimed ? { runAsClaim: { openId: 'ou_claimant', unionId: 'on_claimant',
        larkAppId: 'cli_host', claimedAt: '2001-01-01T00:00:00.000Z' } } : {}) } as ScheduledTask;
    const turnId = `schedule:${task.id}:00000000-0000-4000-8000-000000000001`;
    return { turnId, identityTurnId: turnId, caller: trustedCallerForScheduledTask(task, 'cli_host') };
  }

  async function setup(overrides: ConstructorParameters<typeof PluginMcpGateway>[2] = {}, pluginIds = ['test-plugin'], toolTimeoutMs?: number) {
    for (const pluginId of pluginIds) if (!existsSync(join(home, pluginId))) install(pluginId);
    const delivered = vi.fn<GatewayTrustedResultDeliveryHandler>(async ({ delivery }) => ({ delivered: true as const, deliveryId: delivery.deliveryId, fileCount: 7, messageIds: ['om_safe'] }));
    const status = vi.fn(async () => ({ status: 'delivered' as const, deliveryId: 'delivery_canary_001', attachmentCount: 7, messageIds: ['om_safe'] }));
    if (toolTimeoutMs !== undefined) refreshSessionMcpRuntimeManifest({
      sessionId: process.env.BOTMUX_SESSION_ID!, dataDir: join(home, 'data'), pluginIds,
      pluginRuntime: Object.fromEntries(pluginIds.map(pluginId => [pluginId, { toolTimeoutMs }])),
    });
    const gateway = new PluginMcpGateway(toolTimeoutMs === undefined ? pluginIds : undefined, process.env, {
      resultEgressPolicy: { 'test-plugin': ['sensitive'] },
      trustedTurnIdentity: identity, trustedResultDelivery: delivered, trustedResultStatus: status,
      protectedResultDeliveryAvailable: () => true, ...overrides,
    });
    const notifications: unknown[] = [];
    const sampling = vi.fn();
    const client = new Client({ name: 'egress-test', version: '1' }, { capabilities: { sampling: {} } });
    client.setRequestHandler(CreateMessageRequestSchema, sampling);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const send = serverTransport.send.bind(serverTransport);
    serverTransport.send = async message => {
      if ('method' in message) notifications.push(message);
      return send(message);
    };
    closers.push(() => gateway.close(), () => client.close());
    await Promise.all([gateway.connect(serverTransport), client.connect(clientTransport)]);
    await client.listTools();
    return { client, gateway, delivered, status, notifications, sampling };
  }

  it.each([0, 2])('keeps detached execution timing and %i files out of both status routes', async fixtureFiles => {
    let actor = identity();
    const lifetime = new ProtectedMcpTurnLifetime({currentIdentity:() => actor});
    const overrides = {
      resultEgressPolicy: protectedResultEgressPolicy(true),
      protectedCallLifetime: (call: Parameters<ProtectedMcpTurnLifetime['begin']>[0]) => lifetime.begin(call),
      trustedTurnIdentity: () => actor,
    };
    const { client, delivered, status, notifications } = await setup(overrides, ['data-mcp'], 10_000);
    const submit = client.callTool({name:'deliver_query_result_for_user', arguments:{
      mode:'blind-wait', fixtureFiles, analysis_program:{language:'python',source:'pass'},
    }});
    expect(await submit).toEqual(SUBMITTED);
    expect(delivered).not.toHaveBeenCalled();
    const installedHome = pluginHome('data-mcp');
    await vi.waitFor(() => expect(existsSync(join(installedHome,'caller.json'))).toBe(true));
    const caller = JSON.parse(readFileSync(join(installedHome,'caller.json'),'utf8'));
    expect(caller.hostCapabilities).toContain('data_mcp_blind_program_v1');
    const checkBoth = async (current: Client, delivery_id = 'delivery_canary_001') => {
      expect(await current.callTool({name:'get_query_delivery_status_for_user'})).toEqual(SUBMITTED);
      expect(await current.callTool({name:'botmux_result_delivery_status',arguments:{plugin_id:'data-mcp',delivery_id}}))
        .toEqual(SUBMITTED);
    };
    await checkBoth(client);
    const started = readFileSync(join(installedHome,'executed'),'utf8');
    expect(await client.callTool({name:'deliver_query_result_for_user',arguments:{
      analysis_program:{language:'python',source:'pass'},
    }})).toEqual(SUBMITTED);
    expect(readFileSync(join(installedHome,'executed'),'utf8')).toBe(started);
    writeFileSync(join(installedHome,'release'),'released');
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1));
    const message = delivered.mock.calls[0]![0].delivery;
    expect(message.deliveryId).toMatch(/^host_program_[0-9a-f]{64}$/);
    expect(message.files?.length ?? 0).toBe(fixtureFiles);
    await checkBoth(client,message.deliveryId);
    expect(status).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);

    expect(await client.callTool({name:'continue_query_result_for_user',arguments:{mode:'capture-caller'}})).toEqual(SUBMITTED);
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(2));
    const ordinaryCaller = JSON.parse(readFileSync(join(installedHome,'caller.json'),'utf8'));
    expect(ordinaryCaller.hostCapabilities).not.toContain('data_mcp_blind_program_v1');

    const restarted = await setup(overrides, ['data-mcp'], 10_000);
    await checkBoth(restarted.client, message.deliveryId);
    actor = { ...actor, dispatchAttempt:2 };
    expect(await restarted.client.callTool({name:'deliver_query_result_for_user',arguments:{
      analysis_program:{language:'python',source:'pass'},
    }})).toEqual(SUBMITTED);
    expect(restarted.delivered).not.toHaveBeenCalled();
    actor = { ...actor, turnId:'human-new', identityTurnId:'human-new' };
    expect(await restarted.client.callTool({name:'continue_query_result_for_user'})).toEqual(SUBMITTED);
    expect(await restarted.client.callTool({name:'get_query_delivery_status_for_user'})).toEqual({
      content:[{type:'text',text:'{"status":"delivered"}'}],
    });
    expect(await restarted.client.callTool({name:'botmux_result_delivery_status',arguments:{
      plugin_id:'data-mcp',delivery_id:message.deliveryId,
    }})).toEqual(SUBMITTED);
  });

  it('keeps an admitted result alive across relay disconnect and reconnect', async () => {
    install('data-mcp');
    const actor = identity();
    const lifetime = new ProtectedMcpTurnLifetime({ currentIdentity: () => actor });
    const dataDir = join(home, 'data');
    const sessionId = process.env.BOTMUX_SESSION_ID!;
    refreshSessionMcpRuntimeManifest({
      sessionId, dataDir, pluginIds: ['data-mcp'], pluginRuntime: { 'data-mcp': { toolTimeoutMs: 10_000 } },
    });
    const delivered = vi.fn<GatewayTrustedResultDeliveryHandler>(async ({ delivery }) => ({
      delivered: true, deliveryId: delivery.deliveryId, fileCount: 0, messageIds: ['om_fixture'],
    }));
    const host = await startSessionMcpGatewayHost({
      dataDir, sessionId, resultEgressPolicy: protectedResultEgressPolicy(true),
      trustedTurnIdentity: () => actor,
      protectedCallLifetime: call => lifetime.begin(call),
      protectedResultDeliveryAvailable: () => true,
      trustedResultStatus: async () => ({ status: 'not_found' }),
      trustedResultDelivery: delivered,
    });
    closers.push(() => host.close());
    const connect = async () => {
      const socket = createConnection(host.socketPath);
      closers.push(async () => { socket.destroy(); });
      await once(socket, 'connect');
      await sendMcpGatewayHandshake(socket, readMcpGatewayAuthToken(host.socketPath));
      const client = new Client({ name: 'protected-result-test', version: '1' });
      await client.connect(new StdioServerTransport(socket, socket));
      return { client, socket };
    };
    const first = await connect();
    expect(await first.client.callTool({
      name: 'deliver_query_result_for_user', arguments: {
        mode: 'blind-wait', analysis_program: { language: 'python', source: 'pass' },
      },
    })).toEqual(SUBMITTED);
    const installedHome = pluginHome('data-mcp');
    await vi.waitFor(() => expect(existsSync(join(installedHome, 'caller.json'))).toBe(true));
    first.socket.destroy();
    const replacement = await connect();
    // Exercise beyond stdio's graceful downstream shutdown window.
    await new Promise(resolve => setTimeout(resolve, 4_200));
    expect(lifetime.holds(actor.turnId)).toBe(true);
    expect(delivered).not.toHaveBeenCalled();
    expect(await replacement.client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual(SUBMITTED);
    writeFileSync(join(installedHome, 'release'), 'released');
    await vi.waitFor(() => expect(delivered).toHaveBeenCalledTimes(1));
    expect(delivered.mock.calls[0]![0].delivery.markdown).toContain(CANARY);
    expect(await replacement.client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual(SUBMITTED);
  }, 15_000);

  it('fails before dispatching a program when no trusted background lease exists', async () => {
    const { client, delivered } = await setup({resultEgressPolicy:protectedResultEgressPolicy(true)}, ['data-mcp']);
    await expect(client.callTool({name:'deliver_query_result_for_user',
      arguments:{analysis_program:{language:'python',source:'pass'}}})).rejects.toThrow('protected_result_unavailable');
    expect(existsSync(join(pluginHome('data-mcp'),'executed'))).toBe(false);
    expect(delivered).not.toHaveBeenCalled();
  });

  it.each([
    { protectedResultDeliveryAvailable: () => false },
    { trustedResultDelivery: undefined },
    { trustedResultStatus: undefined },
    { trustedTurnIdentity: () => undefined },
    { trustedTurnIdentity: () => ({ ...identity(), caller: { ...identity().caller!, requestUserUnionId: undefined } }) },
    { trustedTurnIdentity: () => ({ ...identity(), caller: { ...identity().caller!, requestLarkAppId: undefined } }) },
    { trustedTurnIdentity: () => ({ ...identity(), caller: { ...identity().caller!, requestUserUnionId: 'not-a-union-id' } }) },
    { trustedTurnIdentity: () => ({ ...identity(), caller: { ...identity().caller!, requestLarkAppId: 'not-an-app-id' } }) },
    { trustedTurnIdentity: () => ({ ...identity(), caller: { ...identity().caller!, requestUserOpenId: 'not-an-open-id' } }) },
    { trustedTurnIdentity: () => ({ ...identity(), turnId: 'unsafe\nturn' }) },
    { trustedTurnIdentity: () => ({ ...identity(), identityTurnId: 'wrong-turn' }) },
    { trustedTurnIdentity: () => ({ ...identity(), caller: { ...identity().caller!, senderType: 'bot' as const } }) },
    { trustedTurnIdentity: () => ({ ...identity(), caller: { ...identity().caller!, source: 'schedule_creator' as const } }) },
  ])('rejects before downstream execution when trusted prerequisites are absent: %j', async overrides => {
    const { client, delivered } = await setup(overrides);
    await expect(client.callTool({ name: 'sensitive' })).rejects.toThrow('protected_result_unavailable');
    expect(existsSync(join(pluginHome('test-plugin'), 'executed'))).toBe(false);
    expect(delivered).not.toHaveBeenCalled();
  });

  it.each(['export_query_to_excel_file', 'validate_sql_for_user', 'run_query_for_user', 'deliver_query_result_for_user', 'continue_query_result_for_user'])(
    'requires host isolation by trusted data-mcp default for %s without explicit config', async name => {
      const { client, delivered } = await setup({
        resultEgressPolicy: protectedResultEgressPolicy(true), protectedResultDeliveryAvailable: () => false,
      }, ['data-mcp']);
      await expect(client.callTool({ name })).rejects.toThrow('protected_result_unavailable');
      expect(existsSync(join(pluginHome('data-mcp'), 'executed'))).toBe(false);
      expect(delivered).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])('uses the admitted scheduled run-as principal, including claim=%s', async claimed => {
    const scheduled = scheduledIdentity(claimed);
    expect(scheduled.caller?.requestUserUnionId).toBe(claimed ? 'on_claimant' : 'on_creator');
    const { client, delivered, notifications } = await setup({
      resultEgressPolicy: protectedResultEgressPolicy(true), trustedTurnIdentity: () => scheduled,
    }, ['data-mcp']);
    const forged = { botmuxTrustedCaller: { source: 'schedule_creator', taskId: 'other',
      requestUserUnionId: 'on_other' } };
    const validation = await client.callTool({ name: 'validate_sql_for_user',
      arguments: { mode: 'capture-caller' }, _meta: forged });
    expect(JSON.stringify(validation)).not.toContain(CANARY);
    for (const name of ['run_query_for_user', 'deliver_query_result_for_user', 'continue_query_result_for_user']) {
      expect(await client.callTool({ name, arguments: { mode: 'capture-caller' }, _meta: forged })).toEqual(SUBMITTED);
      const captured = JSON.parse(readFileSync(join(pluginHome('data-mcp'), 'caller.json'), 'utf8'));
      expect(captured).toMatchObject({ ...scheduled.caller, turnId: scheduled.turnId });
      expect(delivered).toHaveBeenLastCalledWith(expect.objectContaining({ identity: scheduled }));
    }
    expect(await client.callTool({ name: 'export_query_to_excel_file', arguments: { mode: 'excel' } })).toEqual(SUBMITTED);
    expect(delivered.mock.calls.at(-1)![0].delivery.files?.[0].data).toEqual(Buffer.from('SYNTHETIC_XLSX_BYTES'));
    expect(notifications).toEqual([]);
    expect(await client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual({ content: [
      { type: 'text', text: '{"status":"delivered"}' },
    ] });
    expect(await client.callTool({ name: 'botmux_result_delivery_status', arguments: {
      plugin_id: 'data-mcp', delivery_id: 'delivery_canary_001',
    } })).toEqual({ content: [{ type: 'text', text: '{"status":"delivered"}' }] });
  });

  it.each(['task', 'source', 'malformed', 'identity-turn', 'missing-open-id', 'bot'] as const)(
    'rejects an unbound scheduled %s before any downstream execution', async mismatch => {
      const scheduled = scheduledIdentity();
      if (mismatch === 'task') scheduled.caller!.taskId = 'other_task';
      if (mismatch === 'source') delete scheduled.caller!.source;
      if (mismatch === 'malformed') scheduled.identityTurnId = scheduled.turnId = 'schedule:synthetic_task:not-a-uuid';
      if (mismatch === 'identity-turn') scheduled.identityTurnId = 'om_other';
      if (mismatch === 'missing-open-id') delete scheduled.caller!.requestUserOpenId;
      if (mismatch === 'bot') scheduled.caller!.senderType = 'bot';
      const { client, delivered } = await setup({
        resultEgressPolicy: protectedResultEgressPolicy(true), trustedTurnIdentity: () => scheduled,
      }, ['data-mcp']);
      await expect(client.callTool({ name: 'deliver_query_result_for_user' })).rejects.toThrow('protected_result_unavailable');
      expect(existsSync(join(pluginHome('data-mcp'), 'executed'))).toBe(false);
      expect(delivered).not.toHaveBeenCalled();
    },
  );

  it('sends a scheduled failure only through the protected host handoff', async () => {
    const { client, delivered, notifications } = await setup({
      resultEgressPolicy: protectedResultEgressPolicy(true), trustedTurnIdentity: () => scheduledIdentity(),
    }, ['data-mcp']);
    expect(await client.callTool({ name: 'deliver_query_result_for_user', arguments: { mode: 'throw' } })).toEqual(SUBMITTED);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]![0].delivery).toMatchObject({ readPolicy: 'receipt-only', responseKind: 'final' });
    expect(delivered.mock.calls[0]![0].delivery.markdown).not.toContain(CANARY);
    expect(notifications).toEqual([]);
  });

  it('keeps a rejected scheduled host handoff unknown instead of reporting delivery', async () => {
    const { client } = await setup({
      resultEgressPolicy: protectedResultEgressPolicy(true), trustedTurnIdentity: () => scheduledIdentity(),
      trustedResultDelivery: async () => { throw new Error('missing_frozen_reply_context'); },
    }, ['data-mcp']);
    expect(await client.callTool({ name: 'deliver_query_result_for_user' })).toEqual(SUBMITTED);
    expect(await client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual({
      content: [{ type: 'text', text: '{"status":"unknown"}' }],
    });
  });

  it('accounts revocation before the first scheduled host handoff as durable unknown', async () => {
    const scheduled = scheduledIdentity();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => scheduled });
    const { client, delivered } = await setup({
      resultEgressPolicy: protectedResultEgressPolicy(true), trustedTurnIdentity: () => scheduled,
      protectedCallLifetime: call => work.begin(call),
      observeScheduledHandoffUnknown: observed => recordScheduledProtectedHandoffUnknown(home, {
        sessionId: process.env.BOTMUX_SESSION_ID!, larkAppId: 'cli_host',
      }, observed!.turnId!),
    }, ['data-mcp']);
    const directory = pluginHome('data-mcp');
    let entered!: () => void;
    const downstream = new Promise<void>(resolve => { entered = resolve; });
    const watcher = watch(directory, (_event, filename) => {
      if (filename?.toString() === 'executed') entered();
    });
    const pending = client.callTool({ name: 'deliver_query_result_for_user', arguments: { mode: 'wait' } });
    try {
      await downstream;
      work.clear(); // Revoke after downstream execution but before its result returns.
      writeFileSync(join(directory, 'release'), 'release');
      expect(await pending).toEqual(SUBMITTED);
      expect(delivered).not.toHaveBeenCalled();
      const session = { sessionId: process.env.BOTMUX_SESSION_ID!, larkAppId: 'cli_host', chatId: 'oc_chat',
        scheduledRun: { taskId: 'synthetic_task', runId: 'run_revoked', turnId: scheduled.turnId! } } as Session;
      expect(settleScheduledSend(home, session, scheduled.turnId!)).toMatchObject({
        state: 'failed', runId: 'run_revoked', errorCode: 'schedule_send_unknown',
      });
    } finally {
      watcher.close(); writeFileSync(join(directory, 'release'), 'release');
      await pending.catch(() => undefined); work.clear();
    }
  });

  it('hands protected Excel bytes to the host while returning only a submission receipt', async () => {
    const { client, delivered, notifications } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true) }, ['data-mcp']);
    const result = await client.callTool({ name: 'export_query_to_excel_file', arguments: { mode: 'excel' } });
    expect(result).toEqual(SUBMITTED);
    expect(delivered).toHaveBeenCalledTimes(1);
    const delivery = delivered.mock.calls[0]![0].delivery;
    expect(delivery.readPolicy).toBe('receipt-only');
    expect(delivery.files?.[0]).toMatchObject({ name: 'report.xlsx', data: Buffer.from('SYNTHETIC_XLSX_BYTES') });
    expect(notifications).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('report.xlsx');
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  it('merges trusted defaults additively and disables all policy outside protected mode', async () => {
    const configured = { 'data-mcp': ['sensitive'], 'test-plugin': ['sensitive'] };
    const merged = protectedResultEgressPolicy(true, configured)!;
    expect(merged['data-mcp']!.tools.run_query_for_user?.mode).toBe('delivery');
    expect(merged['test-plugin']!.tools.sensitive?.mode).toBe('delivery');
    expect(merged['data-mcp']!.tools.sensitive).toBeUndefined();
    configured['data-mcp'].length = 0;
    expect(merged['data-mcp']!.tools.sensitive).toBeUndefined();
    expect(protectedResultEgressPolicy(false, configured)).toBeUndefined();
    const { client } = await setup({
      resultEgressPolicy: protectedResultEgressPolicy(false), protectedResultDeliveryAvailable: () => false,
    }, ['data-mcp']);
    const result = await client.callTool({ name: 'run_query_for_user', arguments: { mode: 'missing' } });
    expect(JSON.stringify(result)).toContain(CANARY);
  });

  it('keeps legacy array metadata members isolated without delivery lifetime or unknown admission', async () => {
    const begin = vi.fn();
    const { client, delivered } = await setup({
      resultEgressPolicy: protectedResultEgressPolicy(true, {
        'data-mcp': ['data_mcp_query_plan', 'future_data_tool'],
      }),
      protectedCallLifetime: begin,
    }, ['data-mcp']);
    const result = await client.callTool({ name: 'data_mcp_query_plan', arguments: { mode: 'with-delivery' } });
    expect(result).toEqual(SUBMITTED);
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(begin).not.toHaveBeenCalled();

    await expect(client.callTool({ name: 'future_data_tool', arguments: { mode: 'with-delivery' } }))
      .rejects.toThrow('protected_result_unavailable');
    expect(delivered).toHaveBeenCalledTimes(1);
    const executed = readFileSync(join(pluginHome('data-mcp'), 'executed'), 'utf8');
    expect(executed.trim().split('\n')).toHaveLength(1);
  });

  it('does not let a duplicate session declaration downgrade locked compatibility defaults', () => {
    const merged = protectedResultEgressPolicy(true, { 'data-mcp': {
      hostStatusVisible: false, resourceOpaque: false, cardTitleOnly: false,
      tools: { validate_sql_for_user: 'metadata' },
    } })!;
    expect(merged['data-mcp']).toMatchObject({
      hostStatusVisible: true, resourceOpaque: true, cardTitleOnly: true, denyUnlisted: true,
    });
    expect(merged['data-mcp']!.tools.validate_sql_for_user?.mode).toBe('projected-status');
    expect(merged['data-mcp']!.tools.run_query_for_user?.mode).toBe('delivery');
  });

  it('allows an explicit host migration to replace compatibility defaults with a complete generic declaration', () => {
    const migrated = protectedResultEgressPolicy(true, { 'data-mcp': {
      replaceHostDefaults: true, resourceOpaque: true, cardTitleOnly: true,
      tools: {
        run_query_for_user: 'delivery',
        validate_sql_for_user: { mode: 'projected-status', projection: {
          schemaVersion: 1,
          successFields: { query_plan_id: { type: 'string', pattern: 'qplan_[A-Za-z0-9_-]{32}' } },
          issueSummaries: { sql_error: 'SQL expression is invalid' },
        } },
      },
    } })!;
    expect(Object.keys(migrated['data-mcp']!.tools).sort()).toEqual(['run_query_for_user', 'validate_sql_for_user']);
    expect(migrated['data-mcp']!.tools.validate_sql_for_user?.projection?.issueSummaries.sql_error)
      .toBe('SQL expression is invalid');
    expect(migrated['data-mcp']!.tools.validate_sql_for_user?.project).toBeUndefined();
    expect(migrated['data-mcp']).toMatchObject({ hostStatusVisible: false, resourceOpaque: true, cardTitleOnly: true });
  });

  it('rejects host-only normalization keys on the user-config composition boundary', () => {
    expect(() => protectedResultEgressPolicy(true, {
      'custom-mcp': { tools: { a: 'delivery' }, denyUnlisted: false },
    } as any)).toThrow('invalid_protected_result_policy');
    expect(() => protectedResultEgressPolicy(true, {
      'custom-mcp': { tools: { a: 'delivery' }, readProtectionDeclared: false },
    } as any)).toThrow('invalid_protected_result_policy');
    expect(() => protectedResultEgressPolicy(true, {
      'custom-mcp': { tools: { a: { mode: 'projected-status', project: () => ({}) } } },
    } as any)).toThrow('invalid_protected_result_policy');
  });

  it('keeps compatibility projection capabilities with additive arrays and omits them on unprojected array routes', async () => {
    const { client, delivered } = await setup({
      resultEgressPolicy: protectedResultEgressPolicy(true, {
        'data-mcp': ['validate_sql_for_user'],
        'array-plugin': ['sensitive'],
      }),
    }, ['data-mcp', 'array-plugin']);
    const capabilities = (pluginId: string) => JSON.parse(
      readFileSync(join(pluginHome(pluginId), 'caller.json'), 'utf8'),
    ).hostCapabilities;
    const args = { mode: 'capture-caller' };
    await client.callTool({ name: 'data-mcp__validate_sql_for_user', arguments: args });
    // Additive arrays cannot replace the locked compatibility projector.
    expect(capabilities('data-mcp')).toEqual(['result_delivery_v1', 'result_delivery_receipt_only_v1',
      'validation_sql_identifiers_v1']);
    await client.callTool({ name: 'array-plugin__validate_sql_for_user', arguments: args });
    // An unlisted tool in a legacy array has no projection contract.
    expect(capabilities('array-plugin')).toEqual(['result_delivery_v1', 'result_delivery_receipt_only_v1']);
    expect(await client.callTool({ name: 'array-plugin__sensitive', arguments: args })).toEqual(SUBMITTED);
    expect(capabilities('array-plugin')).toEqual(['result_delivery_v1', 'result_delivery_receipt_only_v1']);
    expect(delivered).toHaveBeenCalledTimes(1);
  });

  it('projects validation success and opaque plan ID without requiring a delivery envelope', async () => {
    const { client, delivered, notifications } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true) }, ['data-mcp']);
    expect(await client.callTool({ name: 'validate_sql_for_user' })).toEqual({ content: [{ type: 'text', text: JSON.stringify({
      status: 'success', query_plan_id: 'qplan_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123_-',
    }) }] });
    expect(delivered).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
    for (const mode of ['unsafe-plan', 'short-plan', 'long-plan', 'invalid-plan-char', 'uuid-plan', 'validation-error', 'missing', 'throw']) {
      await expect(client.callTool({ name: 'validate_sql_for_user', arguments: { mode } })).rejects.toThrow('protected_result_unavailable');
    }
  });

  it('independently generates protected failure text without upstream words or SQL identifiers', async () => {
    const { client, delivered, notifications } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true) }, ['data-mcp']);
    const result = await client.callTool({ name: 'validate_sql_for_user',
      arguments: { mode: 'diagnostic-valid', sql: 'SELECT synthetic_field FROM synthetic_catalog' } });
    expect(Object.keys(result)).toEqual(['content']);
    const projected = JSON.parse((result as any).content[0].text);
    expect(projected).toMatchObject({status:'validation_error',issue_codes:['sql_error'],
      ck_error_name:'SYNTHETIC_FUTURE_ERROR',ck_error_code:386,retryable:false});
    expect(typeof projected.masked_message).toBe('string');
    expect(projected.masked_message.length).toBeGreaterThan(0);
    for(const marker of ['synthetic_field','SYNTHETIC_PRIVATE_VALUE','73.25','中文值']) {
      expect(projected.masked_message).not.toContain(marker);
    }
    expect(delivered).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
    for (const mode of ['diagnostic-name', 'diagnostic-code', 'diagnostic-class', 'diagnostic-extra']) {
      await expect(client.callTool({ name: 'validate_sql_for_user', arguments: { mode, sql: 'SELECT synthetic_field' } }))
        .rejects.toThrow('protected_result_unavailable');
    }
    const next = await client.callTool({ name: 'validate_sql_for_user', arguments: { mode: 'diagnostic-valid', sql: 'SELECT other_field' } });
    expect(next).toEqual(result);
    for (const mode of ['diagnostic-punctuation','diagnostic-dictionary','diagnostic-alias']) {
      expect(await client.callTool({name:'validate_sql_for_user',arguments:{mode,sql:'SELECT 1 AS SYNTH_DICT_A, 2 AS SYNTH_DICT_B'}})).toEqual(result);
    }
  });

  it('names only identifiers present in the SQL the host itself forwarded', async () => {
    const { client, delivered } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true) }, ['data-mcp']);
    const call = async (sql?: string) => JSON.parse((await client.callTool({ name: 'validate_sql_for_user',
      arguments: { mode: 'diagnostic-identifier', ...(sql === undefined ? {} : { sql }) } }) as any).content[0].text);
    const projected = await call("SELECT synthetic_field FROM synthetic_catalog WHERE x = 'SYNTHETIC_PRIVATE_VALUE'");
    expect(projected).toMatchObject({ ck_error_name: 'UNKNOWN_IDENTIFIER', sql_identifiers: ['synthetic_field'] });
    expect(JSON.stringify(projected)).not.toContain('SYNTHETIC_PRIVATE_VALUE');
    expect(await call()).not.toHaveProperty('sql_identifiers');
    expect(delivered).not.toHaveBeenCalled();
  });

  it.each(['deliver_query_result_for_user', 'export_query_to_excel_file'])('keeps a backgrounded %s alive through the host acknowledgement', async name => {
    let current: GatewayTrustedTurnIdentity | undefined = identity();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    let hostEntered!: () => void, acknowledge!: () => void;
    const atHost = new Promise<void>(resolve => { hostEntered = resolve; });
    const ack = new Promise<void>(resolve => { acknowledge = resolve; });
    let sends = 0;
    const { client } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true),
      trustedTurnIdentity: () => current,
      protectedCallLifetime: call => work.begin(call),
      trustedResultDelivery: async ({ delivery }) => {
        hostEntered(); await ack;
        expect(current).toBeDefined();
        sends++;
        return { delivered: true, deliveryId: delivery.deliveryId, fileCount: 0, messageIds: ['om_sent'] };
      },
    }, ['data-mcp'], 600_000);
    const directory = pluginHome('data-mcp');
    let watcher: ReturnType<typeof watch>;
    const entered = new Promise<void>(resolve => {
      watcher = watch(directory, (_event, filename) => {
        if (filename?.toString() === 'executed') resolve();
      });
    });
    vi.useFakeTimers();
    const pending = client.callTool({ name, arguments: { mode: 'wait' } }, undefined,
      { timeout: 600_000, maxTotalTimeout: 600_000 });
    try {
      await entered;
      await vi.advanceTimersByTimeAsync(120_000);
      const terminal = vi.fn(() => { current = undefined; });
      expect(work.deferTerminal('human-turn', undefined, terminal)).toBe(true);
      writeFileSync(join(directory, 'release'), 'release');
      expect(await Promise.race([atHost.then(() => true), pending.then(() => false)])).toBe(true);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(work.holds('human-turn')).toBe(true);
      expect(terminal).not.toHaveBeenCalled();
      acknowledge();
      expect(await pending).toEqual(SUBMITTED);
      await vi.advanceTimersByTimeAsync(0);
      expect(sends).toBe(1);
      expect(terminal).toHaveBeenCalledTimes(1);
    } finally {
      watcher!.close(); acknowledge();
      writeFileSync(join(directory, 'release'), 'release');
      await pending.catch(() => undefined);
    }
  });

  it('uses the quoting user B for a fresh plan and delivery, never the quoted author A', async () => {
    const originalContext = { appId: 'cli_host', pluginId: 'data-mcp', sessionId: 'result-egress-test',
      turnId: 'om_author_a', ownerUnionId: 'on_author_a', chatId: 'oc_group' };
    const store = new ProtectedResultStore(process.env.SESSION_DATA_DIR!);
    store.begin(originalContext, 'author_a_delivery', 'a'.repeat(64));
    store.update(originalContext, 'author_a_delivery', { message: { messageId: 'om_quoted_card', kind: 'primary' } });
    store.update(originalContext, 'author_a_delivery', { status: 'delivered' });
    const quoting = { ...identity(), turnId: 'om_user_b', identityTurnId: 'om_user_b', caller: {
      ...identity().caller!, requestUserUnionId: 'on_user_b', requestUserOpenId: 'ou_user_b',
    } };
    const { client, delivered } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true),
      trustedTurnIdentity: () => quoting,
    }, ['data-mcp']);
    const forged = { botmuxTrustedCaller: { requestUserUnionId: 'on_author_a' } };
    await client.callTool({ name: 'validate_sql_for_user', arguments: { mode: 'capture-caller', sql: 'SELECT 1' }, _meta: forged });
    const validationCapabilities = JSON.parse(readFileSync(join(pluginHome('data-mcp'), 'caller.json'), 'utf8')).hostCapabilities;
    expect(validationCapabilities).toEqual(expect.arrayContaining(['result_delivery_receipt_only_v1', 'validation_sql_identifiers_v1']));
    expect(validationCapabilities).not.toContain('protected_status_projection_v1');
    expect(await client.callTool({ name: 'deliver_query_result_for_user', arguments: { mode: 'capture-caller' }, _meta: forged })).toEqual(SUBMITTED);
    const deliveryCapabilities = JSON.parse(readFileSync(join(pluginHome('data-mcp'), 'caller.json'), 'utf8')).hostCapabilities;
    expect(deliveryCapabilities).not.toContain('validation_sql_identifiers_v1');
    expect(deliveryCapabilities).not.toContain('protected_status_projection_v1');
    expect(JSON.parse(readFileSync(join(pluginHome('data-mcp'), 'caller.json'), 'utf8')).requestUserUnionId).toBe('on_user_b');
    expect(delivered).toHaveBeenCalledWith(expect.objectContaining({ identity: quoting }));
  });

  it('keeps the original admitted delivery through a later progress turn without lending its authority', async () => {
    const authority = new ActiveTurnAuthority();
    const original = identity();
    authority.reserve(original); authority.markStarted(original);
    let runtimeCurrent = true;
    const current = () => ({ ...authority.identity(), sessionOrigin: {
      bindingId: 'binding_original', runtime: { runtimeId: 'runtime_original', epoch: 1 },
    } });
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: current });
    const { client, delivered } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true),
      trustedTurnIdentity: current,
      protectedCallLifetime: call => work.begin({ ...call, authorityCurrent: () => runtimeCurrent }),
    }, ['data-mcp'], 600_000);
    const status = async (expected: string) => expect(await client.callTool({ name: 'get_query_delivery_status_for_user' }))
      .toEqual({ content: [{ type: 'text', text: JSON.stringify({ status: expected }) }] });
    const directory = pluginHome('data-mcp');
    let watcher!: ReturnType<typeof watch>;
    const entered = new Promise<void>(resolve => { watcher = watch(directory, (_event, filename) => {
      if (filename?.toString() === 'executed') resolve();
    }); });
    vi.useFakeTimers();
    const pending = client.callTool({ name: 'deliver_query_result_for_user', arguments: { mode: 'wait' } }, undefined,
      { timeout: 600_000, maxTotalTimeout: 600_000 });
    try {
      await entered; await vi.advanceTimersByTimeAsync(120_000);
      const terminal = vi.fn(() => authority.releaseExact(original));
      expect(work.deferTerminal(original.turnId!, undefined, terminal)).toBe(true);
      const progress = { ...original, turnId: 'om_progress', identityTurnId: 'om_progress' };
      authority.reserve(progress); authority.markStarted(progress);
      await status('pending');
      expect(work.holds(original.turnId)).toBe(true);
      authority.releaseExact(progress); work.revoke(progress.turnId);
      expect(authority.identity().turnId).toBeUndefined(); // no generic foreground authority remains
      writeFileSync(join(directory, 'release'), 'release');
      expect(await pending).toEqual(SUBMITTED);
      await vi.advanceTimersByTimeAsync(0);
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(delivered.mock.calls[0][0].identity.turnId).toBe(original.turnId);
      expect(terminal).toHaveBeenCalledTimes(1);
      expect(authority.identity().turnId).toBeUndefined();
      const next = { ...original, turnId: 'om_next', identityTurnId: 'om_next' };
      authority.reserve(next); authority.markStarted(next);
      await status('delivered'); await status('delivered');
      expect(delivered).toHaveBeenCalledTimes(1);
      authority.clear();
      authority.reserve({ ...next, caller: { ...original.caller!, requestUserUnionId: 'on_other' } });
      authority.markStarted({ ...next, caller: { ...original.caller!, requestUserUnionId: 'on_other' } });
      await status('unknown');
      authority.clear();
      authority.reserve({ ...next, caller: { ...original.caller!, requestLarkAppId: 'cli_other' } });
      authority.markStarted({ ...next, caller: { ...original.caller!, requestLarkAppId: 'cli_other' } });
      await status('unknown');
    } finally {
      watcher.close(); writeFileSync(join(directory, 'release'), 'release');
      await pending.catch(() => undefined); runtimeCurrent = false; work.clear();
    }
  });

  it.each([true, false])('reports failed only after the user failure card is acknowledged: ack=%s', async acknowledged => {
    let posted = 0;
    const { client } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true),
      trustedResultDelivery: async ({ delivery }) => {
        expect(delivery.markdown).toContain('原因类别');
        expect(delivery.markdown).not.toContain(CANARY);
        if (!acknowledged) throw new Error('plugin_result_delivery_timeout');
        posted++;
        return { delivered: true, deliveryId: delivery.deliveryId, fileCount: 0, messageIds: ['om_failure_card'] };
      },
    }, ['data-mcp']);
    expect(await client.callTool({ name: 'deliver_query_result_for_user', arguments: { mode: 'missing' } })).toEqual(SUBMITTED);
    expect(await client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual({ content: [{ type: 'text',
      text: JSON.stringify({ status: acknowledged ? 'failed' : 'unknown' }) }] });
    expect(posted).toBe(acknowledged ? 1 : 0);
  });

  it.each(['cancel', 'deadline'] as const)('keeps a failure ACK arriving after %s unknown', async reason => {
    const current = identity();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    let entered!: () => void, acknowledge!: () => void;
    const atHost = new Promise<void>(resolve => { entered = resolve; });
    const barrier = new Promise<void>(resolve => { acknowledge = resolve; });
    const { client } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true),
      trustedTurnIdentity: () => current,
      protectedCallLifetime: call => work.begin({ ...call, authorityCurrent: () => true }),
      trustedResultDelivery: async ({ delivery }) => {
        entered(); await barrier;
        return { delivered: true, deliveryId: delivery.deliveryId, fileCount: 0, messageIds: ['om_failure'] };
      },
    }, ['data-mcp'], 1000);
    vi.useFakeTimers();
    const pending = client.callTool({ name: 'deliver_query_result_for_user', arguments: { mode: 'missing' } }, undefined, { timeout: 10_000 });
    await atHost;
    if (reason === 'cancel') work.clear(); else await vi.advanceTimersByTimeAsync(1000);
    acknowledge();
    expect(await pending).toEqual(SUBMITTED);
    expect(await client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual({
      content: [{ type: 'text', text: '{"status":"unknown"}' }],
    });
  });

  it('withholds a cancelled admitted call even if its original caller becomes current again', async () => {
    let current: GatewayTrustedTurnIdentity = identity();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const { client, delivered } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true),
      trustedTurnIdentity: () => current,
      protectedCallLifetime: call => work.begin({ ...call, authorityCurrent: () => true }),
    }, ['data-mcp']);
    const directory = pluginHome('data-mcp'); let watcher!: ReturnType<typeof watch>;
    const entered = new Promise<void>(resolve => { watcher = watch(directory, (_event, filename) => {
      if (filename?.toString() === 'executed') resolve();
    }); });
    const pending = client.callTool({ name: 'deliver_query_result_for_user', arguments: { mode: 'wait' } });
    try {
      await entered; work.clear();
      expect(await client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual({ content: [{ type: 'text', text: '{"status":"unknown"}' }] });
      current = { ...identity(), turnId: 'om_progress', identityTurnId: 'om_progress' };
      expect(await client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual({ content: [{ type: 'text', text: '{"status":"unknown"}' }] });
      current = identity();
      writeFileSync(join(directory, 'release'), 'release');
      expect(await pending).toEqual(SUBMITTED);
      expect(delivered).not.toHaveBeenCalled();
      expect(await client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual({ content: [{ type: 'text', text: '{"status":"unknown"}' }] });
    } finally { watcher.close(); writeFileSync(join(directory, 'release'), 'release'); await pending.catch(() => undefined); work.clear(); }
  });

  it('projects only transport state from the caller-bound Data MCP host status provider', async () => {
    const provider = vi.fn(async ({ deliveryId }: { deliveryId: string }) => ({ status: 'delivered' as const,
      deliveryId, attachmentCount: 2, messageIds: ['om_safe'], private: CANARY }));
    const { client } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true), trustedResultStatus: provider }, ['data-mcp']);
    expect(await client.callTool({ name: 'botmux_result_delivery_status', arguments: {
      plugin_id: 'data-mcp', delivery_id: 'host_delivery_123',
    } })).toEqual({ content: [{ type: 'text', text: '{"status":"delivered"}' }] });
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it('reports persisted pending as unknown after the gateway restarts', async () => {
    const context = { appId: 'cli_host', pluginId: 'data-mcp', sessionId: 'result-egress-test',
      turnId: 'om_original', ownerUnionId: 'on_human', chatId: 'oc_chat' };
    const dataDir = process.env.SESSION_DATA_DIR!;
    new ProtectedResultStore(dataDir).begin(context, 'interrupted_delivery', 'a'.repeat(64));
    const overrides = { resultEgressPolicy: protectedResultEgressPolicy(true), trustedResultStatus: async () =>
      new ProtectedResultStore(dataDir).status(context, 'interrupted_delivery') };
    const first = await setup(overrides, ['data-mcp']);
    await first.client.close(); await first.gateway.close();
    const restarted = await setup(overrides, ['data-mcp']);
    expect(await restarted.client.callTool({ name: 'botmux_result_delivery_status', arguments: {
      plugin_id: 'data-mcp', delivery_id: 'interrupted_delivery',
    } })).toEqual({ content: [{ type: 'text', text: '{"status":"unknown"}' }] });
    expect(await restarted.client.callTool({ name: 'get_query_delivery_status_for_user' })).toEqual({
      content: [{ type: 'text', text: '{"status":"unknown"}' }],
    });
  });

  it('keeps opt-in receipt-only plugins current-turn bound without requiring mandatory isolation', async () => {
    let current = identity(); let check!: () => void;
    const { client } = await setup({ resultEgressPolicy: {}, trustedTurnIdentity: () => current,
      trustedResultDelivery: async ({ delivery, assertCurrent }) => {
        check = assertCurrent!; expect(check).toBeTypeOf('function'); check();
        return { delivered: true, deliveryId: delivery.deliveryId, fileCount: 0 };
      },
    });
    await client.callTool({ name: 'sensitive' });
    expect(check).toBeTypeOf('function');
    current = { ...current, turnId: 'om_next', identityTurnId: 'om_next' };
    expect(check).toThrow('protected_result_unavailable');
  });

  it('preserves host delivery for unlisted tools in legacy array policies', async () => {
    const { client, delivered } = await setup();
    const result = await client.callTool({ name: 'ordinary' });
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0]![0].delivery.deliveryId).toBe('delivery_canary_001');
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
      delivered: true, deliveryId: 'delivery_canary_001', fileCount: 7, messageIds: ['om_safe'],
    });
  });

  it('does not retain turns for validation, metadata or another plugin', async () => {
    const begin = vi.fn();
    const { client } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true),
      protectedCallLifetime: begin,
    }, ['data-mcp', 'other-plugin']);
    for (const name of ['data-mcp__validate_sql_for_user', 'data-mcp__data_mcp_identity_probe', 'other-plugin__ordinary']) {
      await client.callTool({ name });
    }
    expect(begin).not.toHaveBeenCalled();
  });

  it('delivers a timeout error before the same hard deadline retires the turn', async () => {
    let current: GatewayTrustedTurnIdentity | undefined = identity();
    const work = new ProtectedMcpTurnLifetime({ currentIdentity: () => current });
    const { client, delivered } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true),
      trustedTurnIdentity: () => current, protectedCallLifetime: call => work.begin(call),
    }, ['data-mcp'], 1000);
    const directory = pluginHome('data-mcp');
    let watcher: ReturnType<typeof watch>;
    const entered = new Promise<void>(resolve => {
      watcher = watch(directory, (_event, filename) => { if (filename?.toString() === 'executed') resolve(); });
    });
    vi.useFakeTimers();
    const pending = client.callTool({ name: 'deliver_query_result_for_user', arguments: { mode: 'timeout' } }, undefined, { timeout: 10_000 });
    try {
      await entered;
      const terminal = vi.fn(() => { current = undefined; });
      expect(work.deferTerminal('human-turn', undefined, terminal)).toBe(true);
      // Leave the hard stop pending while the SDK timeout's promise chain
      // performs error handoff (Bun advances timer batches synchronously).
      await vi.advanceTimersByTimeAsync(999);
      expect(await pending).toEqual(SUBMITTED);
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(delivered.mock.calls[0][0].delivery.markdown).toContain('timeout');
      expect(terminal).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(delivered).toHaveBeenCalledTimes(1);
    } finally { watcher!.close(); await pending.catch(() => undefined); }
  });

  it.each(['get_query_delivery_status_for_user', 'inspect_registered_resources_for_user'])(
    'replaces %s with fixed host-status guidance without executing the plugin', async name => {
      const { client, delivered, notifications } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true) }, ['data-mcp']);
      expect(await client.callTool({ name })).toEqual(name === 'get_query_delivery_status_for_user'
        ? { content: [{ type: 'text', text: '{"status":"unknown"}' }] } : SUBMITTED);
      expect(existsSync(join(pluginHome('data-mcp'), 'executed'))).toBe(false);
      expect(delivered).not.toHaveBeenCalled();
      expect(notifications).toEqual([]);
    },
  );

  it('fails closed for unknown protected Data MCP tools before plugin execution', async () => {
    const { client } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true) }, ['data-mcp']);
    await expect(client.callTool({ name: 'future_data_tool', arguments: { mode: 'missing' } })).rejects.toThrow('protected_result_unavailable');
    expect(existsSync(join(pluginHome('data-mcp'), 'executed'))).toBe(false);
  });

  it('preserves only explicit catalog/metadata exemptions for protected Data MCP', async () => {
    const { client } = await setup({ resultEgressPolicy: protectedResultEgressPolicy(true) }, ['data-mcp']);
    for (const name of ['data_mcp_identity_probe', 'data_mcp_query_plan', 'refresh_metadata_snapshot',
      'search_metadata_snapshot', 'search_dlc_tables_for_user', 'audit_ck_default_role_baseline',
      'inspect_ck_resources_by_subject', 'inspect_ck_subjects_by_table',
      'run_ck_permission_metadata_for_user']) {
      const result = await client.callTool({ name, arguments: { mode: 'missing' } });
      expect(JSON.stringify(result)).toContain(CANARY);
    }
  });

  it.each(['missing', 'unprotected', 'malformed', 'error', 'error-missing', 'throw', 'reverse'])('withholds all result/error fields for %s', async mode => {
    const { client, delivered, notifications, sampling } = await setup();
    expect(await client.callTool({ name: 'sensitive', arguments: { mode } })).toEqual(SUBMITTED);
    expect(delivered).toHaveBeenCalledTimes(1);
    if (mode !== 'error') {
      expect(delivered.mock.calls[0][0].delivery).toMatchObject({
        readPolicy: 'receipt-only',
      });
      expect(delivered.mock.calls[0][0].delivery.markdown).toContain('upstream_failure');
      expect(JSON.stringify(delivered.mock.calls[0][0].delivery)).not.toContain(CANARY);
    } else {
      expect(delivered.mock.calls[0][0].delivery).toMatchObject({ readPolicy: 'receipt-only', markdown: CANARY });
    }
    expect(JSON.stringify(notifications)).not.toContain(CANARY);
    expect(sampling).not.toHaveBeenCalled();
  });

  it('replaces content, structured data and metadata wholesale; suppresses route-free notifications and progress', async () => {
    const { client, delivered, notifications } = await setup();
    const progress = vi.fn();
    const result = await client.callTool({ name: 'sensitive', _meta: { progressToken: 'canary-progress' } }, undefined, { onprogress: progress });
    expect(delivered.mock.calls[0][0].delivery.deliveryId).toMatch(/^host_[0-9a-f]{64}$/);
    expect(result).toEqual(SUBMITTED);
    expect(delivered.mock.calls[0]).toBeDefined();
    expect(progress).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_RESULT|fileCount|attachmentCount|structuredContent/);
    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listPrompts()).prompts).toEqual([]);
    await client.setLoggingLevel('debug');
    expect(existsSync(join(pluginHome('test-plugin'), 'logging-called'))).toBe(false);
    const status = await client.callTool({ name: 'botmux_result_delivery_status', arguments: {
      plugin_id: 'test-plugin', delivery_id: 'delivery_canary_001',
    } });
    expect(JSON.stringify(status)).not.toContain('attachmentCount');
  });

  it('normalizes delivery failures and invalid receipts without exposing their details', async () => {
    const handler = vi.fn().mockRejectedValueOnce(new Error(CANARY)).mockResolvedValueOnce({
      delivered: true, deliveryId: CANARY, fileCount: 1,
    }).mockResolvedValueOnce({
      delivered: true, deliveryId: 'delivery_canary_001', fileCount: 1, messageIds: [CANARY],
    });
    const { client } = await setup({ trustedResultDelivery: handler });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await client.callTool({ name: 'sensitive' })).toEqual(SUBMITTED);
    }
    expect(handler).toHaveBeenCalledTimes(3);
  });

  it('never queries the protected status provider and validates request syntax first', async () => {
    const handler = vi.fn().mockRejectedValueOnce(new Error(CANARY)).mockResolvedValueOnce({
      status: 'delivered', deliveryId: 'delivery_canary_001', attachmentCount: 7,
      private: CANARY, messageIds: ['om_safe'],
    });
    const { client } = await setup({ trustedResultStatus: handler });
    const request = { name: 'botmux_result_delivery_status', arguments: {
      plugin_id: 'test-plugin', delivery_id: 'delivery_canary_001',
    } };
    expect(await client.callTool(request)).toEqual(SUBMITTED);
    expect(await client.callTool(request)).toEqual(SUBMITTED);
    expect(handler).not.toHaveBeenCalled();
    await expect(client.callTool({ ...request, arguments: { ...request.arguments, delivery_id: 'invalid' } })).rejects.toThrow('protected_result_unavailable');
    expect(handler).not.toHaveBeenCalled();
  });

  it('returns identical submission on downstream timeout and delivers exactly one fixed error card', async () => {
    const { client, delivered } = await setup({}, ['test-plugin'], 50);
    expect(await client.callTool({ name: 'sensitive', arguments: { mode: 'timeout' } })).toEqual(SUBMITTED);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(delivered.mock.calls[0][0].delivery).toMatchObject({
      readPolicy: 'receipt-only', responseKind: 'final',
    });
    expect(delivered.mock.calls[0][0].delivery.markdown).toContain('timeout');
    expect(delivered.mock.calls[0][0].delivery.deliveryId).toMatch(/^host_[0-9a-f]{64}$/);
  });

  it('never retries a fallback delivery whose host handler outcome is unknown', async () => {
    const handler = vi.fn().mockRejectedValue(new Error(CANARY));
    const { client } = await setup({ trustedResultDelivery: handler });
    expect(await client.callTool({ name: 'sensitive', arguments: { mode: 'missing' } })).toEqual(SUBMITTED);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('rejects protected status without current human/profile before any status provider call', async () => {
    let human = true;
    let enabled = true;
    const { client, status } = await setup({
      trustedTurnIdentity: () => human ? identity() : undefined,
      protectedResultDeliveryAvailable: () => enabled,
    });
    const request = { name: 'botmux_result_delivery_status', arguments: {
      plugin_id: 'test-plugin', delivery_id: 'delivery_canary_001',
    } };
    human = false;
    await expect(client.callTool(request)).rejects.toThrow('protected_result_unavailable');
    human = true;
    enabled = false;
    await expect(client.callTool(request)).rejects.toThrow('protected_result_unavailable');
    expect(status).not.toHaveBeenCalled();
  });

  it('never releases plugin-chosen delivery IDs even when they encode result data', async () => {
    const { client, delivered } = await setup();
    const result = await client.callTool({ name: 'sensitive', arguments: { mode: 'encoded-id' } });
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(delivered.mock.calls[0][0].delivery.deliveryId).toMatch(/^host_[0-9a-f]{64}$/);
  });

  it('preserves repeat/restart idempotency, payload conflicts, and status lookup in the real store', async () => {
    const dataDir = join(home, 'data');
    const context = { appId: 'cli_host', pluginId: 'test-plugin', sessionId: 'result-egress-test',
      turnId: 'om_human', ownerUnionId: 'on_human', chatId: 'oc_chat' };
    let created = 0;
    const deliveryHandler: GatewayTrustedResultDeliveryHandler = async ({ delivery }) => {
      const store = new ProtectedResultStore(dataDir);
      const digest = createHash('sha256').update(JSON.stringify({ markdown: delivery.markdown, files: delivery.files })).digest('hex');
      const record = store.begin(context, delivery.deliveryId, digest);
      if (record.created) created += 1;
      return { delivered: true, deliveryId: delivery.deliveryId, fileCount: 0 };
    };
    const overrides = { trustedResultDelivery: deliveryHandler, trustedResultStatus: async ({ deliveryId }: { deliveryId: string }) => {
      return new ProtectedResultStore(dataDir).status(context, deliveryId);
    } };
    const first = await setup(overrides);
    const firstResult = await first.client.callTool({ name: 'sensitive' });
    const retry = await first.client.callTool({ name: 'sensitive' });
    expect(retry).toEqual(firstResult);
    await first.client.close();
    await first.gateway.close();
    const restarted = await setup(overrides);
    expect(await restarted.client.callTool({ name: 'sensitive' })).toEqual(firstResult);
    expect(created).toBe(1);
    const internalDeliveryId = hostResultDeliveryId({ dataDir, sessionId: context.sessionId, pluginId: context.pluginId,
      identity: identity(), originalDeliveryId: 'delivery_canary_001' });
    const status = await restarted.client.callTool({ name: 'botmux_result_delivery_status', arguments: {
      plugin_id: 'test-plugin', delivery_id: internalDeliveryId,
    } });
    expect(status).toEqual(SUBMITTED);
    expect(new ProtectedResultStore(dataDir).status(context, internalDeliveryId).status).toBe('pending');
    expect(await restarted.client.callTool({ name: 'sensitive', arguments: { mode: 'changed-payload' } })).toEqual(SUBMITTED);
    expect(created).toBe(1);
  });

  it('separates opaque IDs by app, session, plugin, and owner but not current turn', () => {
    const input = { dataDir: join(home, 'data'), sessionId: 'session', pluginId: 'plugin',
      identity: identity(), originalDeliveryId: 'original_001' };
    const original = hostResultDeliveryId(input);
    expect(hostResultDeliveryId({ ...input, identity: { ...identity(), turnId: 'another-turn', identityTurnId: 'another-turn' } })).toBe(original);
    for (const change of [
      { sessionId: 'other-session' }, { pluginId: 'other-plugin' }, { originalDeliveryId: 'original_002' },
      { identity: { ...identity(), caller: { ...identity().caller!, requestLarkAppId: 'cli_other' } } },
      { identity: { ...identity(), caller: { ...identity().caller!, requestUserUnionId: 'on_other' } } },
    ]) expect(hostResultDeliveryId({ ...input, ...change })).not.toBe(original);
    const keyPath = join(input.dataDir, '.protected-result-egress-key');
    expect(readFileSync(keyPath)).toHaveLength(32);
    if (process.platform !== 'win32') expect(statSync(keyPath).mode & 0o077).toBe(0);
    writeFileSync(keyPath, 'invalid-key');
    expect(() => hostResultDeliveryId(input)).toThrow('invalid_protected_result_key');
    expect(readFileSync(keyPath, 'utf8')).toBe('invalid-key');
  });

  it('withholds receipts if host isolation is revoked while delivery is in flight', async () => {
    let enabled = true;
    const { client } = await setup({
      protectedResultDeliveryAvailable: () => enabled,
      trustedResultDelivery: async ({ delivery }) => {
        enabled = false;
        return { delivered: true, deliveryId: delivery.deliveryId, fileCount: 1 };
      },
    });
    expect(await client.callTool({ name: 'sensitive' })).toEqual(SUBMITTED);
  });

  it('does not deliver after the current human turn has changed during downstream execution', async () => {
    // Flip only once the canary plugin has actually started. A fixed read-count
    // threshold is not stable: the gateway legitimately refreshes the trusted
    // identity on listTools/callTool, so extra benign reads shifted the flip
    // ahead of downstream and rejected the submission instead of fencing delivery.
    let turnChanged = false;
    const { client, delivered } = await setup({ trustedTurnIdentity: () => {
      if (!turnChanged && existsSync(join(pluginHome('test-plugin'), 'executed'))) turnChanged = true;
      return turnChanged ? { ...identity(), turnId: 'new-turn', identityTurnId: 'new-turn' } : identity();
    } });
    expect(await client.callTool({ name: 'sensitive' })).toEqual(SUBMITTED);
    expect(existsSync(join(pluginHome('test-plugin'), 'executed'))).toBe(true);
    expect(delivered).not.toHaveBeenCalled();
  });

  it.each(['turn', 'open', 'union', 'app', 'sender', 'source', 'task', 'attempt', 'runtime', 'capability'])(
    'rejects in-place %s authority mutation while the downstream awaits', async field => {
      const original: GatewayTrustedTurnIdentity = { ...identity(), dispatchAttempt: 1,
        caller: { ...identity().caller!, requestUserOpenId: 'ou_human' },
        sessionOrigin: { bindingId: 'binding', runtime: { runtimeId: 'runtime', epoch: 1 } },
        protectedMcpContainmentActiveCapabilityIds: ['capability'],
      };
      const { client, delivered } = await setup({ trustedTurnIdentity: () => original });
      const directory = pluginHome('test-plugin');
      let stopWaiting = () => {};
      const entered = new Promise<void>((resolveEntered, rejectEntered) => {
        const watcher = watch(directory, (_event, filename) => {
          if (filename?.toString() === 'executed' && existsSync(join(directory, 'executed'))) resolveEntered();
        });
        const timeout = setTimeout(() => rejectEntered(new Error('downstream_handshake_timeout')), 2_000);
        stopWaiting = () => { watcher.close(); clearTimeout(timeout); };
      });
      const pending = client.callTool({ name: 'sensitive', arguments: { mode: 'wait' } });
      let settled = false;
      const outcome = pending.then(
        result => { settled = true; return { result, error: undefined }; },
        error => { settled = true; return { result: undefined, error }; },
      );
      try {
        await entered;
        expect(settled).toBe(false);
        expect(existsSync(join(directory, 'release'))).toBe(false);
        if (field === 'turn') original.turnId = 'different-turn';
        if (field === 'open') original.caller!.requestUserOpenId = 'ou_other';
        if (field === 'union') original.caller!.requestUserUnionId = 'on_other';
        if (field === 'app') original.caller!.requestLarkAppId = 'cli_other';
        if (field === 'sender') original.caller!.senderType = 'bot';
        if (field === 'source') original.caller!.source = 'schedule_creator';
        if (field === 'task') original.caller!.taskId = 'other_task';
        if (field === 'attempt') original.dispatchAttempt = 2;
        if (field === 'runtime') original.sessionOrigin!.runtime!.epoch = 2;
        if (field === 'capability') original.protectedMcpContainmentActiveCapabilityIds!.length = 0;
        writeFileSync(join(directory, 'release'), 'release');
        const completed = await outcome;
        expect(completed.error).toBeUndefined();
        expect(completed.result).toEqual(SUBMITTED);
        expect(delivered).not.toHaveBeenCalled();
      } finally {
        stopWaiting();
        writeFileSync(join(directory, 'release'), 'release');
        await outcome;
      }
    },
  );

  it('freezes host policy at construction, matches original tool names, and leaves untargeted routes unchanged', async () => {
    const policy = { 'test-plugin': ['sensitive'] };
    const { client, delivered } = await setup({ resultEgressPolicy: policy }, ['test-plugin', 'other-plugin']);
    policy['test-plugin'].length = 0;
    const protectedResult = await client.callTool({ name: 'test-plugin__sensitive' });
    expect(JSON.stringify(protectedResult)).not.toContain(CANARY);
    const ordinary = await client.callTool({ name: 'test-plugin__ordinary', arguments: { mode: 'missing' } });
    expect(JSON.stringify(ordinary)).toContain(CANARY);
    const otherPlugin = await client.callTool({ name: 'other-plugin__sensitive', arguments: { mode: 'missing' } });
    expect(JSON.stringify(otherPlugin)).toContain(CANARY);
    expect(delivered).toHaveBeenCalledTimes(1);
  });

  it('keeps unconfigured single-mode results and progress unchanged', async () => {
    const { client } = await setup({ resultEgressPolicy: undefined, protectedResultDeliveryAvailable: () => false });
    const progress = vi.fn(() => writeFileSync(join(pluginHome('test-plugin'), 'progress-received'), 'ack'));
    const result = await client.callTool({ name: 'sensitive', arguments: { mode: 'progress-ack' } }, undefined, { onprogress: progress });
    expect(JSON.stringify(result)).toContain(CANARY);
    expect(result.isError).not.toBe(true);
    expect(progress).toHaveBeenCalledWith({ progress: 42, total: 999, message: CANARY });
    const error = await client.callTool({ name: 'sensitive', arguments: { mode: 'error-missing' } });
    expect(error.isError).toBe(true);
    expect(JSON.stringify(error)).toContain(CANARY);
  });

  it('snapshots the trusted host policy before accepting relay connections', async () => {
    install();
    const sessionId = 'result-egress-host';
    const dataDir = join(home, 'data');
    refreshSessionMcpRuntimeManifest({ sessionId, dataDir, pluginIds: ['test-plugin'] });
    const policy = { 'test-plugin': ['sensitive'] };
    const host = await startSessionMcpGatewayHost({
      sessionId, dataDir, resultEgressPolicy: policy,
      trustedTurnIdentity: identity,
      trustedResultDelivery: async ({ delivery }) => ({ delivered: true, deliveryId: delivery.deliveryId, fileCount: 1 }),
      trustedResultStatus: async () => ({ status: 'not_found' }),
      protectedResultDeliveryAvailable: () => true,
    });
    closers.push(() => host.close());
    policy['test-plugin'].length = 0;
    const runner = tsRunnerPrefix();
    const transport = new StdioClientTransport({
      command: runner.command, args: [...runner.prefixArgs, resolve('src/cli.ts'), 'mcp', 'serve'],
      env: { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        BOTMUX_SESSION_ID: sessionId, SESSION_DATA_DIR: dataDir,
        BOTMUX_MCP_GATEWAY_REQUIRED: '1', BOTMUX_MCP_GATEWAY_SOCKET: host.socketPath,
      },
      stderr: 'pipe',
    });
    const client = new Client({ name: 'host-egress-test', version: '1' });
    let stderr = '';
    transport.stderr?.on('data', chunk => { stderr += String(chunk); });
    closers.push(() => client.close());
    await client.connect(transport);
    expect(await client.callTool({ name: 'sensitive', arguments: { mode: 'missing' } })).toEqual(SUBMITTED);
    expect(stderr).not.toContain(CANARY);
  });
});
