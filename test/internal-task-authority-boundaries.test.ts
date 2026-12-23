import { afterEach, describe, expect, it } from 'vitest';
import { PluginMcpGateway, type GatewayTrustedTurnIdentity } from '../src/core/plugins/mcp/gateway.js';
import { INTERNAL_TASK_AUTHORITY_SCHEMA, type InternalTaskAuthorityContext } from '../src/services/internal-task-authority.js';
import { CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA, isCurrentInternalTaskAuthorityDocument, resolveCurrentInternalTaskAuthority } from '../src/cli/current-execution.js';
const executor = { appId: 'cli_worker', sessionId: 'worker-session', turnId: 'om_offer', workerGeneration: 4 };
function authority(): InternalTaskAuthorityContext {
  return { schema: INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'verified', mode: 'original_local',
    authorityId: 'e53e8dde-f4c2-40de-b479-ff046be9b514', taskId: 'task', parentTaskId: 'parent', attempt: 1, planRevision: 2,
    executor, origin: { appId: 'cli_origin', userOpenId: 'ou_original', sessionId: 'source-session', turnId: 'om_user', chatId: 'oc_user', verifiedEmail: 'user@example.test' },
    expiresAt: Date.now() + 60_000, liveness: 'active', purpose: 'execute' };
}
const gateways: PluginMcpGateway[] = [];
afterEach(async () => { for (const gateway of gateways.splice(0)) await gateway.close(); });
function gateway(identity: GatewayTrustedTurnIdentity) {
  const instance = new PluginMcpGateway([], { ...process.env, BOTMUX_SESSION_ID: executor.sessionId }, {
    trustedTurnIdentity: () => identity,
    protectedMcpPolicy: { capabilities: [{ id: 'test.internal', allowedPluginIds: ['access'], principal: 'verified-human-email', containmentProfile: 'local-stdio-secret-v1' }], protectedHomePaths: [], redactEnv: [] },
  }); gateways.push(instance);
  // Execute the real boundary methods with a local transport descriptor. No
  // plugin process/remote service is required to test metadata and grant policy.
  return instance as unknown as {
    withTrustedTurnMeta(params: object, identity: GatewayTrustedTurnIdentity, connection: object): { _meta?: Record<string, any> };
    httpHeaders(initial: HeadersInit | undefined, fixed: Record<string, string> | undefined): Headers;
  };
}
const local = { pluginId: 'access', server: { transport: 'stdio', protectedCapability: 'test.internal' }, protectedCapabilityId: 'test.internal' };
describe('internal authority CLI and MCP boundaries', () => {
  it('projects the original auth domain with an explicit non-human provenance, grants only provisioned local principal', () => {
    const identity: GatewayTrustedTurnIdentity = { internalTask: true, internalExecution: executor, internalAuthority: authority(), turnId: executor.turnId, protectedMcpContainmentActiveCapabilityIds: ['test.internal'],
      caller: { senderType: 'bot', requestLarkAppId: 'cli_worker', requestUserOpenId: 'ou_worker' } };
    const g = gateway(identity);
    const result = g.withTrustedTurnMeta({ _meta: { botmuxTrustedCaller: { senderType: 'user', requestUserOpenId: 'ou_forged' }, userTrace: 'kept' } }, identity, local);
    expect(result._meta?.botmuxTrustedCaller).toMatchObject({ source: 'internal_task', senderType: 'internal', requestLarkAppId: 'cli_origin', requestUserOpenId: 'ou_original' });
    expect(result._meta?.botmuxTrustedCaller.internalTask.origin).not.toHaveProperty('verifiedEmail');
    expect(result._meta?.botmuxTrustedPrincipal).toMatchObject({ appId: 'cli_origin', openId: 'ou_original', verifiedEmail: 'user@example.test', turnId: executor.turnId });
    expect(result._meta?.userTrace).toBe('kept');
  });
  it.each(['missing', 'blocked', 'stale-generation', 'expired'] as const)('does not fall back to a human or owner for %s internal authority', mode => {
    const context = authority();
    const identity: GatewayTrustedTurnIdentity = { internalTask: true, internalExecution: executor, internalAuthority: context, turnId: executor.turnId,
      caller: { senderType: 'user', requestLarkAppId: 'cli_owner', requestUserOpenId: 'ou_owner', verifiedEmail: 'owner@example.test' } };
    if (mode === 'missing') delete identity.internalAuthority;
    if (mode === 'blocked') identity.internalAuthority = { schema: INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'blocked', reason: 'origin_unverified' };
    if (mode === 'stale-generation') identity.internalExecution = { ...executor, workerGeneration: 5 };
    if (mode === 'expired' && context.status === 'verified') context.expiresAt = Date.now() - 1;
    expect(() => gateway(identity).withTrustedTurnMeta({}, identity, local)).toThrow('internal_task_authority_unverified');
  });
  it('never forwards original internal identity via HTTP trusted headers or remote MCP metadata', () => {
    const identity: GatewayTrustedTurnIdentity = { internalTask: true, internalExecution: executor, internalAuthority: authority(), turnId: executor.turnId };
    const g = gateway(identity);
    const headers = g.httpHeaders({ 'x-botmux-trusted-open-id': 'ou_forged', 'x-custom': 'keep' }, undefined);
    expect(headers.get('x-botmux-trusted-open-id')).toBeNull(); expect(headers.get('x-botmux-trusted-app-id')).toBeNull(); expect(headers.get('x-custom')).toBe('keep');
    expect(g.withTrustedTurnMeta({ _meta: { botmuxTrustedCaller: { requestUserOpenId: 'ou_forged' } } }, identity, { server: { transport: 'streamable-http' } })._meta).toBeUndefined();
  });
  it('leaves ordinary caller metadata unchanged when host has not identified an internal task', () => {
    const identity: GatewayTrustedTurnIdentity = { turnId: 'om_user', caller: { senderType: 'user', requestLarkAppId: 'cli_origin', requestUserOpenId: 'ou_original' } };
    expect(gateway(identity).withTrustedTurnMeta({}, identity, { server: { transport: 'stdio' } })._meta?.botmuxTrustedCaller).toMatchObject({ senderType: 'user', requestLarkAppId: 'cli_origin', requestUserOpenId: 'ou_original' });
  });
  it('requires internal endpoint proof to bind the outer live execution and preserves a blocked outcome', async () => {
    const document = { schema: CURRENT_INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'internal', larkAppId: executor.appId, sessionId: executor.sessionId, turnId: executor.turnId, workerGeneration: executor.workerGeneration, authority: authority() };
    expect(isCurrentInternalTaskAuthorityDocument(document)).toBe(true);
    expect(isCurrentInternalTaskAuthorityDocument({ ...document, workerGeneration: 99 })).toBe(false);
    const blocked = { ...document, authority: { schema: INTERNAL_TASK_AUTHORITY_SCHEMA, status: 'blocked', reason: 'missing_binding' } };
    const result = await resolveCurrentInternalTaskAuthority({ ipcPort: 1234, larkAppId: executor.appId, sessionId: executor.sessionId, fetchImpl: async (_url, request) => {
      expect(JSON.parse(String(request?.body))).toEqual({ sessionId: executor.sessionId }); return new Response(JSON.stringify(blocked));
    } });
    expect(result).toMatchObject({ status: 'internal', authority: { status: 'blocked', reason: 'missing_binding' } });
  });
});
