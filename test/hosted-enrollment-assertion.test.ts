import './helpers/require-fenced-data-dir.js';
import { createHash, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { HostedBotEnrollmentRequest } from '../src/im/lark/hosted/hosted-enrollment.js';
import {
  HOSTED_ENROLLMENT_TOKEN_TYPE,
  verifyHostedEnrollmentAssertion,
} from '../src/im/lark/hosted/hosted-enrollment-assertion.js';
import {
  HOSTED_TEST_NOW,
  hostedTestIdentity,
  type HostedTestIdentity,
} from './helpers/hosted-lark-delivery.js';

const MACHINE_ID = 'machine_assertion_test';
const PLATFORM_ID = 'platform_assertion_test';
const NOW_SECONDS = Math.floor(HOSTED_TEST_NOW.getTime() / 1000);

function makeRequest(patch: Partial<HostedBotEnrollmentRequest> = {}): HostedBotEnrollmentRequest {
  return {
    platformUrl: 'https://platform.example.com',
    hostedBotId: 'hb_assertion',
    appId: 'cli_assertion',
    brand: 'feishu',
    enrollmentCode: 'assertion-code-canary',
    generation: 7,
    incarnation: 3,
    mode: 'ws',
    authMode: 'client_assertion',
    ...patch,
  };
}

function signAssertion(
  identity: HostedTestIdentity,
  body: Buffer,
  request: HostedBotEnrollmentRequest,
  options: {
    header?: Record<string, unknown>;
    rawHeader?: string;
    claims?: Record<string, unknown>;
  } = {},
): string {
  const headerJson = options.rawHeader ?? JSON.stringify({
    alg: 'EdDSA',
    typ: HOSTED_ENROLLMENT_TOKEN_TYPE,
    kid: identity.keyId,
    ...options.header,
  });
  const encodedHeader = Buffer.from(headerJson).toString('base64url');
  const encodedClaims = Buffer.from(JSON.stringify({
    v: 1,
    iss: PLATFORM_ID,
    aud: MACHINE_ID,
    requestId: 'req_assertion_1',
    appId: request.appId,
    hostedBotId: request.hostedBotId,
    generation: request.generation,
    incarnation: request.incarnation,
    requestSha256: createHash('sha256').update(body).digest('base64url'),
    iat: NOW_SECONDS - 5,
    exp: NOW_SECONDS + 30,
    ...options.claims,
  })).toString('base64url');
  const signingInput = `${encodedHeader}.${encodedClaims}`;
  const signature = sign(null, Buffer.from(signingInput), identity.privateKey).toString('base64url');
  return `${signingInput}.${signature}`;
}

describe('verifyHostedEnrollmentAssertion', () => {
  it('accepts equivalent number and decimal-string fences in claims and request', () => {
    const identity = hostedTestIdentity();
    const numericRequest = makeRequest({ generation: 7, incarnation: 3 });
    const numericBody = Buffer.from(JSON.stringify(numericRequest));
    const stringClaimsToken = signAssertion(identity, numericBody, numericRequest, {
      claims: { generation: '7', incarnation: '3' },
    });
    expect(verifyHostedEnrollmentAssertion({
      token: stringClaimsToken,
      identityKey: identity.publicKey,
      expectedMachineId: MACHINE_ID,
      body: numericBody,
      request: numericRequest,
      now: HOSTED_TEST_NOW,
    })).toMatchObject({ iss: PLATFORM_ID, aud: MACHINE_ID, generation: '7', incarnation: '3' });

    const stringRequest = makeRequest({ generation: '7', incarnation: '3' });
    const stringBody = Buffer.from(JSON.stringify(stringRequest));
    const numericClaimsToken = signAssertion(identity, stringBody, stringRequest, {
      claims: { generation: 7, incarnation: 3 },
    });
    expect(verifyHostedEnrollmentAssertion({
      token: numericClaimsToken,
      identityKey: identity.publicKey,
      expectedMachineId: MACHINE_ID,
      body: stringBody,
      request: stringRequest,
      now: HOSTED_TEST_NOW,
    })).toMatchObject({ iss: PLATFORM_ID, aud: MACHINE_ID, generation: 7, incarnation: 3 });
  });

  it.each([
    ['mismatched generation', { generation: 8 }],
    ['mismatched incarnation', { incarnation: 4 }],
    ['leading-zero decimal string generation', { generation: '07' }],
    ['leading-zero decimal string incarnation', { incarnation: '03' }],
    ['zero generation', { generation: 0 }],
    ['negative incarnation', { incarnation: -3 }],
    ['fractional generation', { generation: 7.5 }],
    ['unsafe integer string generation', { generation: '9007199254740992' }],
  ])('rejects invalid or mismatched fences (%s)', (_label, claimsPatch) => {
    const identity = hostedTestIdentity();
    const request = makeRequest({ generation: 7, incarnation: 3 });
    const body = Buffer.from(JSON.stringify(request));
    const token = signAssertion(identity, body, request, { claims: claimsPatch });
    expect(() => verifyHostedEnrollmentAssertion({
      token,
      identityKey: identity.publicKey,
      expectedMachineId: MACHINE_ID,
      body,
      request,
      now: HOSTED_TEST_NOW,
    })).toThrowError(expect.objectContaining({
      code: 'invalid_enrollment_request',
      statusCode: 401,
    }));
  });

  it.each([
    ['crit header extension', { crit: ['exp'] }],
    ['jku header injection', { jku: 'https://attacker.example/jwks.json' }],
    ['arbitrary extra header key', { extra: 'unexpected' }],
  ])('rejects JWT protected header with undeclared keys (%s)', (_label, extraHeader) => {
    const identity = hostedTestIdentity();
    const request = makeRequest();
    const body = Buffer.from(JSON.stringify(request));
    const token = signAssertion(identity, body, request, { header: extraHeader });
    expect(() => verifyHostedEnrollmentAssertion({
      token,
      identityKey: identity.publicKey,
      expectedMachineId: MACHINE_ID,
      body,
      request,
      now: HOSTED_TEST_NOW,
    })).toThrowError(expect.objectContaining({
      code: 'invalid_enrollment_request',
      statusCode: 401,
    }));
  });

  it('rejects an oversized whitespace-padded protected header', () => {
    const identity = hostedTestIdentity();
    const request = makeRequest();
    const body = Buffer.from(JSON.stringify(request));
    const paddedHeader = `{${' '.repeat(520)}"alg":"EdDSA","typ":"${HOSTED_ENROLLMENT_TOKEN_TYPE}","kid":"${identity.keyId}"}`;
    const token = signAssertion(identity, body, request, { rawHeader: paddedHeader });
    expect(() => verifyHostedEnrollmentAssertion({
      token,
      identityKey: identity.publicKey,
      expectedMachineId: MACHINE_ID,
      body,
      request,
      now: HOSTED_TEST_NOW,
    })).toThrowError(expect.objectContaining({
      code: 'invalid_enrollment_request',
      statusCode: 401,
    }));
  });

  it('enforces optional expectedPlatformId against claims.iss', () => {
    const identity = hostedTestIdentity();
    const request = makeRequest();
    const body = Buffer.from(JSON.stringify(request));
    const token = signAssertion(identity, body, request);

    expect(verifyHostedEnrollmentAssertion({
      token,
      identityKey: identity.publicKey,
      expectedMachineId: MACHINE_ID,
      expectedPlatformId: PLATFORM_ID,
      body,
      request,
      now: HOSTED_TEST_NOW,
    }).iss).toBe(PLATFORM_ID);

    for (const wrongPlatformId of ['other_platform', '']) {
      expect(() => verifyHostedEnrollmentAssertion({
        token,
        identityKey: identity.publicKey,
        expectedMachineId: MACHINE_ID,
        expectedPlatformId: wrongPlatformId,
        body,
        request,
        now: HOSTED_TEST_NOW,
      })).toThrowError(expect.objectContaining({
        code: 'invalid_enrollment_request',
        statusCode: 401,
      }));
    }
  });
});
