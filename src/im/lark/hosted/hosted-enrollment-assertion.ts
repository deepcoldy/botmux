/** Narrow Ed25519 assertion for platform-originated hosted enrollment. */
import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as verifySignature,
} from 'node:crypto';
import {
  HostedEnrollmentError,
  type HostedBotEnrollmentRequest,
} from './hosted-enrollment.js';
import { hostedFenceEquals } from './hosted-credential.js';

export const HOSTED_ENROLLMENT_TOKEN_TYPE = 'botmux-hosted-enrollment+jwt';
const MAX_TOKEN_LENGTH = 16_384;
const MAX_HEADER_BYTES = 512;
const MAX_TTL_SECONDS = 60;
const CLOCK_SKEW_SECONDS = 5;
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

interface EnrollmentClaims {
  v: 1;
  iss: string;
  aud: string;
  requestId: string;
  appId: string;
  hostedBotId: string;
  generation: number | string;
  incarnation: number | string;
  requestSha256: string;
  iat: number;
  exp: number;
}

function invalid(): never {
  throw new HostedEnrollmentError('invalid_enrollment_request', '托管接入平台签名无效', 401);
}

function decodeJson(part: string, maxBytes?: number): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) return invalid();
  let bytes: Buffer;
  try { bytes = Buffer.from(part, 'base64url'); } catch { return invalid(); }
  if (bytes.toString('base64url') !== part) return invalid();
  if (maxBytes !== undefined && bytes.byteLength > maxBytes) return invalid();
  try { return JSON.parse(bytes.toString('utf8')); } catch { return invalid(); }
}

function digest(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('base64url');
}

function equal(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\p{Cc}]/u.test(value);
}

/**
 * Verify signature, audience, action/path, freshness, body digest and exact
 * target identity. The caller separately binds the tunnel peer's platformUrl
 * to request.platformUrl; this verifier never trusts an unsigned URL claim.
 */
export function verifyHostedEnrollmentAssertion(input: {
  token: string;
  identityKey: string;
  expectedMachineId: string;
  expectedPlatformId?: string;
  body: Buffer;
  request: HostedBotEnrollmentRequest;
  now?: Date;
}): EnrollmentClaims {
  const { token } = input;
  if (!token || token.length > MAX_TOKEN_LENGTH) invalid();
  const parts = token.split('.');
  if (parts.length !== 3) invalid();
  let keyBytes: Buffer;
  try { keyBytes = Buffer.from(input.identityKey, 'base64url'); } catch { return invalid(); }
  if (keyBytes.length !== 32 || keyBytes.toString('base64url') !== input.identityKey) invalid();
  const keyId = createHash('sha256').update(keyBytes).digest().subarray(0, 12).toString('base64url');
  const header = decodeJson(parts[0]!, MAX_HEADER_BYTES);
  if (!header || typeof header !== 'object' || Array.isArray(header)) invalid();
  const h = header as Record<string, unknown>;
  if (Object.keys(h).length !== 3
    || h.alg !== 'EdDSA'
    || h.typ !== HOSTED_ENROLLMENT_TOKEN_TYPE
    || h.kid !== keyId) invalid();
  let signature: Buffer;
  try { signature = Buffer.from(parts[2]!, 'base64url'); } catch { return invalid(); }
  const key = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, keyBytes]), format: 'der', type: 'spki',
  });
  if (signature.length !== 64 || signature.toString('base64url') !== parts[2]
    || !verifySignature(null, Buffer.from(`${parts[0]}.${parts[1]}`), key, signature)) invalid();

  const decoded = decodeJson(parts[1]!);
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) invalid();
  const claims = decoded as unknown as EnrollmentClaims;
  const nowSeconds = Math.floor((input.now ?? new Date()).getTime() / 1000);
  if (claims.v !== 1
    || !validId(claims.iss)
    || (input.expectedPlatformId !== undefined && claims.iss !== input.expectedPlatformId)
    || claims.aud !== input.expectedMachineId
    || !validId(claims.requestId)
    || claims.appId !== input.request.appId
    || claims.hostedBotId !== input.request.hostedBotId
    || !hostedFenceEquals(claims.generation, input.request.generation)
    || !hostedFenceEquals(claims.incarnation, input.request.incarnation)
    || !Number.isSafeInteger(claims.iat)
    || !Number.isSafeInteger(claims.exp)
    || claims.exp <= nowSeconds
    || claims.iat > nowSeconds + CLOCK_SKEW_SECONDS
    || claims.exp <= claims.iat
    || claims.exp - claims.iat > MAX_TTL_SECONDS
    || !equal(claims.requestSha256, digest(input.body))) invalid();
  return claims;
}
