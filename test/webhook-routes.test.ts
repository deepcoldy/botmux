import { createHash, createHmac, createPrivateKey, sign as signEd25519 } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  connectorTriggerPresentation,
  resolveConnectorMentionIdentities,
  resolveConnectorTriggerPresentation,
  verifyWebhookSignature,
  verifyWebhookToken,
  __testOnly_resetWebhookRouteState,
} from '../src/dashboard/webhook-routes.js';
import { __testOnly_resetWebhookIdempotency } from '../src/services/webhook-idempotency.js';
import type { ConnectorDefinition } from '../src/services/connector-store.js';
import { WEBHOOK_WORKING_DIR_HEADER } from '../src/services/trigger-types.js';

let server: Server | null = null;
let baseUrl = '';
let dataDir = '';
let prevDataDir: string | undefined;

async function startWebhookServer(opts: {
  platformBridge?: boolean;
  createLifecycleGroup?: any;
  proxyToDaemon?: any;
  resolveMentionIdentities?: any;
} = {}): Promise<void> {
  __testOnly_resetWebhookRouteState();
  __testOnly_resetWebhookIdempotency();
  const { handleWebhookRoute } = await import('../src/dashboard/webhook-routes.js');
  const { registerPlatformTunnelBridge } = await import('../src/platform/tunnel-peers.js');
  const proxyToDaemon = opts.proxyToDaemon ?? vi.fn(async () => ({
    status: 200,
    text: async () => JSON.stringify({ ok: true, triggerId: 'trg_upstream', action: 'delivered', target: { kind: 'turn', chatId: 'oc_new' } }),
  })) as any;
  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    if (await handleWebhookRoute(req, res, url, {
      proxyToDaemon,
      createLifecycleGroup: opts.createLifecycleGroup,
      resolveMentionIdentities: opts.resolveMentionIdentities,
    })) return;
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  if (opts.platformBridge) {
    server.on('connection', socket => socket.once('close', registerPlatformTunnelBridge(socket.remotePort)));
  }
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad test server address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
}

function sign(secret: string, ts: string, raw: string): string {
  return createHmac('sha256', secret).update(ts).update('.').update(raw).digest('base64url');
}

async function postWebhook(
  connectorId: string,
  nonce: string,
  body: unknown,
  query = '',
): Promise<any> {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const res = await fetch(`${baseUrl}/webhook/${encodeURIComponent(connectorId)}${query}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-botmux-timestamp': ts,
      'x-botmux-nonce': nonce,
      'x-botmux-signature': sign('secret', ts, raw),
    },
    body: raw,
  });
  return { status: res.status, body: await res.json() };
}

it('rejects a top-level owner actor on authenticated HMAC and bearer webhooks', async () => {
  const proxyToDaemon = vi.fn();
  await startWebhookServer({ proxyToDaemon });
  const signed = await seedNewGroupConnector();
  const token = await seedTokenConnector();
  for (const [index, body] of [{ actor: 'owner', event: 'fixture' }, { runAs: 'ou_person', event: 'fixture' }].entries()) {
    expect(await postWebhook(signed.id, `fixture-actor-nonce-${index}`, body))
      .toMatchObject({ status: 403, body: { errorCode: 'actor_not_allowed' } });
    const response = await fetch(`${baseUrl}/webhook/${token.id}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok_plain_value' },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ errorCode: 'actor_not_allowed' });
  }
  expect(proxyToDaemon).not.toHaveBeenCalled();
});

async function seedWorkflowConnector(input: {
  mode: 'fixed' | 'dynamic' | 'new-group';
  dedup?: boolean;
}): Promise<ConnectorDefinition> {
  const { createWebhookSecret } = await import('../src/services/webhook-key.js');
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const secret = createWebhookSecret('secret');
  return upsertConnector({
    id: `conn_workflow_${input.mode.replace('-', '_')}_${input.dedup ? 'dedup' : 'plain'}`,
    name: 'Legacy workflow connector',
    enabled: true,
    verify: {
      type: 'hmac-sha256',
      secretRef: secret.ref,
      signatureHeader: 'x-botmux-signature',
      timestampHeader: 'x-botmux-timestamp',
      nonceHeader: 'x-botmux-nonce',
      toleranceSeconds: 300,
    },
    target: {
      mode: input.mode,
      kind: 'workflow',
      botId: 'app1',
      ...(input.mode === 'fixed' ? { chatId: 'oc_legacy' } : {}),
      workflowId: 'weekly-report',
    },
    promptEnvelope: {
      sourceName: 'legacy-workflow',
      headerAllowlist: [],
      includeRawText: false,
      maxBodyBytes: 1024,
    },
    loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
    lifecycleExtractors: input.dedup ? { dedupKey: '$.alert.id' } : null,
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
  });
}

async function seedNewGroupConnector(): Promise<ConnectorDefinition> {
  const { createWebhookSecret } = await import('../src/services/webhook-key.js');
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const secret = createWebhookSecret('secret');
  return upsertConnector({
    id: 'conn_new_group',
    name: 'Alerts',
    enabled: true,
    verify: {
      type: 'hmac-sha256',
      secretRef: secret.ref,
      signatureHeader: 'x-botmux-signature',
      timestampHeader: 'x-botmux-timestamp',
      nonceHeader: 'x-botmux-nonce',
      toleranceSeconds: 300,
    },
    target: { mode: 'new-group', kind: 'turn', botId: 'app1', botIds: ['app1', 'app2'] },
    promptEnvelope: { sourceName: 'alerts', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024 },
    loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
    lifecycleExtractors: { dedupKey: '$.alert.id' },
    createdAt: '2026-05-24T00:00:00.000Z',
    updatedAt: '2026-05-24T00:00:00.000Z',
  });
}

async function seedNoDedupConnector(): Promise<ConnectorDefinition> {
  const { createWebhookSecret } = await import('../src/services/webhook-key.js');
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const secret = createWebhookSecret('tok_plain_value');
  return upsertConnector({
    id: 'conn_nodedup',
    name: 'Per-event rooms',
    enabled: true,
    verify: { type: 'token', secretRef: secret.ref, signatureHeader: 'x-botmux-signature', timestampHeader: 'x-botmux-timestamp', nonceHeader: 'x-botmux-nonce', toleranceSeconds: 300 },
    target: { mode: 'new-group', kind: 'turn', botId: 'app1' },
    promptEnvelope: { sourceName: 'events', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024 },
    loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
    lifecycleExtractors: null,
    createdAt: '2026-06-06T00:00:00.000Z',
    updatedAt: '2026-06-06T00:00:00.000Z',
  });
}

async function seedTokenConnector(): Promise<ConnectorDefinition> {
  const { createWebhookSecret } = await import('../src/services/webhook-key.js');
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const secret = createWebhookSecret('tok_plain_value');
  return upsertConnector({
    id: 'conn_token',
    name: 'Simple',
    enabled: true,
    verify: {
      type: 'token',
      secretRef: secret.ref,
      signatureHeader: 'x-botmux-signature',
      timestampHeader: 'x-botmux-timestamp',
      nonceHeader: 'x-botmux-nonce',
      toleranceSeconds: 300,
    },
    target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_fixed' },
    promptEnvelope: { sourceName: 'simple', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024 },
    loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
    lifecycleExtractors: null,
    createdAt: '2026-06-05T00:00:00.000Z',
    updatedAt: '2026-06-05T00:00:00.000Z',
  });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-webhook-route-'));
  prevDataDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = dataDir;
});

afterEach(async () => {
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = null;
  if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = prevDataDir;
  vi.restoreAllMocks();
});

describe('webhook route verification helpers', () => {
  it('binds the person in a Go-signed delivery after connector verification and consumes its proof once', async () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/webhook-user.json', import.meta.url), 'utf8'));
    const dispatch = vi.fn(async (_bot: string, _path: string, _init: RequestInit) =>
      new Response(JSON.stringify({ ok: true, triggerId: 'verified-turn', action: 'delivered' })));
    await startWebhookServer({ platformBridge: true, proxyToDaemon: dispatch });
    await seedTokenConnector();
    const { registerWebhookUserKey, userWebhookPrefix, webhookAssertionHeader } = await import('../src/platform/webhook-user.js');
    const { validateTriggerRequest } = await import('../src/services/trigger-types.js');
    registerWebhookUserKey({}, fixture.machine, fixture.publicKey);
    const clock = vi.spyOn(Date, 'now').mockReturnValue((fixture.at - 5) * 1000);
    const post = (body: string, headers: Record<string, string> = {}) => fetch(baseUrl + userWebhookPrefix + fixture.target, {
      method: 'POST', headers: { ...fixture.headers, [webhookAssertionHeader]: fixture.assertion, ...headers }, body,
    });
    expect((await post(fixture.body, { authorization: 'Bearer invalid' })).status).toBe(401);
    expect((await post(fixture.body + ' ')).status).toBe(401);
    expect((await post(fixture.body, { 'x-botmux-chat-id': 'elsewhere' })).status).toBe(401);
    expect(dispatch).not.toHaveBeenCalled();
    expect((await post(fixture.body)).status).toBe(200);
    const [, path, init] = dispatch.mock.calls[0]!;
    expect(path).toBe('/api/trigger/webhook-user');
    const trigger = JSON.parse(String(init.body));
    expect(trigger.runAs).toBe('person@example.com');
    expect(trigger.envelope).toMatchObject({ trusted: false, payload: { sender_username: 'unverified', alert: 'ci-red' } });
    expect(trigger.payloadTrusted).toBeUndefined();
    expect(String(init.body)).not.toContain(fixture.assertion);
    expect(validateTriggerRequest(trigger, true).ok).toBe(true);
    expect(validateTriggerRequest(trigger).ok).toBe(false);
    clock.mockReturnValue((fixture.at + 26) * 1000);
    expect((await post(fixture.body)).status).toBe(409);
    clock.mockReturnValue((fixture.at + 30) * 1000);
    expect((await post(fixture.body)).status).toBe(401);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('passes a signed tool handoff only on the trusted IPC hop', async () => {
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/webhook-user.json', import.meta.url), 'utf8'));
    const dispatch = vi.fn(async (_bot: string, _path: string, _init: RequestInit) =>
      new Response(JSON.stringify({ ok: true, triggerId: 'verified-credential-turn', action: 'delivered' })));
    await startWebhookServer({ platformBridge: true, proxyToDaemon: dispatch });
    await seedTokenConnector();
    const { registerWebhookUserKey, userWebhookPrefix, webhookAssertionHeader } = await import('../src/platform/webhook-user.js');
    registerWebhookUserKey({}, fixture.machine, fixture.publicKey);
    vi.spyOn(Date, 'now').mockReturnValue(fixture.at * 1000);
    const [header, encodedClaims] = String(fixture.assertion).split('.');
    const claims = JSON.parse(Buffer.from(encodedClaims!, 'base64url').toString('utf8'));
    const data = `${header}.${Buffer.from(JSON.stringify({ ...claims, credential: true })).toString('base64url')}`;
    const seed = createHmac('sha256', 'webhook conformance fixture').update('botmux/webhook-user/v1/ed25519').digest('base64url');
    const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', x: fixture.publicKey, d: seed }, format: 'jwk' });
    const proof = `${data}.${signEd25519(null, Buffer.from(data), key).toString('base64url')}`;
    const res = await fetch(baseUrl + userWebhookPrefix + fixture.target, {
      method: 'POST',
      headers: { ...fixture.headers, [webhookAssertionHeader]: proof, 'x-botmux-daemon-webhook-tool-proof': 'caller override', 'x-botmux-daemon-webhook-chat-scope': '["oc_forged"]' },
      body: fixture.body,
    });
    expect(res.status).toBe(200);
    const [, path, init] = dispatch.mock.calls[0]!;
    expect(path).toBe('/api/trigger/webhook-user');
    expect(new Headers(init.headers).get('x-botmux-daemon-webhook-tool-proof')).toBe(proof);
    expect(new Headers(init.headers).get('x-botmux-daemon-webhook-chat-scope')).toBe('["oc_fixed"]');
    expect(String(init.body)).not.toContain(proof);
    expect(String(init.body)).not.toContain('caller override');
  });

  it.each([{ allowChats: [] }, { allowChats: ['oc_fixed'] }, { allowChats: ['oc_fixed', 'oc_other'] }])(
    'derives the dynamic connector chat scope from allowChats ($allowChats)',
    async ({ allowChats }) => {
      const fixture = JSON.parse(readFileSync(new URL('./fixtures/webhook-user.json', import.meta.url), 'utf8'));
      const dispatch = vi.fn(async () => new Response(JSON.stringify({ ok: true, triggerId: 'dynamic-verified' })));
      await startWebhookServer({ platformBridge: true, proxyToDaemon: dispatch });
      const connector = await seedTokenConnector();
      const { upsertConnector } = await import('../src/services/connector-store.js');
      upsertConnector({ ...connector, target: { mode: 'dynamic', kind: 'turn', botId: 'app1', allowChats } });
      const { registerWebhookUserKey, userWebhookPrefix, webhookAssertionHeader } = await import('../src/platform/webhook-user.js');
      registerWebhookUserKey({}, fixture.machine, fixture.publicKey);
      vi.spyOn(Date, 'now').mockReturnValue(fixture.at * 1000);
      const res = await fetch(baseUrl + userWebhookPrefix + fixture.target, {
        method: 'POST',
        headers: { ...fixture.headers, [webhookAssertionHeader]: fixture.assertion },
        body: fixture.body,
      });
      expect(res.status).toBe(200);
      const [, , init] = dispatch.mock.calls[0]!;
      expect(new Headers(init.headers).get('x-botmux-daemon-webhook-chat-scope')).toBe(JSON.stringify(allowChats));
    },
  );

  it.each(['Rpc-Persist-Jwt-Token', 'X-Botmux-Webhook-User-Auth'])(
    'keeps the legacy %s HMAC header usable by direct connectors', async (headerName) => {
      const dispatch = vi.fn(async () =>
        new Response(JSON.stringify({ ok: true, triggerId: 'legacy-turn', action: 'delivered' })));
      await startWebhookServer({ proxyToDaemon: dispatch });
      const connector = await seedTokenConnector();
      const { createWebhookSecret } = await import('../src/services/webhook-key.js');
      const { upsertConnector } = await import('../src/services/connector-store.js');
      const secret = createWebhookSecret('review-legacy-secret');
      upsertConnector({
        ...connector,
        verify: { ...connector.verify, type: 'hmac-sha256', secretRef: secret.ref, signatureHeader: headerName },
        promptEnvelope: { ...connector.promptEnvelope, headerAllowlist: [headerName] },
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const headers = (body: string) => ({
        'x-botmux-timestamp': ts, 'x-botmux-nonce': 'legacy-test',
        [headerName]: sign('review-legacy-secret', ts, body),
      });
      const target = baseUrl + '/webhook/' + connector.id;
      expect((await fetch(target + '?capabilities=1', { headers: headers('') })).status).toBe(200);
      const body = '{"legacy":true}';
      expect((await fetch(target, { method: 'POST', headers: headers(body), body })).status).toBe(200);
      expect(dispatch).toHaveBeenCalledTimes(1);
      if (headerName === 'Rpc-Persist-Jwt-Token') {
        expect(JSON.stringify(dispatch.mock.calls)).not.toContain(headers(body)[headerName]);
      } else {
        expect(JSON.stringify(dispatch.mock.calls)).toContain(headers(body)[headerName]);
      }
    });

  it('rejects a signed user webhook on an ordinary loopback connection', async () => {
    await startWebhookServer();
    const { userWebhookPrefix } = await import('../src/platform/webhook-user.js');
    expect((await fetch(baseUrl + userWebhookPrefix + '/webhook/conn_token', { method: 'POST' })).status).toBe(403);
  });
  it('strictly verifies direct open_ids with the target bot before mentioning them', async () => {
    const resolveRaw = vi.fn(async (_botId: string, identities: string[]) => ({
      map: new Map(identities.map(identity => [identity, 'ou_resolved_email'])),
    }));
    const getProfile = vi.fn(async (_botId: string, openId: string) => (
      openId === 'ou_same_app' ? { status: 'ok' as const, profile: { name: 'Same app' } } : { status: 'cross_app' as const }
    ));

    const result = await resolveConnectorMentionIdentities(
      'app1',
      ['ou_same_app', 'ou_foreign', 'owner@corp.com'],
      { resolveRaw, getProfile },
    );

    expect(result).toEqual(new Map([
      ['owner@corp.com', 'ou_resolved_email'],
      ['ou_same_app', 'ou_same_app'],
    ]));
    expect(resolveRaw).toHaveBeenCalledWith('app1', ['owner@corp.com']);
    expect(getProfile).toHaveBeenCalledTimes(2);
  });

  it('verifies HMAC over timestamp dot raw-body', () => {
    const ts = '1770000000';
    const raw = Buffer.from('{"ok":true}');
    const mac = createHmac('sha256', 'secret').update(ts).update('.').update(raw).digest();
    expect(verifyWebhookSignature('secret', ts, raw, `sha256=${mac.toString('hex')}`)).toBe(true);
    expect(verifyWebhookSignature('secret', ts, raw, mac.toString('base64url'))).toBe(true);
    expect(verifyWebhookSignature('wrong', ts, raw, mac.toString('base64url'))).toBe(false);
  });

  it('verifies a bearer token with constant-time comparison', () => {
    expect(verifyWebhookToken('s3cret', 's3cret')).toBe(true);
    expect(verifyWebhookToken('s3cret', 'wrong')).toBe(false);
    expect(verifyWebhookToken('s3cret', '')).toBe(false);
    expect(verifyWebhookToken('s3cret', 's3cret-longer')).toBe(false);
  });

  it('resolves connector-owned custom and disabled topic presentation', () => {
    const connector = {
      name: 'Deploy alerts',
      promptEnvelope: { sourceName: 'production' },
    } as ConnectorDefinition;
    expect(connectorTriggerPresentation(connector)).toBeUndefined();
    expect(connectorTriggerPresentation({
      ...connector,
      topicMessage: { mode: 'custom', text: '发布异常：{source}' },
    })).toEqual({ topicMessage: '发布异常：production' });
    expect(connectorTriggerPresentation({
      ...connector,
      topicMessage: { mode: 'none' },
    })).toEqual({ topicMessage: null });
  });

  it('keeps trusted mentions and role labels intact when a payload title exceeds the topic limit', async () => {
    const connector = {
      name: 'Meego development',
      target: { botId: 'app1' },
      promptEnvelope: { sourceName: 'Meego' },
      topicMessage: {
        mode: 'template',
        text: 'Meego启动开发：{{title}} {{mention owner}}负责人 {{mention trigger}}触发人',
        extractors: {
          title: { path: '$.issue.title', kind: 'text' },
          owner: { path: '$.owner', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
          trigger: { path: '$.trigger', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
        },
      },
    } as ConnectorDefinition;

    const presentation = await resolveConnectorTriggerPresentation(
      connector,
      {
        issue: { title: '需求'.repeat(180) },
        owner: { name: 'Owner', email: 'owner@corp.com' },
        trigger: { name: 'Trigger', email: 'trigger@corp.com' },
      },
      async () => new Map([
        ['owner@corp.com', 'ou_owner'],
        ['trigger@corp.com', 'ou_trigger'],
      ]),
    );

    const message = presentation?.topicMessage ?? '';
    expect(Array.from(message).length).toBeLessThanOrEqual(200);
    expect(message).toContain('<at user_id="ou_owner">Owner</at>负责人');
    expect(message).toContain('<at user_id="ou_trigger">Trigger</at>触发人');
    expect((message.match(/<at /g) ?? [])).toHaveLength(2);
    expect((message.match(/<\/at>/g) ?? [])).toHaveLength(2);
  });
});

describe('webhook token mode', () => {
  it('records one auditable, credential-redacted entry for successful and rejected calls', async () => {
    await startWebhookServer();
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({
      ...connector,
      loggingPolicy: { storePayload: true, storeHeaders: true, retentionDays: 14 },
    });

    const ok = await fetch(`${baseUrl}/webhook/conn_token/tok_plain_value?token=query-secret&chatId=oc_query`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer header-secret',
        'x-api-key': 'api-secret',
      },
      body: JSON.stringify({ alert: 'disk-full', password: 'body-secret', nested: { accessToken: 'nested-secret' } }),
    });
    expect(ok.status).toBe(200);
    const rejected = await fetch(`${baseUrl}/webhook/conn_token/wrong-token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alert: 'still-recorded' }),
    });
    expect(rejected.status).toBe(401);

    const { listTriggerLogs } = await import('../src/services/trigger-log-store.js');
    const logs = listTriggerLogs({ limit: 10 }, dataDir);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatchObject({
      connectorId: 'conn_token',
      status: 'error',
      errorCode: 'invalid_signature',
      request: {
        method: 'POST',
        path: '/webhook/conn_token/[REDACTED]',
        payload: { alert: 'still-recorded' },
      },
      response: { httpStatus: 401 },
    });
    expect(logs[1]).toMatchObject({
      connectorId: 'conn_token',
      status: 'ok',
      request: {
        path: '/webhook/conn_token/[REDACTED]',
        query: { token: '[REDACTED]', chatId: 'oc_query' },
        headers: { authorization: '[REDACTED]', 'x-api-key': '[REDACTED]' },
        payload: { alert: 'disk-full', password: '[REDACTED]', nested: { accessToken: '[REDACTED]' } },
        payloadStored: true,
      },
      target: { kind: 'turn', mode: 'fixed', botId: 'app1', chatId: 'oc_fixed' },
      response: { httpStatus: 200 },
    });
    expect(JSON.stringify(logs)).not.toContain('tok_plain_value');
    expect(JSON.stringify(logs)).not.toContain('query-secret');
    expect(JSON.stringify(logs)).not.toContain('body-secret');
  });

  it('accepts the token embedded in the path and dispatches', async () => {
    await startWebhookServer();
    await seedTokenConnector();
    const res = await fetch(`${baseUrl}/webhook/conn_token/tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  it('forwards topic presentation from connector config, never from request data', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'delivered' }) };
    }) as any;
    await startWebhookServer({ proxyToDaemon });
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, topicMessage: { mode: 'custom', text: 'Alert from {source}' } });

    const res = await fetch(`${baseUrl}/webhook/conn_token/tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ presentation: { topicMessage: 'untrusted override' } }),
    });

    expect(res.status).toBe(200);
    expect(captured[0].presentation).toEqual({ topicMessage: 'Alert from simple' });
    expect(captured[0].envelope.payload.presentation.topicMessage).toBe('untrusted override');
  });

  it.each([
    ['default', undefined, undefined],
    ['none', undefined, null],
    ['custom', 'ping from {source}', 'ping from simple'],
    ['template', 'heartbeat {{title}}', 'heartbeat topic'],
    ['template', '{{missing}}', undefined],
  ] as const)('forwards the connector native thinking policy with %s topic presentation', async (mode, text, topicMessage) => {
    const captured: import('../src/services/trigger-types.js').TriggerRequest[] = [];
    await startWebhookServer({ proxyToDaemon: vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'delivered' }) };
    }) as any });
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    const webhook = `${baseUrl}/webhook/conn_token/tok_plain_value`;
    const fire = async (body: object) => {
      const res = await fetch(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(res.status).toBe(200);
    };
    await fire({ presentation: { thinking: 'hidden' } });
    expect(captured[0]?.presentation).toBeUndefined();

    upsertConnector({ ...connector, hideThinking: true, topicMessage: {
      mode, ...(text ? { text } : {}),
      ...(mode === 'template' ? { extractors: { title: { path: '$.title', kind: 'text' } } } : {}),
    } });
    await fire({ title: 'topic', presentation: { thinking: 'visible' } });
    expect(captured[1]?.presentation).toEqual({ thinking: 'hidden', ...(topicMessage === undefined ? {} : { topicMessage }) });
    expect(captured[1]?.options?.suppressFinalOutput).toBeUndefined();
  });

  it('renders a connector-owned trusted template with safe payload fields and resolved mentions', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'delivered' }) };
    }) as any;
    const resolveMentionIdentities = vi.fn(async (_botId: string, identities: string[]) => new Map([
      ['owner@corp.com', 'ou_owner'],
      ['trigger@corp.com', 'ou_trigger'],
    ].filter(([identity]) => identities.includes(identity))));
    await startWebhookServer({ proxyToDaemon, resolveMentionIdentities });
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({
      ...connector,
      topicMessage: {
        mode: 'template',
        text: 'Meego启动开发：{{title}} {{mention owners}}负责人 {{mention trigger}}触发人',
        extractors: {
          title: { path: '$.issue.title', kind: 'text' },
          owners: { path: '$.meego.owners', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
          trigger: { path: '$.meego.trigger', kind: 'mention', identityPath: '$.email', namePath: '$.name' },
        },
      },
    });

    const res = await fetch(`${baseUrl}/webhook/conn_token/tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        issue: { title: 'Batch <at user_id="ou_evil">伪造</at>' },
        meego: {
          owners: [{ name: 'Owner </at>', email: 'owner@corp.com' }],
          trigger: { name: 'Trigger', email: 'trigger@corp.com' },
        },
        presentation: { topicMessage: 'untrusted override' },
      }),
    });

    expect(res.status).toBe(200);
    expect(resolveMentionIdentities).toHaveBeenCalledWith('app1', ['owner@corp.com', 'trigger@corp.com']);
    expect(captured[0].presentation).toEqual({
      topicMessage: 'Meego启动开发：Batch ＜at user_id="ou_evil"＞伪造＜/at＞ <at user_id="ou_owner">Owner ＜/at＞</at>负责人 <at user_id="ou_trigger">Trigger</at>触发人',
    });
    expect(captured[0].envelope.payload.presentation.topicMessage).toBe('untrusted override');
  });

  it('rejects a wrong path token with 401', async () => {
    await startWebhookServer();
    await seedTokenConnector();
    const res = await fetch(`${baseUrl}/webhook/conn_token/wrong-token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
  });

  it('accepts the token via query param or Authorization bearer header', async () => {
    await startWebhookServer();
    await seedTokenConnector();
    const q = await fetch(`${baseUrl}/webhook/conn_token?token=tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(q.status).toBe(200);
    const h = await fetch(`${baseUrl}/webhook/conn_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok_plain_value' },
      body: '{}',
    });
    expect(h.status).toBe(200);
  });

  it('forwards rootMessageId from query, header, and payload', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'queued', target: { kind: 'turn', chatId: 'oc_fixed' } }) };
    }) as any;
    await startWebhookServer({ proxyToDaemon });
    await seedTokenConnector();

    const query = await fetch(`${baseUrl}/webhook/conn_token/tok_plain_value?rootMessageId=om_query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(query.status).toBe(200);
    const header = await fetch(`${baseUrl}/webhook/conn_token/tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-botmux-root-message-id': 'om_header' },
      body: '{}',
    });
    expect(header.status).toBe(200);
    const payload = await fetch(`${baseUrl}/webhook/conn_token/tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: { rootMessageId: 'om_payload' } }),
    });
    expect(payload.status).toBe(200);

    expect(captured.map(x => x.target.rootMessageId)).toEqual(['om_query', 'om_header', 'om_payload']);
    expect(captured.every(x => x.target.chatId === 'oc_fixed')).toBe(true);
  });

  it('rejects when no token is presented at all', async () => {
    await startWebhookServer();
    await seedTokenConnector();
    const res = await fetch(`${baseUrl}/webhook/conn_token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(401);
  });

  it('passes the connector instruction onto the dispatched trigger (top-level, not in envelope)', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'delivered', target: { kind: 'turn', chatId: 'oc_fixed' } }) };
    }) as any;
    await startWebhookServer({ proxyToDaemon });
    const { createWebhookSecret } = await import('../src/services/webhook-key.js');
    const { upsertConnector } = await import('../src/services/connector-store.js');
    const secret = createWebhookSecret('tok_plain_value');
    upsertConnector({
      id: 'conn_instr',
      name: 'Instr',
      enabled: true,
      verify: { type: 'token', secretRef: secret.ref, signatureHeader: 'x-botmux-signature', timestampHeader: 'x-botmux-timestamp', nonceHeader: 'x-botmux-nonce', toleranceSeconds: 300 },
      target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_fixed' },
      promptEnvelope: { sourceName: 'instr', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024, instruction: 'Summarize and notify oncall.' },
      loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
      lifecycleExtractors: null,
      createdAt: '2026-06-06T00:00:00.000Z',
      updatedAt: '2026-06-06T00:00:00.000Z',
    });
    const res = await fetch(`${baseUrl}/webhook/conn_instr/tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].instruction).toBe('Summarize and notify oncall.');
    expect(captured[0].envelope.instruction).toBeUndefined();
  });

  describe('promptEnvelope.trustPayload', () => {
    async function dispatchOnce(input: {
      trustPayload?: boolean;
      query?: string;
    }): Promise<any[]> {
      const captured: any[] = [];
      const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
        captured.push(JSON.parse(String(init.body)));
        return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'delivered', target: { kind: 'turn', chatId: 'oc_fixed' } }) };
      }) as any;
      await startWebhookServer({ proxyToDaemon });
      const { createWebhookSecret } = await import('../src/services/webhook-key.js');
      const { upsertConnector } = await import('../src/services/connector-store.js');
      const secret = createWebhookSecret('tok_plain_value');
      upsertConnector({
        id: 'conn_trust',
        name: 'Agent dispatch',
        enabled: true,
        verify: { type: 'token', secretRef: secret.ref, signatureHeader: 'x-botmux-signature', timestampHeader: 'x-botmux-timestamp', nonceHeader: 'x-botmux-nonce', toleranceSeconds: 300 },
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc_fixed' },
        promptEnvelope: {
          sourceName: 'agent-platform', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024,
          ...(input.trustPayload === undefined ? {} : { trustPayload: input.trustPayload }),
        },
        loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
        lifecycleExtractors: null,
        createdAt: '2026-06-06T00:00:00.000Z',
        updatedAt: '2026-06-06T00:00:00.000Z',
      });
      const res = await fetch(`${baseUrl}/webhook/conn_trust/tok_plain_value${input.query ?? ''}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ task: 'run the remote job' }),
      });
      expect(res.status).toBe(200);
      return captured;
    }

    it('an older connector without the field dispatches without payloadTrusted', async () => {
      const captured = await dispatchOnce({});
      expect(captured).toHaveLength(1);
      expect('payloadTrusted' in captured[0]).toBe(false);
      expect(captured[0].envelope.trusted).toBe(false);
    });

    it('an explicit false dispatches without payloadTrusted', async () => {
      const captured = await dispatchOnce({ trustPayload: false });
      expect('payloadTrusted' in captured[0]).toBe(false);
    });

    it('a verified connector that opts in forwards payloadTrusted, keeping envelope.trusted=false', async () => {
      const captured = await dispatchOnce({ trustPayload: true });
      expect(captured[0].payloadTrusted).toBe(true);
      expect(captured[0].envelope.trusted).toBe(false);
    });

    it('keeps payloadTrusted on wait / async response modes', async () => {
      const wait = await dispatchOnce({ trustPayload: true, query: '?wait=1' });
      expect(wait[0].payloadTrusted).toBe(true);
      expect(wait[0].options.waitForFinalOutput).toBe(true);
    });

    // A hand-edited store can carry trustPayload without verification. Over HTTP
    // such a connector is refused before dispatch, so the dispatch-time gate is
    // exercised through the exported helper.
    it('re-checks verification at dispatch: no secret or an unknown verify type never trusts', async () => {
      const { payloadTrustFields } = await import('../src/dashboard/webhook-routes.js');
      const { createWebhookSecret } = await import('../src/services/webhook-key.js');
      const ref = createWebhookSecret('x').ref;
      const base = {
        id: 'c', name: 'c', enabled: true,
        verify: { type: 'token', secretRef: ref, signatureHeader: 's', timestampHeader: 't', nonceHeader: 'n', toleranceSeconds: 300 },
        target: { mode: 'fixed', kind: 'turn', botId: 'app1', chatId: 'oc' },
        promptEnvelope: { sourceName: 'c', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1, trustPayload: true },
        loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 1 },
        lifecycleExtractors: null, createdAt: '', updatedAt: '',
      } as unknown as ConnectorDefinition;
      expect(payloadTrustFields(base)).toEqual({ payloadTrusted: true });
      expect(payloadTrustFields({ ...base, verify: { ...base.verify, type: 'hmac-sha256' } })).toEqual({ payloadTrusted: true });
      expect(payloadTrustFields({ ...base, verify: { ...base.verify, type: 'none' as any } })).toEqual({});
      expect(payloadTrustFields({ ...base, verify: { ...base.verify, secretRef: 'missing_ref' } })).toEqual({});
      expect(payloadTrustFields({ ...base, verify: { ...base.verify, secretRef: '' } })).toEqual({});
      expect(payloadTrustFields({ ...base, target: { ...base.target, kind: 'workflow', workflowId: 'w' } })).toEqual({});
      expect(payloadTrustFields({ ...base, promptEnvelope: { ...base.promptEnvelope, trustPayload: false } })).toEqual({});
    });
  });

  it('wait mode does not require a dynamic chatId and forwards wait options', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, triggerId: 'trg_wait', action: 'completed', output: { content: 'answer' } }) };
    }) as any;
    await startWebhookServer({ proxyToDaemon });
    const { createWebhookSecret } = await import('../src/services/webhook-key.js');
    const { upsertConnector } = await import('../src/services/connector-store.js');
    const secret = createWebhookSecret('tok_plain_value');
    upsertConnector({
      id: 'conn_wait_dynamic',
      name: 'Wait Dynamic',
      enabled: true,
      verify: { type: 'token', secretRef: secret.ref, signatureHeader: 'x-botmux-signature', timestampHeader: 'x-botmux-timestamp', nonceHeader: 'x-botmux-nonce', toleranceSeconds: 300 },
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
      promptEnvelope: { sourceName: 'wait', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024 },
      loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
      lifecycleExtractors: null,
      createdAt: '2026-06-06T00:00:00.000Z',
      updatedAt: '2026-06-06T00:00:00.000Z',
    });

    const res = await fetch(`${baseUrl}/webhook/conn_wait_dynamic/tok_plain_value?wait=1&timeoutMs=120000`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, action: 'completed', output: { content: 'answer' } });
    expect(captured).toHaveLength(1);
    expect(captured[0].target).toEqual({ kind: 'turn', botId: 'app1' });
    expect(captured[0].options).toEqual({ waitForFinalOutput: true, timeoutMs: 120000 });
  });

  it('wait mode forwards sessionId so callers can continue a headless session', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return {
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          triggerId: 'trg_wait_2',
          action: 'completed',
          target: { kind: 'turn', sessionId: 'sess_headless' },
          output: { content: 'answer' },
        }),
      };
    }) as any;
    await startWebhookServer({ proxyToDaemon });
    const { createWebhookSecret } = await import('../src/services/webhook-key.js');
    const { upsertConnector } = await import('../src/services/connector-store.js');
    const secret = createWebhookSecret('tok_plain_value');
    upsertConnector({
      id: 'conn_wait_session',
      name: 'Wait Session',
      enabled: true,
      verify: { type: 'token', secretRef: secret.ref, signatureHeader: 'x-botmux-signature', timestampHeader: 'x-botmux-timestamp', nonceHeader: 'x-botmux-nonce', toleranceSeconds: 300 },
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
      promptEnvelope: { sourceName: 'wait', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024 },
      loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
      lifecycleExtractors: null,
      createdAt: '2026-06-06T00:00:00.000Z',
      updatedAt: '2026-06-06T00:00:00.000Z',
    });

    const res = await fetch(`${baseUrl}/webhook/conn_wait_session/tok_plain_value?wait=1&sessionId=sess_headless`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{"hello":"world"}',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, action: 'completed', output: { content: 'answer' } });
    expect(captured).toHaveLength(1);
    expect(captured[0].target).toEqual({ kind: 'turn', botId: 'app1', sessionId: 'sess_headless' });
    expect(captured[0].options).toEqual({ waitForFinalOutput: true });
  });
});

describe('webhook new-group lifecycle', () => {
  it('rejects turn dry-run before lifecycle reservation or group creation', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_should_not_exist', creatorLarkAppId: 'app1' }));
    const proxyToDaemon = vi.fn();
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    await seedNoDedupConnector();

    const res = await fetch(`${baseUrl}/webhook/conn_nodedup/tok_plain_value?dryRun=true`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"x":1}',
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, errorCode: 'bad_request' });
    expect(createLifecycleGroup).not.toHaveBeenCalled();
    expect(proxyToDaemon).not.toHaveBeenCalled();
  });

  it('retires a workflow connector before lifecycle reservation or daemon dispatch', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_should_not_exist', creatorLarkAppId: 'app1' }));
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, path: string, init: RequestInit) => {
      captured.push({ path, body: JSON.parse(String(init.body)) });
      throw new Error('must not dispatch retired workflow connector');
    }) as any;
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    const connector = await seedWorkflowConnector({ mode: 'new-group', dedup: true });

    const result = await postWebhook(connector.id, 'nonce_wf_retired', {
      alert: { id: 'cpu-high' },
    });

    expect(result.status).toBe(410);
    expect(result.body).toMatchObject({ ok: false, errorCode: 'legacy_workflow_retired' });
    expect(captured).toHaveLength(0);
    expect(createLifecycleGroup).not.toHaveBeenCalled();
    const lifecyclePath = join(dataDir, 'webhook-lifecycle.json');
    const lifecycleRecords: Array<{ connectorId?: string }> = existsSync(lifecyclePath)
      ? JSON.parse(readFileSync(lifecyclePath, 'utf-8')).records ?? []
      : [];
    expect(lifecycleRecords.filter(r => r.connectorId === connector.id)).toEqual([]);
  });

  it('never creates a workflow lifecycle group after retirement', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_new_workflow', creatorLarkAppId: 'app1' }));
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      captured.push(body);
      if (body.options?.dryRun) {
        return {
          status: 200,
          text: async () => JSON.stringify({ ok: true, triggerId: 'trg_preflight', action: 'dry_run' }),
        };
      }
      return {
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          triggerId: 'trg_actual',
          action: 'delivered',
          target: { kind: 'workflow', chatId: body.target.chatId, workflowRunId: 'run_1' },
        }),
      };
    }) as any;
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    const connector = await seedWorkflowConnector({ mode: 'new-group', dedup: true });

    const result = await postWebhook(connector.id, 'nonce_wf_ok', {
      alert: { id: 'disk-high' },
    });

    expect(result.status).toBe(410);
    expect(result.body).toMatchObject({ ok: false, errorCode: 'legacy_workflow_retired' });
    expect(captured).toHaveLength(0);
    expect(createLifecycleGroup).not.toHaveBeenCalled();
  });

  it('returns retirement for an externally-requested workflow dry run without creating a group', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_should_not_exist', creatorLarkAppId: 'app1' }));
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return {
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          triggerId: 'trg_external_dry',
          action: 'dry_run',
          message: 'validated legacy workflow',
        }),
      };
    }) as any;
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    const connector = await seedWorkflowConnector({ mode: 'new-group' });

    const result = await postWebhook(
      connector.id,
      'nonce_wf_external_dry',
      { hello: 'world' },
      '?dryRun=true',
    );

    expect(result.status).toBe(410);
    expect(result.body).toMatchObject({ ok: false, errorCode: 'legacy_workflow_retired' });
    expect(captured).toHaveLength(0);
    expect(createLifecycleGroup).not.toHaveBeenCalled();
  });

  it('creates one lifecycle group and reuses it for duplicate firing events', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_new', creatorLarkAppId: 'app1' }));
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => ({
      status: 200,
      text: async () => JSON.stringify({
        ok: true,
        triggerId: JSON.parse(String(init.body)).source.requestId,
        action: 'delivered',
        target: { kind: 'turn', chatId: JSON.parse(String(init.body)).target.chatId },
      }),
    })) as any;
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    await seedNewGroupConnector();

    const first = await postWebhook('conn_new_group', 'nonce_1', { alert: { id: 'cpu-high', status: 'firing' } });
    expect(first.status).toBe(200);
    expect(first.body.lifecycle).toMatchObject({ dedupKey: 'cpu-high', action: 'create', chatId: 'oc_new' });

    const second = await postWebhook('conn_new_group', 'nonce_2', { alert: { id: 'cpu-high', status: 'firing' } });
    expect(second.status).toBe(200);
    expect(second.body.lifecycle).toMatchObject({ dedupKey: 'cpu-high', action: 'reuse', chatId: 'oc_new' });
    expect(createLifecycleGroup).toHaveBeenCalledTimes(1);
    expect(proxyToDaemon).toHaveBeenCalledTimes(2);
  });

  it('rejects an event whose configured dedup key is absent from the payload', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_new', creatorLarkAppId: 'app1' }));
    await startWebhookServer({ createLifecycleGroup });
    await seedNewGroupConnector();
    const res = await postWebhook('conn_new_group', 'nonce_x', { other: 'shape' });
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('lifecycle_extract_failed');
    expect(createLifecycleGroup).not.toHaveBeenCalled();
  });

  it('creates a fresh group for every event when dedup is not configured', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_fresh', creatorLarkAppId: 'app1' }));
    const proxyToDaemon = vi.fn(async () => ({
      status: 200,
      text: async () => JSON.stringify({ ok: true, action: 'delivered', target: { kind: 'turn', chatId: 'oc_fresh' } }),
    })) as any;
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    await seedNoDedupConnector();

    const a = await fetch(`${baseUrl}/webhook/conn_nodedup/tok_plain_value`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"x":1}' });
    const b = await fetch(`${baseUrl}/webhook/conn_nodedup/tok_plain_value`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"x":2}' });
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    // Two events → two group creations (no reuse), each dispatched.
    expect(createLifecycleGroup).toHaveBeenCalledTimes(2);
    expect(proxyToDaemon).toHaveBeenCalledTimes(2);
    expect((await a.json()).lifecycle).toMatchObject({ action: 'create', chatId: 'oc_fresh' });
  });

  it('uses a fixed lifecycle group name for every fresh group when configured', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_fixed_name', creatorLarkAppId: 'app1' }));
    const proxyToDaemon = vi.fn(async () => ({
      status: 200,
      text: async () => JSON.stringify({ ok: true, action: 'delivered', target: { kind: 'turn', chatId: 'oc_fixed_name' } }),
    })) as any;
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    const connector = await seedNoDedupConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, lifecycleGroupName: { mode: 'fixed', text: '固定处理群' } });

    const res = await fetch(`${baseUrl}/webhook/conn_nodedup/tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"x":1}',
    });

    expect(res.status).toBe(200);
    expect(createLifecycleGroup).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'conn_nodedup' }),
      expect.objectContaining({ groupName: '固定处理群' }),
    );
  });

  it('renders a lifecycle group name template from the webhook payload', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_templated_name', creatorLarkAppId: 'app1' }));
    const proxyToDaemon = vi.fn(async () => ({
      status: 200,
      text: async () => JSON.stringify({ ok: true, action: 'delivered', target: { kind: 'turn', chatId: 'oc_templated_name' } }),
    })) as any;
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    const connector = await seedNewGroupConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({
      ...connector,
      lifecycleGroupName: { mode: 'template', text: '告警 {{payload.name}} #{{$.payload.id}} {{source}}' },
    });

    const result = await postWebhook('conn_new_group', 'nonce_group_name_template', {
      name: 'ROOT_NAME',
      alert: { id: 'cpu-high' },
      payload: { id: 'wi_1', name: 'CPU 过高' },
    });

    expect(result.status).toBe(200);
    expect(createLifecycleGroup).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'conn_new_group' }),
      expect.objectContaining({
        dedupKey: 'cpu-high',
        groupName: '告警 CPU 过高 #wi_1 alerts',
      }),
    );
  });
});

it('routes fixed, wait, and new-group turns using the stored connector agent', async () => {
  const proxyToDaemon = vi.fn(async (_id: string, _path: string, _init: RequestInit) =>
    new Response(JSON.stringify({ ok: true, action: 'delivered' })));
  await startWebhookServer({
    proxyToDaemon, createLifecycleGroup: async () => ({ chatId: 'oc_new', creatorLarkAppId: 'app1' }),
  });
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const fixed = await seedTokenConnector();
  const newGroup = await seedNewGroupConnector();
  const fixedAgent = { kind: 'cli', selectionKey: 'codex' } as const;
  const groupAgent = { kind: 'cli', selectionKey: 'traex' } as const;
  upsertConnector({ ...fixed, target: { ...fixed.target, agent: fixedAgent } });
  upsertConnector({ ...newGroup, target: { ...newGroup.target, agent: groupAgent } });
  const payload = { agent: { kind: 'cli', selectionKey: 'antigravity' }, alert: { id: 'cpu-high' } };
  for (const query of ['', '?wait=1']) {
    const response = await fetch(`${baseUrl}/webhook/${fixed.id}/tok_plain_value${query}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    expect(response.status).toBe(200);
  }
  expect((await postWebhook(newGroup.id, 'nonce_agents', payload)).status).toBe(200);
  expect(proxyToDaemon.mock.calls.map(([bot, path, init]) => {
    const { agent, trigger } = JSON.parse(String(init.body));
    expect(trigger.envelope.payload).toEqual(payload);
    return [bot, path, agent];
  })).toEqual([fixedAgent, fixedAgent, groupAgent].map(agent => ['app1', '/api/trigger/webhook-agent', agent]));
});

describe('webhook suppressFinalOutput passthrough', () => {
  it('passes suppressFinalOutput onto a loud fixed-chat turn trigger', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'delivered', target: { kind: 'turn', chatId: 'oc_fixed' } }) };
    }) as any;
    await startWebhookServer({ proxyToDaemon });
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, suppressFinalOutput: true });

    const res = await fetch(`${baseUrl}/webhook/conn_token/tok_plain_value`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].options.suppressFinalOutput).toBe(true);
  });

  it('passes suppressFinalOutput onto a loud new-group turn trigger', async () => {
    const createLifecycleGroup = vi.fn(async () => ({ chatId: 'oc_new', creatorLarkAppId: 'app1' }));
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      captured.push(body);
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'delivered', target: { kind: 'turn', chatId: body.target.chatId } }) };
    }) as any;
    await startWebhookServer({ createLifecycleGroup, proxyToDaemon });
    const connector = await seedNewGroupConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, suppressFinalOutput: true });

    const res = await postWebhook('conn_new_group', 'nonce_suppress', { alert: { id: 'cpu-high', status: 'firing' } });
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].options.suppressFinalOutput).toBe(true);
  });

  it('does not pass suppressFinalOutput onto a wait-mode trigger', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, _path: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)));
      return { status: 200, text: async () => JSON.stringify({ ok: true, action: 'completed', output: { content: 'answer' } }) };
    }) as any;
    await startWebhookServer({ proxyToDaemon });
    const { createWebhookSecret } = await import('../src/services/webhook-key.js');
    const { upsertConnector } = await import('../src/services/connector-store.js');
    const secret = createWebhookSecret('tok_plain_value');
    upsertConnector({
      id: 'conn_wait_suppress',
      name: 'Wait Suppress',
      enabled: true,
      verify: { type: 'token', secretRef: secret.ref, signatureHeader: 'x-botmux-signature', timestampHeader: 'x-botmux-timestamp', nonceHeader: 'x-botmux-nonce', toleranceSeconds: 300 },
      target: { mode: 'dynamic', kind: 'turn', botId: 'app1' },
      promptEnvelope: { sourceName: 'wait', headerAllowlist: [], includeRawText: false, maxBodyBytes: 1024 },
      suppressFinalOutput: true,
      loggingPolicy: { storePayload: false, storeHeaders: false, retentionDays: 14 },
      lifecycleExtractors: null,
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    });

    const res = await fetch(`${baseUrl}/webhook/conn_wait_suppress/tok_plain_value?wait=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0].options.suppressFinalOutput).toBeUndefined();
    expect(captured[0].options).toEqual({ waitForFinalOutput: true });
  });
});

describe('legacy workflow connector tombstone', () => {
  it('retires fixed workflow connectors before daemon dispatch', async () => {
    const captured: any[] = [];
    const proxyToDaemon = vi.fn(async (_appId: string, path: string, init: RequestInit) => {
      captured.push({ path, body: JSON.parse(String(init.body)) });
      return {
        status: 409,
        text: async () => JSON.stringify({
          ok: false,
          triggerId: 'trg_fixed_retired',
          errorCode: 'legacy_workflow_retired',
          error: 'legacy definition is pending migration',
          reason: 'pending',
          targetWorkflowId: 'wf_target',
        }),
      };
    }) as any;
    await startWebhookServer({ proxyToDaemon });
    const connector = await seedWorkflowConnector({ mode: 'fixed' });

    const result = await postWebhook(connector.id, 'nonce_fixed_retired', { hello: 'world' });

    expect(result.status).toBe(410);
    expect(result.body).toMatchObject({
      ok: false,
      errorCode: 'legacy_workflow_retired',
    });
    expect(captured).toHaveLength(0);
  });
});

it('collapses a retry across JWT fallback without exposing another identity trigger', async () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/webhook-user.json', import.meta.url), 'utf8'));
  const dispatch = vi.fn(async () =>
    new Response(JSON.stringify({ ok: true, triggerId: 'synthetic-turn', action: 'delivered' })));
  await startWebhookServer({ platformBridge: true, proxyToDaemon: dispatch });
  await seedTokenConnector();
  const { registerWebhookUserKey, userWebhookPrefix, webhookAssertionHeader } = await import('../src/platform/webhook-user.js');
  registerWebhookUserKey({}, fixture.machine, fixture.publicKey);
  vi.spyOn(Date, 'now').mockReturnValue(fixture.at * 1000);
  const { createHash } = await import('node:crypto');
  const headers = { ...fixture.headers, 'idempotency-key': 'review-event' };
  const hash = createHash('sha256');
  for (const field of ['POST', fixture.target, headers.authorization, '', headers['x-botmux-chat-id'],
    '', '', '', '', '', '', '', headers['idempotency-key'], '']) hash.update(field).update('\0');
  const request = hash.update(fixture.body).digest('base64url');
  const [header, encodedClaims] = String(fixture.assertion).split('.');
  const claims = JSON.parse(Buffer.from(encodedClaims!, 'base64url').toString('utf8'));
  const data = header + '.' + Buffer.from(JSON.stringify({ ...claims, request })).toString('base64url');
  const seed = createHmac('sha256', 'webhook conformance fixture').update('botmux/webhook-user/v1/ed25519').digest('base64url');
  const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', x: fixture.publicKey, d: seed }, format: 'jwk' });
  const proof = data + '.' + signEd25519(null, Buffer.from(data), key).toString('base64url');
  const verified = await fetch(baseUrl + userWebhookPrefix + fixture.target, {
    method: 'POST', headers: { ...headers, [webhookAssertionHeader]: proof }, body: fixture.body,
  });
  expect(verified.status).toBe(200);
  const connectorRetry = () => fetch(baseUrl + fixture.target, { method: 'POST', headers, body: fixture.body });
  const fallback = await connectorRetry();
  expect(fallback.status).toBe(200);
  const duplicate = await fallback.json();
  expect(duplicate.action).toBe('ignored');
  expect(duplicate.idempotency.firstTriggerId).toBeUndefined();
  expect(dispatch).toHaveBeenCalledTimes(1);
  const anotherRetry = await connectorRetry();
  expect((await anotherRetry.json()).action).toBe('ignored');
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it('maps the same alias per connector and rejects unknown selections before creating a group', async () => {
  const proxyToDaemon = vi.fn(async (_bot: string, _path: string, _init: RequestInit) =>
    new Response(JSON.stringify({ ok: true, action: 'delivered' })));
  const createLifecycleGroup = vi.fn();
  await startWebhookServer({ proxyToDaemon, createLifecycleGroup });
  const { upsertConnector } = await import('../src/services/connector-store.js');
  const fixed = await seedTokenConnector();
  const group = await seedNewGroupConnector();
  for (const [id, path, agentId] of [[fixed.id, 'botmux.agent', 'ag_alpha'], ['conn_beta', 'routing.team', 'ag_beta']]) {
    upsertConnector({ ...fixed, id, target: { ...fixed.target, agentAliasPath: path, agentAliases: [{ alias: 'review', agentId }] } });
    const payload = { botmux: { agent: 'review' }, routing: { team: 'review' }, ticket: 'INC-42' };
    const response = await fetch(baseUrl + '/webhook/' + id + '/tok_plain_value', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    });
    expect(response.status).toBe(200);
    const [, endpoint, init] = proxyToDaemon.mock.calls.at(-1)!;
    expect(endpoint).toBe('/api/trigger/webhook-template');
    expect(JSON.parse(String(init.body))).toMatchObject({
      trigger: { envelope: { payload } }, agent: { kind: 'explicit-template', alias: 'review', agentId },
    });
  }
  upsertConnector({ ...group, target: { ...group.target, agentAliases: [{ alias: 'review', agentId: 'ag_deleted' }] } });
  for (const [i, value] of [null, ['review'], 'unknown', 'review'].entries()) {
    expect((await postWebhook(group.id, 'alias-group-test-' + i, { botmux: { agent: value }, alert: { id: 'x' } })).status).toBe(400);
  }
  expect(createLifecycleGroup).not.toHaveBeenCalled();
  expect(proxyToDaemon).toHaveBeenCalledTimes(2);
});

describe('webhook working directory', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/webhook-user.json', import.meta.url), 'utf8'));
  let root = '';
  let inside = '';
  let outside = '';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-webhook-root-'));
    inside = join(root, 'wt-patrol-1');
    mkdirSync(inside);
    outside = mkdtempSync(join(tmpdir(), 'botmux-webhook-outside-'));
  });

  async function setup(workingDirRoot?: string) {
    const dispatch = vi.fn(async (_bot: string, _path: string, _init: RequestInit) =>
      new Response(JSON.stringify({ ok: true, triggerId: 'verified-workdir', action: 'delivered' })));
    await startWebhookServer({ platformBridge: true, proxyToDaemon: dispatch });
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, target: { ...connector.target, ...(workingDirRoot ? { workingDirRoot } : {}) } });
    const { registerWebhookUserKey } = await import('../src/platform/webhook-user.js');
    registerWebhookUserKey({}, fixture.machine, fixture.publicKey);
    vi.spyOn(Date, 'now').mockReturnValue(fixture.at * 1000);
    return dispatch;
  }

  async function postAsPerson(body: unknown, jti: string): Promise<Response> {
    const { userWebhookPrefix, webhookAssertionHeader } = await import('../src/platform/webhook-user.js');
    const raw = JSON.stringify(body);
    const hash = createHash('sha256');
    for (const field of ['POST', fixture.target, fixture.headers.authorization, '', fixture.headers['x-botmux-chat-id'],
      '', '', '', '', '', '', '', '', '']) hash.update(field).update('\0');
    const request = hash.update(raw).digest('base64url');
    const [header, encodedClaims] = String(fixture.assertion).split('.');
    const claims = JSON.parse(Buffer.from(encodedClaims!, 'base64url').toString('utf8'));
    const data = header + '.' + Buffer.from(JSON.stringify({ ...claims, request, jti })).toString('base64url');
    const seed = createHmac('sha256', 'webhook conformance fixture').update('botmux/webhook-user/v1/ed25519').digest('base64url');
    const key = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', x: fixture.publicKey, d: seed }, format: 'jwk' });
    const proof = data + '.' + signEd25519(null, Buffer.from(data), key).toString('base64url');
    return fetch(baseUrl + userWebhookPrefix + fixture.target, {
      method: 'POST', headers: { ...fixture.headers, [webhookAssertionHeader]: proof }, body: raw,
    });
  }

  const post = (person: boolean, body: unknown, jti: string): Promise<Response> => person
    ? postAsPerson(body, jti)
    : fetch(baseUrl + fixture.target, { method: 'POST', headers: fixture.headers, body: JSON.stringify(body) });

  const sent = (dispatch: { mock: { calls: unknown[][] } }) => dispatch.mock.calls.map(call => {
    const init = call[2] as RequestInit;
    return { path: call[1], headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
  });

  it('opens the same request in the same directory with and without a verified person', async () => {
    const dispatch = await setup(root);
    const body = { prompt: 'patrol', workingDir: inside };
    expect((await post(true, body, 'workdirInsideRoot00001')).status).toBe(200);
    expect((await post(false, body, '')).status).toBe(200);
    const [person, plain] = sent(dispatch);
    expect([person!.path, plain!.path]).toEqual(['/api/trigger/webhook-user', '/api/trigger/webhook-working-dir']);
    for (const call of [person!, plain!]) {
      const trigger = call.body.trigger ?? call.body;
      expect(trigger.options.workingDir).toBe(realpathSync(inside));
      expect(call.headers[WEBHOOK_WORKING_DIR_HEADER]).toBe('1');
    }
    expect(person!.body.runAs).toBe('person@example.com');
    expect(plain!.body.trigger.runAs).toBeUndefined();
    const { validateTriggerRequest } = await import('../src/services/trigger-types.js');
    expect(validateTriggerRequest(person!.body, true).ok).toBe(true);
  });

  it.each([true, false])('rejects a directory outside the root, a relative path, or a missing directory (person: %s)', async person => {
    const dispatch = await setup(root);
    const previousCwd = process.cwd();
    process.chdir(root);
    try {
      // `wt-patrol-1` really exists below the cwd: only the absolute-path
      // contract may reject it, not a realpath failure for a missing fixture.
      for (const [index, workingDir] of [outside, join(root, '..'), 'wt-patrol-1', join(root, 'missing'), 42].entries()) {
        const res = await post(person, { prompt: 'patrol', workingDir }, `workdirRejected0000${index}`.padEnd(22, '0'));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ errorCode: 'bad_request' });
      }
    } finally {
      process.chdir(previousCwd);
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('keeps a durable candidate raw and sends deferred root authority outside the retry hash', async () => {
    const dispatch = await setup(root);
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, target: { mode: 'dynamic', kind: 'turn', botId: 'app1', workingDirRoot: root } });
    const response = await fetch(`${baseUrl}/webhook/${connector.id}/tok_plain_value?durable=1&async=1&idempotencyKey=workdir-durable`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'patrol', workingDir: inside }),
    });
    expect(response.status).toBe(200);
    const [call] = sent(dispatch);
    expect(call!.path).toBe('/api/trigger/webhook-working-dir');
    expect(call!.headers[WEBHOOK_WORKING_DIR_HEADER]).toBe('1');
    expect(call!.body).toMatchObject({
      trigger: { options: { workingDir: inside, idempotencyKey: expect.stringMatching(/^whapi:/) } },
      webhookWorkingDir: { deferred: true, root },
    });
  });

  it('preserves legacy event data on a no-root durable first dispatch', async () => {
    const dispatch = await setup();
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, target: { mode: 'dynamic', kind: 'turn', botId: 'app1' } });
    const response = await fetch(`${baseUrl}/webhook/${connector.id}/tok_plain_value?durable=1&async=1&idempotencyKey=workdir-no-root-first`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'patrol', workingDir: inside }),
    });
    expect(response.status).toBe(200);
    const [call] = sent(dispatch);
    expect(call!.path).toBe('/api/trigger');
    expect(call!.headers[WEBHOOK_WORKING_DIR_HEADER]).toBeUndefined();
    expect(call!.body.options.workingDir).toBeUndefined();
    expect(call!.body.envelope.payload.workingDir).toBe(inside);
  });

  it('rechecks a no-root durable conflict once with deferred authority for a cleared-root lease', async () => {
    const dispatch = await setup();
    dispatch
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, errorCode: 'idempotency_conflict' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, idempotent: true, triggerId: 'trg_original', action: 'queued' })));
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, target: { mode: 'dynamic', kind: 'turn', botId: 'app1' } });
    const response = await fetch(`${baseUrl}/webhook/${connector.id}/tok_plain_value?durable=1&async=1&idempotencyKey=workdir-cleared-root`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'patrol', workingDir: inside }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ idempotent: true, triggerId: 'trg_original' });
    const [ordinary, replay] = sent(dispatch);
    expect(ordinary!.path).toBe('/api/trigger');
    expect(ordinary!.body.options.workingDir).toBeUndefined();
    expect(ordinary!.headers[WEBHOOK_WORKING_DIR_HEADER]).toBeUndefined();
    expect(replay!.path).toBe('/api/trigger/webhook-working-dir');
    expect(replay!.headers[WEBHOOK_WORKING_DIR_HEADER]).toBe('1');
    expect(replay!.body).toMatchObject({
      trigger: { options: { workingDir: inside, idempotencyKey: ordinary!.body.options.idempotencyKey } },
      webhookWorkingDir: { deferred: true },
    });
  });

  it.each([true, false])('rechecks a root-configured durable conflict once without the directory for a pre-root lease (absolute: %s)', async absolute => {
    const candidate = absolute ? inside : 'relative/project';
    const dispatch = await setup(root);
    dispatch
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, errorCode: 'idempotency_conflict' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, idempotent: true, triggerId: 'trg_pre_root', action: 'queued' })));
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    upsertConnector({ ...connector, target: { mode: 'dynamic', kind: 'turn', botId: 'app1', workingDirRoot: root } });
    const response = await fetch(`${baseUrl}/webhook/${connector.id}/tok_plain_value?durable=1&async=1&idempotencyKey=workdir-added-root`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'patrol', workingDir: candidate }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ idempotent: true, triggerId: 'trg_pre_root' });
    const [deferred, legacy] = sent(dispatch);
    expect(deferred!.path).toBe('/api/trigger/webhook-working-dir');
    expect(deferred!.body.trigger.options.workingDir).toBe(candidate);
    expect(deferred!.body.webhookWorkingDir).toEqual({ deferred: true, root });
    expect(legacy!.path).toBe('/api/trigger');
    expect(legacy!.body.options.workingDir).toBeUndefined();
    expect(legacy!.body.options.idempotencyKey).toBe(deferred!.body.trigger.options.idempotencyKey);
    expect(legacy!.headers[WEBHOOK_WORKING_DIR_HEADER]).toBeUndefined();
  });

  it('carries a non-string durable candidate out of band with Agent config on the versioned route', async () => {
    const dispatch = await setup(root);
    dispatch.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, idempotent: true, triggerId: 'trg_pre_root_value' })));
    const connector = await seedTokenConnector();
    const { upsertConnector } = await import('../src/services/connector-store.js');
    const agent = { kind: 'cli' as const, selectionKey: 'codex' };
    upsertConnector({ ...connector, target: { mode: 'dynamic', kind: 'turn', botId: 'app1', workingDirRoot: root, agent } });
    const response = await fetch(`${baseUrl}/webhook/${connector.id}/tok_plain_value?durable=1&async=1&idempotencyKey=workdir-non-string-agent`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'patrol', workingDir: 42 }),
    });
    expect(response.status).toBe(200);
    const [call] = sent(dispatch);
    expect(call!.path).toBe('/api/trigger/webhook-working-dir');
    expect(call!.headers[WEBHOOK_WORKING_DIR_HEADER]).toBe('1');
    expect(call!.body).toMatchObject({
      trigger: { options: { idempotencyKey: expect.stringMatching(/^whapi:/) } },
      agent,
      webhookWorkingDir: { deferred: true, root, candidate: 42 },
    });
    expect(call!.body.trigger.options.workingDir).toBeUndefined();
  });

  it('returns the recorded duplicate verdict after the selected directory is removed', async () => {
    const dispatch = await setup(root);
    const raw = JSON.stringify({ prompt: 'patrol', workingDir: inside });
    const headers = { ...fixture.headers, 'idempotency-key': 'workdir-removed-retry' };
    const retry = () => fetch(baseUrl + fixture.target, { method: 'POST', headers, body: raw });
    const first = await retry();
    expect(first.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);

    rmSync(inside, { recursive: true });
    const duplicate = await retry();
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toMatchObject({ action: 'ignored', idempotency: { action: 'duplicate' } });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('keeps workingDir as event data when the connector has no root (person: %s)', async person => {
    const dispatch = await setup();
    expect((await post(person, { prompt: 'patrol', workingDir: inside }, 'workdirWithoutRoot0001')).status).toBe(200);
    const [call] = sent(dispatch);
    expect(call!.path).toBe(person ? '/api/trigger/webhook-user' : '/api/trigger');
    expect(call!.body.options?.workingDir).toBeUndefined();
    expect(call!.headers[WEBHOOK_WORKING_DIR_HEADER]).toBeUndefined();
    expect(call!.body.envelope.payload.workingDir).toBe(inside);
  });

  it('carries the directory on the connector-agent, wait and new-group routes', async () => {
    const dispatch = vi.fn(async (_bot: string, _path: string, _init: RequestInit) =>
      new Response(JSON.stringify({ ok: true, action: 'delivered' })));
    await startWebhookServer({
      proxyToDaemon: dispatch, createLifecycleGroup: async () => ({ chatId: 'oc_new', creatorLarkAppId: 'app1' }),
    });
    const { upsertConnector } = await import('../src/services/connector-store.js');
    const fixed = await seedTokenConnector();
    const newGroup = await seedNewGroupConnector();
    upsertConnector({ ...fixed, target: { ...fixed.target, agent: { kind: 'cli', selectionKey: 'codex' }, workingDirRoot: root } });
    upsertConnector({ ...newGroup, target: { ...newGroup.target, workingDirRoot: root } });
    const payload = { alert: { id: 'cpu-high' }, workingDir: inside };
    for (const query of ['', '?wait=1']) {
      const response = await fetch(`${baseUrl}/webhook/${fixed.id}/tok_plain_value${query}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      expect(response.status).toBe(200);
    }
    expect((await postWebhook(newGroup.id, 'nonce_workdir', payload)).status).toBe(200);
    const calls = sent(dispatch);
    expect(calls.map(call => call.path)).toEqual(['/api/trigger/webhook-agent', '/api/trigger/webhook-agent', '/api/trigger/webhook-working-dir']);
    for (const call of calls) {
      expect((call.body.trigger ?? call.body).options.workingDir).toBe(realpathSync(inside));
      expect(call.headers[WEBHOOK_WORKING_DIR_HEADER]).toBe('1');
    }
  });
});
