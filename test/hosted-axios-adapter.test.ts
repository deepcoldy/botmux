import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import axios from 'axios';
import qs from 'qs';
import * as lark from '@larksuiteoapi/node-sdk';
import {
  HOSTED_APP_ID,
  HOSTED_BOT_ID,
  HOSTED_GENERATION,
  HOSTED_HBT,
  HOSTED_INCARNATION,
  MACHINE_SECRET_CANARY,
  PLATFORM_SECRET_CANARY,
  PLATFORM_TAT,
  RANGE_PAYLOAD_TOTAL,
  machineTrafficText,
  rangePayload,
  startMockStack,
  upstreamTrafficText,
  type MockStack,
} from './helpers/hosted-edge-mock.js';
import {
  HOSTED_SYNTHETIC_OAUTH_BASE,
  getHostedProxyError,
  type AdapterRequestRecord,
  type TokenTermination,
} from '../src/im/lark/hosted/hosted-axios-adapter.js';
import {
  createHostedLarkClient,
  HOSTED_SYNTHETIC_ASSERTION,
  type CreateHostedLarkClientOptions,
} from '../src/im/lark/hosted/hosted-client-factory.js';
import { isLarkTransportError } from '../src/utils/lark-http-pool.js';

interface Harness {
  stack: MockStack;
  records: AdapterRequestRecord[];
  tokenTerminations: TokenTermination[];
  client: any;
}

async function makeHarness(options: { domain?: string; uploadPool?: boolean } = {}): Promise<Harness> {
  const stack = await startMockStack();
  const records: AdapterRequestRecord[] = [];
  const tokenTerminations: TokenTermination[] = [];
  const client = createHostedLarkClient({
    appId: HOSTED_APP_ID,
    platformUrl: stack.edgeBase,
    hostedBotId: HOSTED_BOT_ID,
    credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
    generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }),
    purpose: options.uploadPool ? 'upload' : 'normal',
    domain: options.domain ?? lark.Domain.Feishu,
    allowLoopbackHttp: true,
    onRecord: (record) => records.push(record),
    tokenTerminations,
  });
  return { stack, records, tokenTerminations, client };
}

function hostedOptions(stack: MockStack, overrides: Partial<CreateHostedLarkClientOptions> = {}): CreateHostedLarkClientOptions {
  return {
    appId: HOSTED_APP_ID,
    platformUrl: stack.edgeBase,
    hostedBotId: HOSTED_BOT_ID,
    credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
    generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }),
    purpose: 'probe',
    allowLoopbackHttp: true,
    ...overrides,
  };
}

describe('Hosted Axios adapter with the real Lark SDK', () => {
  let harness: Harness | null = null;
  afterEach(async () => {
    if (harness) {
      await harness.stack.stop();
      harness = null;
    }
  });

  it('S1-0 uses the pinned SDK with the required constructor and upload seams', () => {
    const pkgPath = require.resolve('@larksuiteoapi/node-sdk/package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    expect(pkg.name).toBe('@larksuiteoapi/node-sdk');
    expect(pkg.version).toBe('1.73.0');
    expect(typeof lark.Client).toBe('function');
    expect(typeof lark.DefaultCache).toBe('function');
    expect(typeof (lark as any).defaultHttpInstance?.create).toBe('function');
  });

  it('S1-1 retains the real SDK fail-fast behavior when no credential shape is supplied', () => {
    let caught: any;
    try { new lark.Client({ appId: HOSTED_APP_ID } as any); } catch (error) { caught = error; }
    expect(caught?.name).toBe('ClientAssertionError');
    expect(caught?.code).toBe(7104);
    expect(() => new lark.Client({ appId: HOSTED_APP_ID, appSecret: '' } as any)).toThrow();
  });

  it('S1-2 terminates cold assertion-token exchange locally and then uses the SDK cache', async () => {
    harness = await makeHarness();
    const { client, tokenTerminations: terms, stack, records } = harness;
    expect(terms).toHaveLength(0);

    const first = await client.tokenManager.getTenantAccessToken();
    expect(first).toMatch(/^hosted-opaque-/);
    expect(terms).toHaveLength(1);
    const requestData = typeof terms[0].requestData === 'string'
      ? JSON.parse(terms[0].requestData)
      : terms[0].requestData;
    expect(terms[0].url).toBe(`${HOSTED_SYNTHETIC_OAUTH_BASE}/oauth/v3/token`);
    expect(requestData).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: HOSTED_SYNTHETIC_ASSERTION,
      client_id: HOSTED_APP_ID,
    });

    expect(await client.tokenManager.getTenantAccessToken()).toBe(first);
    expect(terms).toHaveLength(1);
    // The sole upstream exchange belongs to the mock platform, not this machine.
    expect(stack.tokenExchanges).toHaveLength(1);
    expect(stack.tokenExchanges[0].body.app_secret).toBe(PLATFORM_SECRET_CANARY);
    expect(JSON.stringify(stack.tokenExchanges)).not.toContain(HOSTED_SYNTHETIC_ASSERTION);
    expect(records.every((record) => !record.originalUrl.includes('tenant_access_token/internal'))).toBe(true);
  });

  it('S1-3 preserves JSON envelopes, business/HTTP errors, query, hosted headers and empty-GET normalization', async () => {
    harness = await makeHarness();
    const { client, stack, records, tokenTerminations } = harness;
    const created: any = await client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: 'oc_hosted_chat', msg_type: 'text', content: JSON.stringify({ text: 'hosted hello' }) },
    });
    expect(created?.data?.message_id).toMatch(/^om_mock_/);
    const messageRecord = records.find((record) => record.kind === 'edge' && record.originalUrl.includes('/im/v1/messages'))!;
    expect(messageRecord.originalUrl).toBe('https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id');
    expect(messageRecord.edgeUrl).toContain(
      `/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-proxy/open-apis/im/v1/messages?receive_id_type=chat_id`,
    );
    expect(messageRecord.outgoingHeaders.authorization).toBe('Bearer [redacted]');
    expect(messageRecord.outgoingHeaders['user-agent']).toContain('oapi-node-sdk/1.73.0');

    const machineMessage = stack.requests.find((request) => request.role === 'machine->edge' && request.path.includes('/im/v1/messages'))!;
    expect(machineMessage.headers.authorization).toBe(`Bearer ${HOSTED_HBT}`);
    expect(machineMessage.headers.authorization).not.toContain(tokenTerminations[0].opaqueToken);
    expect(machineMessage.headers['x-botmux-hosted-bot-id']).toBe(HOSTED_BOT_ID);
    expect(machineMessage.headers['x-botmux-hosted-generation']).toBe(String(HOSTED_GENERATION));
    expect(machineMessage.headers['x-botmux-hosted-incarnation']).toBe(String(HOSTED_INCARNATION));
    expect(machineMessage.headers['x-botmux-request-id']).toEqual(expect.any(String));
    const upstreamMessage = stack.requests.find((request) => request.role === 'edge->upstream' && request.path === '/open-apis/im/v1/messages')!;
    expect(upstreamMessage.headers.authorization).toBe(`Bearer ${PLATFORM_TAT}`);
    expect(upstreamMessage.headers['x-botmux-hosted-bot-id']).toBeUndefined();
    expect(upstreamMessage.headers['x-botmux-request-id']).toBeUndefined();

    const chat: any = await client.im.v1.chat.get({ path: { chat_id: 'oc_hosted_chat' } });
    expect(chat?.data?.chat_id).toBe('oc_hosted_chat');
    const machineGet = stack.requests.find((request) => request.role === 'machine->edge' && request.path.includes('/im/v1/chats/'))!;
    expect(machineGet.bodyBytes).toBe(0);
    expect(machineGet.headers['content-type']).toBeUndefined();

    const echo: any = await client.request({
      method: 'GET',
      url: '/open-apis/spike/query-echo',
      params: { ids: ['a', 'b'], q: 'x' },
      paramsSerializer: (params: unknown) => qs.stringify(params, { arrayFormat: 'repeat' }),
    });
    expect(echo.rawSearch).toBe('?ids=a&ids=b&q=x');

    stack.controls.nextBusinessError = { code: 99991663, msg: 'mock invalid tenant access token' };
    const businessError: any = await client.im.v1.message.create({
      params: { receive_id_type: 'chat_id' },
      data: { receive_id: 'oc_x', msg_type: 'text', content: '{}' },
    });
    expect(businessError.code).toBe(99991663);

    stack.controls.httpFaults.push({
      match: /\/open-apis\/im\/v1\/chats\//,
      status: 502,
      headers: { 'x-botmux-proxy-error': 'upstream_bad_gateway' },
      body: { code: 99991400, msg: 'mock bad gateway' },
    });
    let gatewayError: any;
    try { await client.im.v1.chat.get({ path: { chat_id: 'oc_fault' } }); } catch (error) { gatewayError = error; }
    expect(gatewayError).toMatchObject({ isAxiosError: true, response: { status: 502, data: { code: 99991400 } } });
    expect(getHostedProxyError(gatewayError)).toBe('upstream_bad_gateway');

    stack.controls.httpFaults.push({
      match: /\/open-apis\/im\/v1\/chats\//,
      status: 429,
      headers: { 'retry-after': '2' },
      body: { code: 99991429, msg: 'rate limited mock' },
    });
    let rateError: any;
    try { await client.im.v1.chat.get({ path: { chat_id: 'oc_429' } }); } catch (error) { rateError = error; }
    expect(rateError?.response?.status).toBe(429);
    expect(rateError?.response?.headers?.['retry-after']).toBe('2');
  });

  it('S1-4 streams byte-exact multipart through the upload pool and supports caller-owned fresh-body retry', async () => {
    harness = await makeHarness({ uploadPool: true });
    const { client, stack, records } = harness;
    const image = Buffer.alloc(300_000);
    for (let index = 0; index < image.length; index++) image[index] = (index * 7 + 3) & 0xff;
    const uploaded: any = await client.im.v1.image.create({ data: { image_type: 'message', image } });
    expect(uploaded.image_key).toMatch(/^img_mock_/);
    expect(stack.uploads.find((upload) => upload.kind === 'image')).toMatchObject({
      fields: { image_type: 'message' }, fileField: 'image', size: image.length,
      sha256: createHash('sha256').update(image).digest('hex'),
    });
    const upstreamImage = stack.requests.find((request) => request.role === 'edge->upstream' && request.path === '/open-apis/im/v1/images')!;
    expect(upstreamImage.headers['content-type']).toMatch(/multipart\/form-data;\s*boundary=/);
    expect(records.find((record) => record.kind === 'edge' && record.originalUrl.includes('/im/v1/images'))?.bodyKind).toBe('form-data-stream');

    const file = Buffer.from('hosted-file-bytes-'.repeat(5000));
    const uploadedFile: any = await client.im.v1.file.create({
      data: { file_type: 'stream', file_name: 'hosted.bin', file },
    });
    expect(uploadedFile.file_key).toMatch(/^file_mock_/);
    expect(stack.uploads.find((upload) => upload.kind === 'file')?.sha256).toBe(createHash('sha256').update(file).digest('hex'));

    const large = Buffer.alloc(2 * 1024 * 1024, 0x5a);
    await client.im.v1.image.create({ data: { image_type: 'message', image: large } });
    const largeUpload = stack.uploads.filter((upload) => upload.kind === 'image').at(-1)!;
    expect(largeUpload.size).toBe(large.length);
    expect(largeUpload.sha256).toBe(createHash('sha256').update(large).digest('hex'));
    const stats = stack.forwardChunkStats.filter((entry) => entry.path === '/open-apis/im/v1/images');
    expect(stats.reduce((sum, entry) => sum + entry.bytes, 0)).toBeGreaterThanOrEqual(large.length);
    expect(stats.at(-1)!.chunks).toBeGreaterThan(1);

    const postsBefore = stack.requests.filter((request) => request.role === 'edge->upstream' && request.path === '/open-apis/im/v1/images').length;
    stack.controls.uploadFaults.push({ status: 500, body: { code: 50000, msg: 'mock upload gateway 500' } });
    let attempts = 0;
    let firstError: any;
    const retry = async () => {
      for (let index = 0; index < 3; index++) {
        try {
          attempts++;
          return await client.im.v1.image.create({
            data: { image_type: 'message', image: Buffer.alloc(123_456, attempts & 0xff) },
          });
        } catch (error) {
          firstError ??= error;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      throw firstError;
    };
    expect((await retry()).image_key).toMatch(/^img_mock_/);
    expect(attempts).toBe(2);
    expect(firstError?.response?.status).toBe(500);
    expect(isLarkTransportError(firstError)).toBe(false);
    expect(stack.requests.filter((request) => request.role === 'edge->upstream' && request.path === '/open-apis/im/v1/images')).toHaveLength(postsBefore + 2);
  });

  it('S1-5 preserves three OpenAPI origins and streaming Range 206 responses', async () => {
    const stack = await startMockStack();
    try {
      const origins = ['https://open.feishu.cn', 'https://open.larksuite.com', 'https://lark-gateway.example.com'];
      const records: AdapterRequestRecord[] = [];
      const clients = origins.map((domain) => createHostedLarkClient(hostedOptions(stack, {
        domain,
        onRecord: (record) => records.push(record),
      })));
      for (let index = 0; index < origins.length; index++) {
        const chat: any = await clients[index].im.v1.chat.get({ path: { chat_id: `oc_origin_${index}` } });
        expect(chat?.data?.chat_id).toBe(`oc_origin_${index}`);
        const record = records.filter((entry) => entry.kind === 'edge' && entry.originalUrl.includes('/chats/')).at(index)!;
        expect(new URL(record.originalUrl).origin).toBe(origins[index]);
        expect(record.edgeUrl).toContain(`/lark-proxy/open-apis/im/v1/chats/oc_origin_${index}`);
      }

      const stream: any = await clients[0].request({
        method: 'GET',
        url: '/open-apis/im/v1/messages/om_resource/resources/file_key',
        params: { type: 'image' },
        headers: { Range: 'bytes=0-1023' },
        responseType: 'stream',
      });
      expect(stream.statusCode).toBe(206);
      expect(stream.headers['content-range']).toBe(`bytes 0-1023/${RANGE_PAYLOAD_TOTAL}`);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      expect(Buffer.concat(chunks).equals(rangePayload().subarray(0, 1024))).toBe(true);

      const image: any = await clients[0].im.v1.image.get({
        path: { image_key: 'img_range_key' }, headers: { Range: 'bytes=1024-2047' },
      });
      expect(image.headers['content-range']).toBe('bytes 1024-2047/262144');
      const imageChunks: Buffer[] = [];
      for await (const chunk of image.getReadableStream()) imageChunks.push(Buffer.from(chunk));
      expect(Buffer.concat(imageChunks).equals(rangePayload().subarray(1024, 2048))).toBe(true);
    } finally {
      await stack.stop();
    }
  });

  it('S1-6 enforces canary isolation, strict edge auth/routes and transport-error shape', async () => {
    harness = await makeHarness();
    const { client, stack } = harness;
    await client.im.v1.chat.get({ path: { chat_id: 'oc_canary' } });
    const traffic = machineTrafficText(stack);
    expect(traffic).not.toContain(MACHINE_SECRET_CANARY);
    expect(traffic).not.toContain(PLATFORM_TAT);
    expect(/app_secret|client_secret/.test(traffic)).toBe(false);
    expect(upstreamTrafficText(stack)).toContain(PLATFORM_SECRET_CANARY);

    const upstreamBefore = stack.requests.filter((request) => request.role === 'edge->upstream').length;
    const badClient = createHostedLarkClient(hostedOptions(stack, {
      credentialProvider: async () => ({ hbt: 'hbt_wrong_value' }),
    }));
    await expect(badClient.im.v1.chat.get({ path: { chat_id: 'oc_x' } })).rejects.toMatchObject({ response: { status: 401 } });
    expect(stack.requests.filter((request) => request.role === 'edge->upstream')).toHaveLength(upstreamBefore);

    const missingHeaders = await fetch(
      `${stack.edgeBase}/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-proxy/open-apis/im/v1/chats/oc_x`,
      { headers: { authorization: `Bearer ${HOSTED_HBT}` } },
    );
    expect(missingHeaders.status).toBe(400);
    const missingGeneration = await fetch(
      `${stack.edgeBase}/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-proxy/open-apis/im/v1/chats/oc_x`,
      { headers: {
        authorization: `Bearer ${HOSTED_HBT}`,
        'x-botmux-hosted-bot-id': HOSTED_BOT_ID,
        'x-botmux-hosted-incarnation': String(HOSTED_INCARNATION),
        'x-botmux-request-id': 'req_missing_generation',
      } },
    );
    expect(missingGeneration.status).toBe(400);
    const bareToken = await fetch(`${stack.edgeBase}/open-apis/auth/v3/tenant_access_token/internal`, { method: 'POST', body: '{}' });
    expect(bareToken.status).toBe(404);

    const deadPort = await new Promise<number>((resolve) => {
      const server = net.createServer();
      server.listen(0, '127.0.0.1', () => {
        const address = server.address() as net.AddressInfo;
        server.close(() => resolve(address.port));
      });
    });
    const deadClient = createHostedLarkClient(hostedOptions(stack, { platformUrl: `http://127.0.0.1:${deadPort}` }));
    let deadError: any;
    try { await deadClient.im.v1.chat.get({ path: { chat_id: 'oc_x' } }); } catch (error) { deadError = error; }
    expect(deadError).toBeTruthy();
    expect(isLarkTransportError(deadError)).toBe(true);
  });

  it('S1-7 propagates caller AbortSignal and timeout as response-less Axios failures', async () => {
    harness = await makeHarness();
    const { client } = harness;
    const controller = new AbortController();
    const aborting = client.request({
      method: 'GET', url: '/open-apis/hosted-test/slow', params: { delayMs: 250 }, signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    let abortError: any;
    try { await aborting; } catch (error) { abortError = error; }
    expect(abortError).toMatchObject({ isAxiosError: true, code: 'ERR_CANCELED' });
    expect(isLarkTransportError(abortError)).toBe(true);

    let timeoutError: any;
    try {
      await client.request({ method: 'GET', url: '/open-apis/hosted-test/slow', params: { delayMs: 250 }, timeout: 30 });
    } catch (error) { timeoutError = error; }
    expect(timeoutError).toMatchObject({ isAxiosError: true, code: 'ECONNABORTED' });
    expect(isLarkTransportError(timeoutError)).toBe(true);
  });

  it('S1-8 rejects non-tenant grants and every credential exchange path before any socket request', async () => {
    harness = await makeHarness();
    const { client, stack, records, tokenTerminations } = harness;
    const socketsBefore = stack.requests.length;

    // Real SDK user OAuth methods also carry the synthetic assertion fields;
    // grant_type and the exact four-field tenant shape must still reject them.
    for (const [run, canary] of [
      [() => client.accessToken.refresh({ refreshToken: 'refresh_canary' }), 'refresh_canary'],
      [() => client.accessToken.retrieveByAuthorizationCode({ code: 'authorization_code_canary' }), 'authorization_code_canary'],
    ] as const) {
      let error: any;
      try { await run(); } catch (reason) { error = reason; }
      expect(error?.name).toBe('AccessTokenError');
      expect(error?.message).toContain('exact tenant JWT-bearer assertion');
      expect(String(error?.message)).not.toContain(canary);
    }
    expect(tokenTerminations).toHaveLength(0);

    const exact = {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      client_id: HOSTED_APP_ID,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: HOSTED_SYNTHETIC_ASSERTION,
    };
    const invalidAssertions = [
      { ...exact, grant_type: 'refresh_token' },
      { ...exact, client_id: 'cli_other' },
      { ...exact, client_assertion_type: 'wrong-assertion-type' },
      { ...exact, client_assertion: 'wrong-assertion' },
      { ...exact, refresh_token: 'must-not-be-extra' },
    ];
    for (const data of invalidAssertions) {
      await expect(client.httpInstance.request({
        method: 'POST', url: `${HOSTED_SYNTHETIC_OAUTH_BASE}/oauth/v3/token`, data,
      })).rejects.toMatchObject({ code: 'ERR_HOSTED_TRANSPORT' });
    }

    const forbiddenPaths = [
      '/oauth/v3/token',
      '/open-apis/auth/v3/app_access_token/internal',
      '/open-apis/auth/v3/app_access_token',
      '/open-apis/auth/v3/tenant_access_token/internal',
      '/open-apis/auth/v3/tenant_access_token',
      '/open-apis/authen/v1/access_token',
      '/open-apis/authen/v1/refresh_access_token',
      '/open-apis/authen/v1/oidc/access_token',
      '/open-apis/authen/v1/oidc/refresh_access_token',
      '/open-apis/authen/v2/oauth/token',
    ];
    // Exercise every forbidden endpoint with an encoded unreserved character,
    // not just the original tenant-token example.
    const encodedForbiddenPaths = forbiddenPaths.map(path => path.replace(/[a-z]/,
      char => `%${char.charCodeAt(0).toString(16)}`));
    const ambiguousPaths = [
      '/open-apis/auth/v3/tenant_access_token%5finternal',
      '/open-apis/auth/v3/tenant_access_token%5Finternal',
      '/open-apis/auth/v3/%74enant_access_token/internal',
      '/open-apis/auth/v3/tenant_access_token%255finternal',
      '/open-apis/auth/v3/tenant_access_token%zzinternal',
      '/open-apis/auth/v3/tenant_access_token%c0%afinternal',
      '/open-apis/im%2fv1/chats',
      '/open-apis/im%5cv1/chats',
    ];
    for (const url of [...forbiddenPaths, ...encodedForbiddenPaths, ...ambiguousPaths]) {
      await expect(client.request({
        method: 'POST', url, data: { app_id: HOSTED_APP_ID, app_secret: MACHINE_SECRET_CANARY },
      })).rejects.toMatchObject({ code: 'ERR_HOSTED_TRANSPORT' });
    }
    expect(records.filter((record) => record.kind === 'edge')).toHaveLength(0);
    expect(stack.requests).toHaveLength(socketsBefore);
    expect(machineTrafficText(stack)).not.toContain(MACHINE_SECRET_CANARY);
  });

  it('S1-9 uses Axios-native query serialization for defaults, URLSearchParams and object serializers', async () => {
    harness = await makeHarness();
    const { client } = harness;
    let receivedSerializerOptions: any;
    const serializer = {
      encode: (value: unknown) => encodeURIComponent(String(value)).replace(/%20/g, '+'),
      serialize: (params: any, options: any) => {
        receivedSerializerOptions = options;
        return `q=${options.encode(params.q)}`;
      },
    };
    const cases = [
      { params: { ids: ['a', 'b'], nested: { x: 'y' }, when: new Date('2026-01-02T03:04:05.000Z') } },
      { params: new URLSearchParams([['ids', 'a'], ['ids', 'b'], ['q', 'x y']]) },
      { params: { q: 'a b' }, paramsSerializer: serializer },
    ];
    for (const request of cases) {
      const expected = new URL(axios.getUri({
        url: 'https://open.feishu.cn/open-apis/spike/query-echo', ...request,
      })).search;
      receivedSerializerOptions = undefined;
      const echo: any = await client.httpInstance.request({
        method: 'GET', url: 'https://open.feishu.cn/open-apis/spike/query-echo', ...request,
      });
      expect(echo.rawSearch).toBe(expected);
    }
    expect(receivedSerializerOptions?.encode).toBe(serializer.encode);
    expect(receivedSerializerOptions?.serialize).toBe(serializer.serialize);
  });

  it('S1-10 prevents config.auth from replacing or leaking the hosted Bearer credential', async () => {
    harness = await makeHarness();
    const { client, stack } = harness;
    const basic = Buffer.from('basic_user:basic_pass').toString('base64');
    await client.request({
      method: 'GET',
      url: '/open-apis/spike/query-echo',
      auth: { username: 'basic_user', password: 'basic_pass' },
    });
    const machineRequest = stack.requests.filter(
      (request) => request.role === 'machine->edge' && request.path.includes('/lark-proxy/open-apis/spike/query-echo'),
    ).at(-1)!;
    expect(machineRequest.headers.authorization).toBe(`Bearer ${HOSTED_HBT}`);
    expect(machineRequest.headers.authorization).not.toBe(`Basic ${basic}`);
    expect(machineTrafficText(stack)).not.toContain(basic);
  });
});
