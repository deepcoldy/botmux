import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateBotConfigEntries } from '../src/setup/bots-config-validation.js';
import { validateCredentials } from '../src/setup/verify-permissions.js';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  __testOnly_resetBotRegistry,
  createDetachedLarkClient,
  getBotClient,
  getBotUploadClient,
  hotReloadBotConfigSnapshot,
  parseBotConfigsFromText,
  registerBot,
  type BotConfig,
} from '../src/bot-registry.js';
import { larkCredentialParams } from '../src/im/lark/client-assertion.js';
import { hostedOAuthAppMarked, hostedOAuthTransportFor } from '../src/utils/hosted-oauth-transport.js';
import {
  HOSTED_APP_ID,
  HOSTED_BOT_ID,
  HOSTED_GENERATION,
  HOSTED_HBT,
  HOSTED_INCARNATION,
  MACHINE_SECRET_CANARY,
  machineTrafficText,
  startMockStack,
  type MockStack,
} from './helpers/hosted-edge-mock.js';

const roots: string[] = [];
let stack: MockStack | undefined;
let previousNodeEnv: string | undefined;
let previousLoopbackFlag: string | undefined;

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    larkAppId: HOSTED_APP_ID,
    larkAppSecret: 'direct-secret',
    cliId: 'claude-code',
    ...overrides,
  };
}

function parseOne(value: Record<string, unknown>): BotConfig {
  return parseBotConfigsFromText(JSON.stringify([value]))[0]!;
}

function credentialFile(): string {
  const root = mkdtempSync(join(tmpdir(), 'hosted-registry-'));
  roots.push(root);
  const path = join(root, 'credential.json');
  writeFileSync(path, JSON.stringify({
    hbt: HOSTED_HBT,
    hostedBotId: HOSTED_BOT_ID,
    generation: HOSTED_GENERATION,
    incarnation: HOSTED_INCARNATION,
  }), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

beforeEach(() => {
  previousNodeEnv = process.env.NODE_ENV;
  previousLoopbackFlag = process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP;
  process.env.NODE_ENV = 'test';
  process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP = '1';
  __testOnly_resetBotRegistry();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  __testOnly_resetBotRegistry();
  if (stack) await stack.stop();
  stack = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = previousNodeEnv;
  if (previousLoopbackFlag === undefined) delete process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP;
  else process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP = previousLoopbackFlag;
});

describe('hosted larkTransport config schema', () => {
  it('keeps absent/explicit direct behavior and allows hosted without appSecret', () => {
    const absent = parseOne(entry());
    const direct = parseOne(entry({ larkTransport: { mode: 'direct' } }));
    expect(absent.larkTransport).toBeUndefined();
    expect(direct.larkTransport).toEqual({ mode: 'direct' });
    expect(absent.larkAppSecret).toBe('direct-secret');
    expect(direct.larkAppSecret).toBe('direct-secret');

    const hosted = parseOne(entry({
      larkAppSecret: undefined,
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com/' },
    }));
    expect(hosted.larkAppSecret).toBe('');
    expect(hosted.larkTransport).toEqual({ mode: 'hosted', platformUrl: 'https://platform.example.com' });
    expect(validateBotConfigEntries([entry({
      larkAppSecret: undefined,
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com' },
    })])).toEqual({ ok: true, count: 1 });
    expect(validateBotConfigEntries([entry({ larkAppSecret: undefined })])).toMatchObject({ ok: false });
    expect(() => parseOne(entry({ larkAppSecret: undefined }))).toThrow('larkAppSecret or clientAssertion is required');
  });

  it('fails closed on malformed transport shapes, non-origin platforms and inline credentials', () => {
    const invalidTransports: unknown[] = [
      null, [], 'hosted', {}, { mode: 'other' },
      { mode: 'direct', platformUrl: 'https://platform.example.com' },
      { mode: 'hosted', platformUrl: 'http://platform.example.com' },
      { mode: 'hosted', platformUrl: 'https://platform.example.com/path' },
      { mode: 'hosted', platformUrl: 'https://platform.example.com/?query=1' },
      { mode: 'hosted', platformUrl: 'https://user:password@platform.example.com' },
      { mode: 'hosted', platformUrl: 'platform.example.com' },
      { mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef: 'relative.json' },
      { mode: 'hosted', platformUrl: 'https://platform.example.com', hostedBotId: 'bad id' },
      { mode: 'hosted', platformUrl: 'https://platform.example.com', hbt: MACHINE_SECRET_CANARY },
    ];
    for (const larkTransport of invalidTransports) {
      expect(() => parseOne(entry({ larkTransport }))).toThrow();
    }
    try {
      parseOne(entry({ larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com', hbt: MACHINE_SECRET_CANARY } }));
    } catch (error) {
      expect(String(error)).not.toContain(MACHINE_SECRET_CANARY);
    }
  });

  it('write validator reaches the same strict transport verdict as the parser', () => {
    // A hosted row missing platformUrl passed write validation but
    // parseBotConfigsFromText threw; the two entry points must agree.
    expect(validateBotConfigEntries([entry({
      larkAppId: 'cli_review',
      larkTransport: { mode: 'hosted' },
    })])).toMatchObject({ ok: false });
    // A valid platformUrl with no credentialRef still parses: ref is optional at
    // this layer (a runtime provider may supply it); fleet/registered-client
    // checks enforce it for persisted bots.
    expect(validateBotConfigEntries([entry({
      larkAppSecret: undefined,
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com' },
    })])).toEqual({ ok: true, count: 1 });
    expect(validateBotConfigEntries([entry({
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef: 'relative.json' },
    })])).toMatchObject({ ok: false });
    for (const larkTransport of [
      { mode: 'other' },
      { mode: 'direct', platformUrl: 'https://platform.example.com' },
      { mode: 'hosted', platformUrl: 'http://platform.example.com' },
      { mode: 'hosted', platformUrl: 'https://platform.example.com/path' },
      { mode: 'hosted', platformUrl: 'https://platform.example.com', hostedBotId: 'bad id' },
    ]) {
      expect(validateBotConfigEntries([entry({ larkTransport })]).ok).toBe(false);
    }
    // A fully valid hosted row passes write validation even without a secret.
    expect(validateBotConfigEntries([entry({
      larkAppSecret: undefined,
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef: '/private/h.json' },
    })])).toEqual({ ok: true, count: 1 });
  });

  it('ignores a residual malformed clientAssertion only for a valid hosted row', () => {
    // The daemon parser discards residual direct assertion on hosted rows; the
    // write validator must not reverse that verdict.
    expect(validateBotConfigEntries([entry({
      larkAppSecret: undefined,
      clientAssertion: {} as never,
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com' },
    })])).toEqual({ ok: true, count: 1 });
    // Direct rows still reject a malformed assertion.
    expect(validateBotConfigEntries([entry({ clientAssertion: {} as never })])).toMatchObject({ ok: false });
  });

  it('allows loopback HTTP only with both test mode and the explicit opt-in', () => {
    const transport = { mode: 'hosted', platformUrl: 'http://127.0.0.1:32123' };
    expect(parseOne(entry({ larkTransport: transport })).larkTransport).toEqual(transport);

    delete process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP;
    expect(() => parseOne(entry({ larkTransport: transport }))).toThrow('explicit test environments');
    process.env.BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP = '1';
    process.env.NODE_ENV = 'production';
    expect(() => parseOne(entry({ larkTransport: transport }))).toThrow('explicit test environments');
  });

  it('drops residual direct secret/assertion and blocks them at the shared credential seam', () => {
    const hosted = parseOne(entry({
      larkAppSecret: MACHINE_SECRET_CANARY,
      clientAssertion: { command: MACHINE_SECRET_CANARY },
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com' },
    }));
    expect(hosted.larkAppSecret).toBe('');
    expect(hosted.clientAssertion).toBeUndefined();
    expect(JSON.stringify(hosted)).not.toContain(MACHINE_SECRET_CANARY);
    expect(larkCredentialParams({
      larkAppSecret: MACHINE_SECRET_CANARY,
      larkTransport: { mode: 'hosted' },
    })).toEqual({});
    expect(larkCredentialParams({ larkAppSecret: 'direct-secret' })).toEqual({ appSecret: 'direct-secret' });
  });
});

describe('hosted registry and detached client selection', () => {
  it('rejects non-apiOnly registered hosted configs that have no credential source', () => {
    const config = parseOne(entry({
      larkAppSecret: undefined,
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.com' },
    }));
    // Parser-level omission remains useful for detached memory injection, but
    // persisted/registered construction has no provider injection in M1.
    expect(() => registerBot(config)).toThrow('larkTransport.credentialRef');
    expect(() => getBotClient(HOSTED_APP_ID)).toThrow('Bot not registered');
  });

  it('builds registered normal/upload clients from an exactly-0600 credential file without leaking a residual secret', async () => {
    stack = await startMockStack();
    const path = credentialFile();
    const config = parseOne(entry({
      larkAppSecret: MACHINE_SECRET_CANARY,
      clientAssertion: { command: MACHINE_SECRET_CANARY },
      larkTransport: {
        mode: 'hosted', platformUrl: stack.edgeBase, credentialRef: path, hostedBotId: HOSTED_BOT_ID,
      },
    }));
    const state = registerBot(config);
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).not.toBeNull();
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).not.toBeUndefined();
    const client = getBotClient(HOSTED_APP_ID);
    const uploadClient = getBotUploadClient(HOSTED_APP_ID);
    expect(client).not.toBe(uploadClient);
    expect((client as any).appSecret).not.toBe(MACHINE_SECRET_CANARY);
    expect((client as any).httpInstance.defaults.timeout).toBeLessThan((uploadClient as any).httpInstance.defaults.timeout);
    expect(JSON.stringify(state.config)).not.toContain(MACHINE_SECRET_CANARY);

    const chat: any = await client.im.v1.chat.get({ path: { chat_id: 'oc_registered' } });
    expect(chat.data.chat_id).toBe('oc_registered');
    const uploaded: any = await uploadClient.im.v1.image.create({
      data: { image_type: 'message', image: Buffer.from('registered-upload') },
    });
    expect(uploaded.image_key).toMatch(/^img_mock_/);
    expect(machineTrafficText(stack)).not.toContain(MACHINE_SECRET_CANARY);
    const machineRequests = stack.requests.filter((request) => request.role === 'machine->edge');
    expect(machineRequests).toHaveLength(2);
    expect(machineRequests.every((request) => request.headers.authorization === `Bearer ${HOSTED_HBT}`)).toBe(true);

    // Permission downgrade is noticed on the next request even after SDK token cache warmup.
    chmodSync(path, 0o644);
    const upstreamBefore = stack.requests.filter((request) => request.role === 'edge->upstream').length;
    await expect(client.im.v1.chat.get({ path: { chat_id: 'oc_bad_mode' } })).rejects.toThrow('0600');
    expect(stack.requests.filter((request) => request.role === 'edge->upstream')).toHaveLength(upstreamBefore);
  });

  it('accepts detached in-memory credential/generation providers and a custom OpenAPI origin', async () => {
    stack = await startMockStack();
    const client = createDetachedLarkClient({
      larkAppId: HOSTED_APP_ID,
      larkAppSecret: MACHINE_SECRET_CANARY,
      brand: 'feishu',
      clientAssertion: { command: MACHINE_SECRET_CANARY },
      openApiBaseUrl: 'https://lark-gateway.example.com',
      larkTransport: { mode: 'hosted', platformUrl: stack.edgeBase },
    }, {
      credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
      generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }),
    });
    const chat: any = await client.im.v1.chat.get({ path: { chat_id: 'oc_detached' } });
    expect(chat.data.chat_id).toBe('oc_detached');
    expect((client as any).appSecret).not.toBe(MACHINE_SECRET_CANARY);
    expect(machineTrafficText(stack)).not.toContain(MACHINE_SECRET_CANARY);
  });

  it('keeps the legacy direct credential-validation signature independent of a registered hosted Bot', async () => {
    const hosted = parseOne(entry({
      larkAppSecret: undefined,
      larkTransport: {
        mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef: credentialFile(),
      },
    }));
    registerBot(hosted);
    const fetcher = vi.fn(async () => Response.json({
      code: 0, tenant_access_token: 'direct-token', expire: 7200,
    }));
    vi.stubGlobal('fetch', fetcher);

    await expect(validateCredentials(HOSTED_APP_ID, 'direct-secret', 'feishu')).resolves.toEqual({
      ok: true, tenantAccessToken: 'direct-token', tokenExpiresIn: 7200,
    });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0]?.[0])).toBe(
      'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal',
    );
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
      app_id: HOSTED_APP_ID, app_secret: 'direct-secret',
    });
  });

  it('keeps direct SDK construction compatible and prevents transport identity hot reload', () => {
    const direct = parseOne(entry());
    const directState = registerBot(direct);
    expect((directState.client as any).appSecret).toBe('direct-secret');
    const detached = createDetachedLarkClient(direct);
    expect((detached as any).appSecret).toBe('direct-secret');

    __testOnly_resetBotRegistry();
    const hosted = parseOne(entry({
      larkAppSecret: undefined,
      larkTransport: {
        mode: 'hosted', platformUrl: 'https://platform.example.com', credentialRef: credentialFile(),
      },
    }));
    registerBot(hosted);
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).not.toBeNull();
    expect(() => hotReloadBotConfigSnapshot(HOSTED_APP_ID, {
      ...hosted,
      larkTransport: { mode: 'direct' },
    })).toThrow('bot_config_reload_identity_changed');
    expect(hostedOAuthAppMarked(HOSTED_APP_ID)).toBe(true);

    hotReloadBotConfigSnapshot(HOSTED_APP_ID, { ...hosted, workingDir: '/new-working-dir' });
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).not.toBeNull();
    registerBot(direct);
    expect(hostedOAuthAppMarked(HOSTED_APP_ID)).toBe(false);
    expect(hostedOAuthTransportFor(HOSTED_APP_ID)).toBeUndefined();
  });
});
