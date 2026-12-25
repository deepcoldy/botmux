import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { PluginMcpGateway, type GatewayTrustedTurnIdentity } from '../src/core/plugins/mcp/gateway.js';
import { refreshSessionMcpRuntimeManifest } from '../src/core/plugins/mcp/session-runtime.js';
import { HOST_SESSION_READ_TOOL_NAMES } from '../src/core/plugins/mcp/session-read-tools.js';
import { isCurrentReadOnlyMcpExecution } from '../src/core/plugins/mcp/read-only-policy.js';
import { executeSubstituteSessionReadTool } from '../src/core/substitute-session-read.js';
import { substituteReadOnlyMcpTools } from '../src/core/substitute-mode-policy.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';

let home: string;
let dataDir: string;
let scope: WorkerSessionEventScope;
let identity: GatewayTrustedTurnIdentity;
let gateway: PluginMcpGateway | undefined;
let client: Client | undefined;
let runSessionTool: ReturnType<typeof vi.fn>;
let readChatInfo: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'botmux-substitute-mcp-'));
  dataDir = join(home, '.botmux', 'data');
  vi.stubEnv('HOME', home);
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  const hostTools = substituteReadOnlyMcpTools(
    { reader: ['open_lark_read_document', 'open_lark_list_messages'] },
    { external: true, trust: 'external' },
    { plugins: { reader: {} } } as any,
  );
  expect(hostTools).toEqual({});
  const manifest = refreshSessionMcpRuntimeManifest({
    sessionId: 'substitute-session', pluginIds: [], hostMcpEnabled: false, hostReadOnlyMcpTools: hostTools, dataDir,
  });
  expect(manifest.entries).toEqual([]);
  scope = new WorkerSessionEventScope({ appId: 'cli_current', sessionId: 'substitute-session' }, { workerId: 'worker', generation: 1 });
  const binding = scope.beginRuntime();
  const runtime = { runtimeId: 'runtime-current', epoch: 1 };
  scope.assign(binding.bindingId, runtime);
  const execution = { executionId: 'execution-current', turnId: 'turn-current', dispatchAttempt: 1 };
  scope.noteAdmission({ ref: execution, runtime, phase: 'accepted' });
  identity = { turnId: execution.turnId, dispatchAttempt: 1, sessionOrigin: { bindingId: binding.bindingId, runtime, execution } };
  runSessionTool = vi.fn();
  readChatInfo = vi.fn(async () => ({ chatId: 'oc_current', name: 'External current', external: true, members: [{ openId: 'ou_one', name: 'One' }] }));
  gateway = new PluginMcpGateway(undefined, { ...process.env, BOTMUX_SESSION_ID: 'substitute-session', SESSION_DATA_DIR: dataDir }, {
    trustedTurnIdentity: () => identity,
    readOnly: { tools: hostTools, authorize: () => false },
    trustedResultStatus: vi.fn(),
    substituteSessionRead: {
      authorize: candidate => isCurrentReadOnlyMcpExecution(candidate, scope),
      handle: ({ tool, arguments: args, assertCurrent }) => executeSubstituteSessionReadTool({
        tool,
        arguments: args,
        context: { sessionId: 'substitute-session', chatId: 'oc_current', larkAppId: 'cli_current', dataDir },
        deps: { assertCurrent, runSessionTool, readChatInfo },
      }),
    },
  });
  client = new Client({ name: 'substitute-read-test', version: '1' }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([gateway.connect(b), client.connect(a)]);
});

afterEach(async () => {
  await client?.close();
  await gateway?.close();
  client = undefined;
  gateway = undefined;
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('substitute-only host MCP tools', () => {
  it('exposes exactly three built-ins with an empty plugin snapshot and no delivery status', async () => {
    const tools = (await client!.listTools()).tools;
    expect(tools.map(tool => tool.name)).toEqual([...HOST_SESSION_READ_TOOL_NAMES]);
    expect(tools.some(tool => tool.name === 'botmux_result_delivery_status')).toBe(false);
    expect(tools.every(tool => tool.inputSchema.additionalProperties === false)).toBe(true);
    expect(client!.getServerCapabilities()?.resources).toBeUndefined();
    expect(client!.getServerCapabilities()?.prompts).toBeUndefined();

    const result = await client!.callTool({ name: 'botmux_chat_info', arguments: { memberLimit: 20 } });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content as any)[0].text)).toMatchObject({ chatId: 'oc_current', external: true, members: [{ openId: 'ou_one' }] });
    expect(readChatInfo).toHaveBeenCalledWith('cli_current', 'oc_current', { memberLimit: 20 });
  });

  it('rejects cross-session selectors before host execution and filters private history', async () => {
    runSessionTool.mockResolvedValue({ outcome: 'completed', exitCode: 0, stderr: '', stdout: JSON.stringify({
      sessionId: 'substitute-session', chatId: 'oc_current', total: 2,
      messages: [{ messageId: 'om_public', source: 'feishu' }, { turnId: 'secret', source: 'dashboard', visibility: 'private', content: 'PRIVATE' }],
    }) });
    const rejected = await client!.callTool({ name: 'botmux_history', arguments: { chatId: 'oc_other' } });
    expect(rejected.isError).toBe(true);
    expect(JSON.parse((rejected.content as any)[0].text).error.code).toBe('session_context_forbidden');
    expect(runSessionTool).not.toHaveBeenCalled();

    const result = await client!.callTool({ name: 'botmux_history', arguments: { scope: 'chat', limit: 20 } });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse((result.content as any)[0].text).messages).toEqual([{ messageId: 'om_public', source: 'feishu' }]);
    expect(runSessionTool).toHaveBeenCalledWith({ tool: 'history', scope: 'chat', limit: 20 });
  });

  it('refuses a stale execution before any host read', async () => {
    scope.noteAdmission({ ref: identity.sessionOrigin!.execution!, runtime: identity.sessionOrigin!.runtime!, phase: 'cancelled' });
    await expect(client!.callTool({ name: 'botmux_history', arguments: {} })).rejects.toThrow(/current authorized execution/);
    expect(runSessionTool).not.toHaveBeenCalled();
  });

  it('discards a completed host read after its execution is cancelled in flight', async () => {
    let release!: (value: unknown) => void;
    runSessionTool.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const call = client!.callTool({ name: 'botmux_history', arguments: {} });
    await vi.waitFor(() => { expect(runSessionTool).toHaveBeenCalledTimes(1); });
    scope.noteAdmission({ ref: identity.sessionOrigin!.execution!, runtime: identity.sessionOrigin!.runtime!, phase: 'cancelled' });
    release({ outcome: 'completed', exitCode: 0, stderr: '', stdout: JSON.stringify({ sessionId: 'substitute-session', chatId: 'oc_current', messages: [] }) });
    await expect(call).rejects.toThrow(/current authorized execution/);
  });
});
