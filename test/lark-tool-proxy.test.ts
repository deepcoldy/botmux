import { afterEach, describe, expect, it } from 'vitest';
import { createHostedLarkClient } from '../src/im/lark/hosted/hosted-client-factory.js';
import { executeHostedLarkToolRequest, validateLarkToolProxyRequest } from '../src/core/lark-tool-proxy.js';
import { startMockStack, HOSTED_APP_ID, HOSTED_BOT_ID, HOSTED_HBT, HOSTED_GENERATION, HOSTED_INCARNATION,
  type MockStack } from './helpers/hosted-edge-mock.js';

let stack: MockStack | undefined;
afterEach(async () => { await stack?.stop(); stack = undefined; });
describe('hosted native CLI proxy boundary', () => {
  it.each([
    { path: 'https://attacker.example/open-apis/im/v1/chats' },
    { path: '/open-apis/../../oauth/v3/token' },
    { path: '/open-apis/%2e%2e/oauth/v3/token' },
    { path: '/open-apis/spike/%252e%252e/oauth/v3/token' },
    { path: '/open-apis/im%2fv1/chats' },
    { path: '/open-apis/im\\v1/chats' },
    { path: '/open-apis/auth/v3/tenant_access_token%5finternal' },
    { path: '/open-apis/auth/v3/tenant_access_token%5Finternal' },
    { path: '/open-apis/auth/v3/%74enant_access_token/internal' },
    { path: '/open-apis/auth/v3/tenant_access_token%255finternal' },
    { path: '/open-apis/auth/v3/tenant_access_token%zzinternal' },
    { path: '/open-apis/auth/v3/tenant_access_token%c0%afinternal' },
    { headers: { authorization: 'Bearer caller-token' } },
    { headers: { cookie: 'session=caller' } },
    { body: 'bad-base64' },
    { method: 'CONNECT' },
  ])('rejects a request that crosses the hosted API boundary: %j', extra => {
    expect(() => validateLarkToolProxyRequest({ method: 'GET', path: '/open-apis/im/v1/chats', headers: {}, body: '', ...extra })).toThrow();
  });
  it('preserves real hosted adapter HTTP status and bytes without a tenant-token exchange', async () => {
    stack = await startMockStack();
    const originalExchanges = [...stack.tokenExchanges];
    const client = createHostedLarkClient({ appId: HOSTED_APP_ID, platformUrl: stack.edgeBase, hostedBotId: HOSTED_BOT_ID,
      credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
      generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }), allowLoopbackHttp: true });
    const result = await executeHostedLarkToolRequest(client, { method: 'GET', path: '/open-apis/im/v1/chats/oc_fixture', headers: {}, body: '' });
    expect(result.status).toBe(200);
    expect(JSON.parse(Buffer.from(result.body, 'base64').toString()).code).toBe(0);
    expect(stack.tokenExchanges).toEqual(originalExchanges);
    expect(stack.requests.filter(r => r.role === 'machine->edge')).toHaveLength(1);
  });
  it('uses the canonical form only for validation and forwards the original encoded business path', async () => {
    stack = await startMockStack();
    const client = createHostedLarkClient({ appId: HOSTED_APP_ID, platformUrl: stack.edgeBase, hostedBotId: HOSTED_BOT_ID,
      credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
      generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }), allowLoopbackHttp: true });
    const result = await executeHostedLarkToolRequest(client, { method: 'GET', path: '/open-apis/spike/%71uery-echo', headers: {}, body: '' });
    // The mock upstream deliberately does not decode this unknown route; its 404
    // proves that validation did not rewrite the forwarded business path.
    expect(result.status).toBe(404);
    expect(stack.requests.filter(r => r.role === 'machine->edge').map(r => r.path)).toEqual([
      `/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-proxy/open-apis/spike/%71uery-echo`,
    ]);
  });
});
