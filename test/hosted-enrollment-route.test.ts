import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, sign } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { clearPlatformBinding, readPlatformBindings, removePlatformBinding, upsertPlatformBinding } from '../src/platform/binding.js';
import {
  handleLocalHostedEnrollmentRoute,
  handlePlatformHostedEnrollmentRoute,
} from '../src/dashboard/hosted-enrollment-route.js';
import {
  HOSTED_BOT_APPLY_ENROLLMENT_PATH,
  HostedEnrollmentError,
  parseHostedBotEnrollmentRequest,
  type HostedBotEnrollmentRequest,
} from '../src/im/lark/hosted/hosted-enrollment.js';
import { HOSTED_ENROLLMENT_TOKEN_TYPE } from '../src/im/lark/hosted/hosted-enrollment-assertion.js';
import { HOSTED_LARK_IDENTITY_HEADER } from '../src/im/lark/hosted/hosted-delivery.js';
import {
  clearHostedLarkIdentityKey,
  registerHostedLarkIdentityKey,
} from '../src/platform/hosted-lark-identity.js';
import { registerPlatformTunnelBridge } from '../src/platform/tunnel-peers.js';
import {
  hostedTestIdentity,
  HOSTED_TEST_NOW,
  type HostedTestIdentity,
} from './helpers/hosted-lark-delivery.js';

const PLATFORM_URL = 'https://platform.example.com';
const ALIAS_URL = 'https://alias.example.com';
const THIRD_URL = 'https://third.example.com';
const MACHINE_ID = 'machine_enrollment_route';
const NOW_SECONDS = Math.floor(HOSTED_TEST_NOW.getTime() / 1000);

function request(patch: Partial<HostedBotEnrollmentRequest> = {}): HostedBotEnrollmentRequest {
  return {
    platformUrl: PLATFORM_URL,
    hostedBotId: 'hb_route',
    appId: 'cli_route',
    brand: 'feishu',
    enrollmentCode: 'route-code-canary',
    generation: 5,
    incarnation: 2,
    mode: 'ws',
    authMode: 'client_assertion',
    ...patch,
  };
}

function issueAssertion(
  identity: HostedTestIdentity,
  body: Buffer,
  parsed: HostedBotEnrollmentRequest,
  patch: Record<string, unknown> = {},
): string {
  const header = Buffer.from(JSON.stringify({
    alg: 'EdDSA', typ: HOSTED_ENROLLMENT_TOKEN_TYPE, kid: identity.keyId,
  })).toString('base64url');
  const claims = Buffer.from(JSON.stringify({
    v: 1,
    iss: 'platform-route',
    aud: MACHINE_ID,
    requestId: 'request-route-1',
    appId: parsed.appId,
    hostedBotId: parsed.hostedBotId,
    generation: parsed.generation,
    incarnation: parsed.incarnation,
    requestSha256: createHash('sha256').update(body).digest('base64url'),
    iat: NOW_SECONDS - 5,
    exp: NOW_SECONDS + 30,
    ...patch,
  })).toString('base64url');
  const input = `${header}.${claims}`;
  return `${input}.${sign(null, Buffer.from(input), identity.privateKey).toString('base64url')}`;
}

interface FakeResponse {
  status: number;
  body: string;
  headers: Record<string, unknown>;
}

const cleanups: Array<() => void> = [];
beforeEach(() => clearPlatformBinding());
afterEach(() => {
  clearPlatformBinding();
  while (cleanups.length) cleanups.pop()!();
});

function installPeer(identity: HostedTestIdentity, platformUrl = PLATFORM_URL, platformUrls?: readonly string[]): number {
  const connection = {};
  registerHostedLarkIdentityKey(connection, { machineId: MACHINE_ID, platformUrl }, identity.publicKey);
  cleanups.push(() => clearHostedLarkIdentityKey(connection));
  const origins = platformUrls ?? [platformUrl];
  for (const origin of origins) upsertPlatformBinding({
    platformUrl: origin,
    machineId: MACHINE_ID,
    machineToken: `token-${origin}`,
  });
  const platformGenerations = Object.fromEntries(
    readPlatformBindings().map(binding => [binding.platformUrl, binding.bindingGeneration ?? 0]),
  );
  const port = 30_000 + Math.floor(Math.random() * 20_000);
  cleanups.push(registerPlatformTunnelBridge(port, {
    machineId: MACHINE_ID,
    platformUrl: platformUrls?.[0] ?? platformUrl,
    platformUrls,
    platformGenerations,
  }));
  return port;
}

async function call(
  handler: (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<boolean>,
  body: Buffer,
  options: { token?: string; peerPort?: number } = {},
): Promise<{ handled: boolean; response: FakeResponse }> {
  const req = Readable.from([body]) as IncomingMessage;
  req.method = 'POST';
  req.headers = {
    'content-type': 'application/json',
    ...(options.token ? { [HOSTED_LARK_IDENTITY_HEADER]: options.token } : {}),
  };
  req.socket = { remoteAddress: '127.0.0.1', remotePort: options.peerPort ?? 59_999 } as IncomingMessage['socket'];
  const response: FakeResponse = { status: 0, body: '', headers: {} };
  const res = {
    writeHead(status: number, headers: Record<string, unknown>) {
      response.status = status;
      response.headers = headers;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) response.body += String(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  const handled = await handler(req, res, new URL(HOSTED_BOT_APPLY_ENROLLMENT_PATH, 'http://localhost'));
  return { handled, response };
}

describe('hosted enrollment route authentication', () => {
  it('accepts a fresh Ed25519 assertion bound to the raw body and tunnel peer', async () => {
    const identity = hostedTestIdentity();
    const peerPort = installPeer(identity);
    const value = request();
    const body = Buffer.from(JSON.stringify(value));
    const token = issueAssertion(identity, body, value);
    const apply = vi.fn(async (_request: HostedBotEnrollmentRequest) => ({
      ok: true as const, appId: value.appId, hostedBotId: value.hostedBotId,
      transportMode: 'hosted' as const, restarted: true,
    }));
    const { handled, response } = await call((req, res, url) =>
      handlePlatformHostedEnrollmentRoute(req, res, url, { apply, now: () => HOSTED_TEST_NOW }), body, { token, peerPort });
    expect(handled).toBe(true);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ ok: true, transportMode: 'hosted', restarted: true });
    expect(apply).toHaveBeenCalledWith(value);
  });

  it('accepts an authenticated alias while rejecting a request-only third origin', async () => {
    const identity = hostedTestIdentity();
    // The physical bridge is owned by PLATFORM_URL, while the migrated bot and
    // its registered identity key now live on ALIAS_URL.
    const peerPort = installPeer(identity, ALIAS_URL, [PLATFORM_URL, ALIAS_URL]);
    const value = request({ platformUrl: ALIAS_URL });
    const body = Buffer.from(JSON.stringify(value));
    const token = issueAssertion(identity, body, value);
    const apply = vi.fn(async (_request: HostedBotEnrollmentRequest) => ({
      ok: true as const, appId: value.appId, hostedBotId: value.hostedBotId,
      transportMode: 'hosted' as const, restarted: true,
    }));
    const handler = (req: IncomingMessage, res: ServerResponse, url: URL) =>
      handlePlatformHostedEnrollmentRoute(req, res, url, { apply, now: () => HOSTED_TEST_NOW });
    expect((await call(handler, body, { token, peerPort })).response.status).toBe(200);
    expect(apply).toHaveBeenCalledWith(value);

    const third = request({ platformUrl: THIRD_URL });
    const thirdBody = Buffer.from(JSON.stringify(third));
    const thirdToken = issueAssertion(identity, thirdBody, third);
    expect((await call(handler, thirdBody, { token: thirdToken, peerPort })).response.status).toBe(403);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('rejects a deleted or rebound alias even while its owner tunnel and keys survive', async () => {
    const identity = hostedTestIdentity();
    const peerPort = installPeer(identity, ALIAS_URL, [PLATFORM_URL, ALIAS_URL]);
    const value = request({ platformUrl: ALIAS_URL });
    const body = Buffer.from(JSON.stringify(value));
    const token = issueAssertion(identity, body, value);
    const apply = vi.fn();
    const handler = (req: IncomingMessage, res: ServerResponse, url: URL) =>
      handlePlatformHostedEnrollmentRoute(req, res, url, { apply, now: () => HOSTED_TEST_NOW });

    removePlatformBinding(ALIAS_URL);
    expect((await call(handler, body, { token, peerPort })).response.status).toBe(403);
    upsertPlatformBinding({
      platformUrl: ALIAS_URL,
      machineId: MACHINE_ID,
      machineToken: `token-${ALIAS_URL}`,
    });
    expect((await call(handler, body, { token, peerPort })).response.status).toBe(403);
    expect(apply).not.toHaveBeenCalled();
  });

  it('rejects body tampering, another platform, wrong audience, and a foreign key', async () => {
    const identity = hostedTestIdentity();
    const peerPort = installPeer(identity);
    const value = request();
    const originalBody = Buffer.from(JSON.stringify(value));
    const token = issueAssertion(identity, originalBody, value);
    const apply = vi.fn();
    const handler = (req: IncomingMessage, res: ServerResponse, url: URL) =>
      handlePlatformHostedEnrollmentRoute(req, res, url, { apply, now: () => HOSTED_TEST_NOW });

    const tampered = Buffer.from(JSON.stringify({ ...value, enrollmentCode: 'attacker-code' }));
    expect((await call(handler, tampered, { token, peerPort })).response.status).toBe(401);

    const foreignPlatform = request({ platformUrl: 'https://other.example.com' });
    const foreignBody = Buffer.from(JSON.stringify(foreignPlatform));
    const foreignToken = issueAssertion(identity, foreignBody, foreignPlatform);
    expect((await call(handler, foreignBody, { token: foreignToken, peerPort })).response.status).toBe(403);

    const wrongAudience = issueAssertion(identity, originalBody, value, { aud: 'another-machine' });
    expect((await call(handler, originalBody, { token: wrongAudience, peerPort })).response.status).toBe(401);

    const foreignKey = hostedTestIdentity(Buffer.alloc(32, 0x7c));
    const foreignKeyToken = issueAssertion(foreignKey, originalBody, value);
    expect((await call(handler, originalBody, { token: foreignKeyToken, peerPort })).response.status).toBe(401);
    expect(apply).not.toHaveBeenCalled();
  });

  it('rejects algorithm-confusion and missing-signature tokens', async () => {
    const identity = hostedTestIdentity();
    const peerPort = installPeer(identity);
    const value = request();
    const body = Buffer.from(JSON.stringify(value));
    const claims = Buffer.from(JSON.stringify({
      v: 1, iss: 'platform', aud: MACHINE_ID, requestId: 'r-alg',
      appId: value.appId, hostedBotId: value.hostedBotId,
      generation: value.generation, incarnation: value.incarnation,
      requestSha256: createHash('sha256').update(body).digest('base64url'),
      iat: NOW_SECONDS - 5, exp: NOW_SECONDS + 30,
    })).toString('base64url');
    const noneHeader = Buffer.from(JSON.stringify({
      alg: 'none', typ: HOSTED_ENROLLMENT_TOKEN_TYPE, kid: identity.keyId,
    })).toString('base64url');
    const handler = (req: IncomingMessage, res: ServerResponse, url: URL) =>
      handlePlatformHostedEnrollmentRoute(req, res, url, { apply: vi.fn(), now: () => HOSTED_TEST_NOW });
    const noneToken = `${noneHeader}.${claims}.`;
    expect((await call(handler, body, { token: noneToken, peerPort })).response.status).toBe(401);

    const rsHeader = Buffer.from(JSON.stringify({
      alg: 'RS256', typ: HOSTED_ENROLLMENT_TOKEN_TYPE, kid: identity.keyId,
    })).toString('base64url');
    const rsToken = `${rsHeader}.${claims}.${'A'.repeat(64)}`;
    expect((await call(handler, body, { token: rsToken, peerPort })).response.status).toBe(401);
  });

  it('requires local legacy admin + CSRF and never reflects sensitive apply errors', async () => {
    const body = Buffer.from(JSON.stringify(request()));
    const apply = vi.fn(async () => {
      throw new Error('route-code-canary hbt-canary');
    });
    const denied = await call((req, res, url) => handleLocalHostedEnrollmentRoute(req, res, url, {
      hostAdmin: false, csrfValid: () => { throw new Error('must not run'); }, apply,
    }), body);
    expect(denied.response.status).toBe(403);
    expect(apply).not.toHaveBeenCalled();

    const csrfDenied = await call((req, res, url) => handleLocalHostedEnrollmentRoute(req, res, url, {
      hostAdmin: true,
      csrfValid: () => {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'csrf' }));
        return false;
      },
      apply,
    }), body);
    expect(csrfDenied.response.status).toBe(403);
    expect(apply).not.toHaveBeenCalled();

    const failed = await call((req, res, url) => handleLocalHostedEnrollmentRoute(req, res, url, {
      hostAdmin: true, csrfValid: () => true, apply,
    }), body);
    expect(failed.response.status).toBe(500);
    expect(failed.response.body).not.toContain('route-code-canary');
    expect(failed.response.body).not.toContain('hbt-canary');
  });

  it('maps controlled onboarding failures and rejects malformed requests before apply', async () => {
    const apply = vi.fn(async () => {
      throw new HostedEnrollmentError('tsp_identity_not_registered', '请完成 TSP 身份登记');
    });
    const failure = await call((req, res, url) => handleLocalHostedEnrollmentRoute(req, res, url, {
      hostAdmin: true, csrfValid: () => true, apply,
    }), Buffer.from(JSON.stringify(request())));
    expect(failure.response.status).toBe(400);
    expect(JSON.parse(failure.response.body)).toMatchObject({ error: 'tsp_identity_not_registered' });

    const malformed = await call((req, res, url) => handleLocalHostedEnrollmentRoute(req, res, url, {
      hostAdmin: true, csrfValid: () => true, apply,
    }), Buffer.from(JSON.stringify({ ...request(), mode: 'http' })));
    expect(malformed.response.status).toBe(400);
    const wrongAuthMode = await call((req, res, url) => handleLocalHostedEnrollmentRoute(req, res, url, {
      hostAdmin: true, csrfValid: () => true, apply,
    }), Buffer.from(JSON.stringify({ ...request(), authMode: 'keyless_tsp' })));
    expect(wrongAuthMode.response.status).toBe(400);
    expect(apply).toHaveBeenCalledTimes(1);
  });

  it('accepts boolean override controls and returns non-sensitive previous-platform conflict details', async () => {
    const previousPlatformUrl = 'https://previous-platform.example.com';
    const apply = vi.fn(async () => {
      throw new HostedEnrollmentError(
        'hosted_on_other_platform',
        '该 Bot 已由其它平台托管',
        409,
        previousPlatformUrl,
      );
    });
    const result = await call((req, res, url) => handleLocalHostedEnrollmentRoute(req, res, url, {
      hostAdmin: true, csrfValid: () => true, apply,
    }), Buffer.from(JSON.stringify(request({ allowCrossPlatformOverride: true }))));

    expect(result.response.status).toBe(409);
    expect(JSON.parse(result.response.body)).toEqual({
      ok: false,
      error: 'hosted_on_other_platform',
      message: '该 Bot 已由其它平台托管',
      previousPlatformUrl,
    });
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ allowCrossPlatformOverride: true }));
  });

  it('rejects non-boolean override controls before apply', async () => {
    const apply = vi.fn();
    for (const field of ['allowCrossPlatformOverride', 'forceCrossPlatformOverride']) {
      const result = await call((req, res, url) => handleLocalHostedEnrollmentRoute(req, res, url, {
        hostAdmin: true, csrfValid: () => true, apply,
      }), Buffer.from(JSON.stringify({ ...request(), [field]: 'true' })));
      expect(result.response.status).toBe(400);
      expect(JSON.parse(result.response.body).error).toBe('invalid_enrollment_request');
    }
    expect(apply).not.toHaveBeenCalled();
  });
});
