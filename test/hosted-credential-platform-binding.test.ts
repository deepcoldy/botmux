import './helpers/require-fenced-data-dir.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearPlatformBinding,
  upsertPlatformBinding,
  writePlatformBinding,
} from '../src/platform/binding.js';
import { requestCredentialGrant, type CredentialGrantClientOptions } from '../src/platform/credential-grant-client.js';
import { requestCredentialAuthorization } from '../src/platform/credential-request-client.js';

const PRIMARY = 'https://primary.example.test';
const HOSTED = 'https://hosted.example.test';

afterEach(() => clearPlatformBinding());

describe('hosted credential platform selection', () => {
  it('uses the bot exact platformUrl and never falls back to primary for an unknown hosted origin', async () => {
    writePlatformBinding({ platformUrl: PRIMARY, machineId: 'machine-primary-0001', machineToken: 'primary-machine-token' });
    upsertPlatformBinding({ platformUrl: HOSTED, machineId: 'machine-hosted-00001', machineToken: 'hosted-machine-token' });
    const calls: Array<{ url: string; body: Record<string, unknown>; token: string }> = [];
    const http: NonNullable<CredentialGrantClientOptions['http']> = {
      post: async (url, body, options) => {
        calls.push({ url, body: body as Record<string, unknown>, token: options?.headers?.authorization as string });
        return (body as Record<string, unknown>).tool
          ? { status: 200, json: {
              ok: true, tool: 'lark-cli', unionId: 'on_alice', expiresAt: Date.now() + 60_000,
              variables: { LARKSUITE_CLI_APP_ID: 'cli_bot', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'short-user-token' },
            } }
          : { status: 200, json: { ok: true, status: 'ready' } };
      },
    };
    const hostedSource = { turnGrantId: 'grant-hosted-0001', requestDigest: 'digest-hosted-0001' };
    expect(await requestCredentialGrant({
      tool: 'lark-cli', unionId: 'on_alice', appId: 'cli_bot', sessionId: 'sess-hosted',
      turnId: 'om_hosted', platformUrl: HOSTED, hostedTurn: hostedSource,
    }, { http })).toMatchObject({ ok: true });
    expect(await requestCredentialAuthorization({
      unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli'], sessionId: 'sess-hosted',
      turnId: 'om_hosted', platformUrl: HOSTED, hostedTurn: hostedSource,
    }, { http })).toMatchObject({ ok: true, status: 'ready' });
    expect(calls.map(call => [call.url, call.token, call.body.machineId])).toEqual([
      [`${HOSTED}/v1/machine/credential-grant`, 'Bearer hosted-machine-token', 'machine-hosted-00001'],
      [`${HOSTED}/v1/machine/credential-request`, 'Bearer hosted-machine-token', 'machine-hosted-00001'],
    ]);

    expect(await requestCredentialGrant({
      tool: 'lark-cli', unionId: 'on_alice', appId: 'cli_bot', sessionId: 'sess-hosted', platformUrl: 'https://unknown.example.test',
    }, { http })).toEqual({ ok: false, reason: 'unbound' });
    expect(await requestCredentialAuthorization({
      unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli'], platformUrl: 'https://unknown.example.test',
    }, { http })).toEqual({ ok: false, reason: 'unbound' });
    expect(calls).toHaveLength(2);
  });

  it('keeps legacy callers on the primary binding when platformUrl is omitted', async () => {
    writePlatformBinding({ platformUrl: PRIMARY, machineId: 'machine-primary-0001', machineToken: 'primary-machine-token' });
    upsertPlatformBinding({ platformUrl: HOSTED, machineId: 'machine-hosted-00001', machineToken: 'hosted-machine-token' });
    let url = '';
    await requestCredentialAuthorization({ unionId: 'on_alice', appId: 'cli_bot', tools: ['lark-cli'] }, {
      http: { post: async target => { url = target; return { status: 200, json: { ok: true, status: 'ready' } }; } },
    });
    expect(url).toBe(`${PRIMARY}/v1/machine/credential-request`);
  });
});
