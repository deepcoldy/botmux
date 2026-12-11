import { Buffer } from 'node:buffer';
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  verify as verifySignature,
  type KeyObject,
} from 'node:crypto';

export const HOSTED_TURN_PROOF_KDF_DOMAIN = 'botmux/hosted-turn/v1/ed25519';
export const HOSTED_TURN_PROOF_ALGORITHM = 'EdDSA';
export const HOSTED_TURN_PROOF_TYPE = 'botmux-hosted-turn+jwt';
export const HOSTED_TURN_PROOF_MAX_TTL_SECONDS = 60;
export const HOSTED_TURN_PROOF_MAX_CLOCK_SKEW_SECONDS = 5;

const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_HEADER_BYTES = 512;
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export interface HostedTurnProofClaims {
  v: 1;
  iss: string;
  aud: string;
  sub: string;
  tenantKey: string;
  appId: string;
  hostedBotId: string;
  ownerUnionId: string;
  hostedGeneration: number;
  hostedIncarnation: number;
  eventId: string;
  eventType: string;
  messageId?: string;
  chatId?: string;
  chatType?: string;
  senderType?: string;
  bodySha256: string;
  turnKey: string;
  turnGrantId: string;
  jti: string;
  iat: number;
  exp: number;
}

export interface HostedTurnProofKey {
  keyId: string;
  /** Verification-only raw Ed25519 public key, exactly 32 bytes. */
  publicKey?: Uint8Array;
  /** Platform master key; the actual Ed25519 key is domain-separated below. */
  masterKey?: Uint8Array;
}

export interface HostedTurnProofBinding {
  platformId?: string;
  machineId?: string;
  subjectUnionId?: string;
  tenantKey?: string;
  appId?: string;
  hostedBotId?: string;
  ownerUnionId?: string;
  hostedGeneration?: number;
  hostedIncarnation?: number;
  eventId?: string;
  eventType?: string;
  messageId?: string;
  chatId?: string;
  chatType?: string;
  senderType?: string;
  bodySha256?: string;
  turnKey?: string;
  turnGrantId?: string;
}

export type HostedTurnProofErrorCode = 'invalid' | 'unknown_key' | 'not_yet_valid' | 'expired';

export class HostedTurnProofError extends Error {
  constructor(readonly code: HostedTurnProofErrorCode, message: string) {
    super(message);
    this.name = 'HostedTurnProofError';
  }
}

export function hostedTurnBodySha256(body: Uint8Array): string {
  // Kept here so consumers cannot accidentally hash a decoded/re-serialized event.
  return createHash('sha256').update(body).digest('base64url');
}

function invalid(message: string): never {
  throw new HostedTurnProofError('invalid', message);
}

function decodeCanonical(value: string): Buffer {
  if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) invalid('non-canonical base64url field');
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) invalid('non-canonical base64url field');
  return decoded;
}

function parseObject(bytes: Buffer): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    return invalid('invalid JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('JSON value must be an object');
  return value as Record<string, unknown>;
}

function validKeyId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._~-]{1,128}$/.test(value);
}

function derivePublicKey(masterKey: Uint8Array, keyId: string): KeyObject {
  if (masterKey.byteLength < 32) invalid('master key must contain at least 32 bytes');
  const seed = createHmac('sha256', Buffer.from(masterKey))
    .update(HOSTED_TURN_PROOF_KDF_DOMAIN)
    .update(Buffer.from([0]))
    .update(keyId)
    .digest();
  try {
    const privateKey = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: 'der',
      type: 'pkcs8',
    });
    return createPublicKey(privateKey);
  } finally {
    seed.fill(0);
  }
}

function keyring(keys: readonly HostedTurnProofKey[]): Map<string, { publicKey: KeyObject; protectedPart: string }> {
  if (!Array.isArray(keys) || keys.length === 0) invalid('at least one verification key is required');
  const ring = new Map<string, { publicKey: KeyObject; protectedPart: string }>();
  for (const key of keys) {
    if (!key || !validKeyId(key.keyId)) invalid('invalid key id');
    if ((key.masterKey === undefined) === (key.publicKey === undefined)) {
      invalid('exactly one of masterKey or publicKey is required');
    }
    let publicKey: KeyObject;
    try {
      if (key.masterKey !== undefined) {
        publicKey = derivePublicKey(key.masterKey, key.keyId);
      } else {
        if (key.publicKey!.byteLength !== 32) invalid('Ed25519 public key must contain 32 bytes');
        publicKey = createPublicKey({
          key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key.publicKey!).toString('base64url') },
          format: 'jwk',
        });
      }
    } catch (error) {
      if (error instanceof HostedTurnProofError) throw error;
      invalid('invalid Ed25519 key');
    }
    if (ring.has(key.keyId)) invalid('duplicate key id');
    const protectedJson = JSON.stringify({ alg: HOSTED_TURN_PROOF_ALGORITHM, typ: HOSTED_TURN_PROOF_TYPE, kid: key.keyId });
    ring.set(key.keyId, { publicKey, protectedPart: Buffer.from(protectedJson).toString('base64url') });
  }
  return ring;
}

const REQUIRED_STRINGS = [
  'iss', 'aud', 'sub', 'tenantKey', 'appId', 'hostedBotId', 'ownerUnionId',
  'eventId', 'eventType', 'bodySha256', 'turnKey', 'turnGrantId', 'jti',
] as const;
const OPTIONAL_STRINGS = ['messageId', 'chatId', 'chatType', 'senderType'] as const;
const COUNTERS = ['hostedGeneration', 'hostedIncarnation', 'iat', 'exp'] as const;
const ALLOWED_CLAIMS = new Set<string>([
  'v', ...REQUIRED_STRINGS, ...OPTIONAL_STRINGS, ...COUNTERS,
]);

function parseClaims(bytes: Buffer): HostedTurnProofClaims {
  const value = parseObject(bytes);
  for (const key of Object.keys(value)) {
    if (!ALLOWED_CLAIMS.has(key)) invalid('undeclared claim');
  }
  if (value.v !== 1) invalid('unsupported proof version');
  for (const key of REQUIRED_STRINGS) {
    if (typeof value[key] !== 'string' || value[key] === '') invalid('missing required claim');
  }
  for (const key of OPTIONAL_STRINGS) {
    if (value[key] !== undefined && typeof value[key] !== 'string') invalid('malformed optional claim');
  }
  for (const key of COUNTERS) {
    const counter = value[key];
    if (typeof counter !== 'number' || !Number.isSafeInteger(counter) || counter <= 0) {
      invalid('malformed numeric claim');
    }
  }
  const bodyDigest = decodeCanonical(value.bodySha256 as string);
  const jti = decodeCanonical(value.jti as string);
  if (bodyDigest.byteLength !== 32 || jti.byteLength !== 16) invalid('malformed digest or nonce');
  const claims = value as unknown as HostedTurnProofClaims;
  if (claims.exp <= claims.iat) invalid('expiration must follow issuance');
  return claims;
}

export function inspectHostedTurnProof(token: string): { keyId: string; claims: HostedTurnProofClaims } {
  if (typeof token !== 'string' || Buffer.byteLength(token) > MAX_TOKEN_BYTES) invalid('malformed compact JWS');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => part === '')) invalid('malformed compact JWS');
  const headerBytes = decodeCanonical(parts[0]!);
  if (headerBytes.byteLength > MAX_HEADER_BYTES) invalid('protected header is too large');
  const header = parseObject(headerBytes);
  if (Object.keys(header).length !== 3
    || header.alg !== HOSTED_TURN_PROOF_ALGORITHM
    || header.typ !== HOSTED_TURN_PROOF_TYPE
    || !validKeyId(header.kid)) {
    invalid('unexpected protected header');
  }
  // The authenticated hosted delivery channel authenticates the platform. This
  // structural read is not a signature check; callers needing cryptographic
  // verification must use verifyHostedTurnProof with a configured keyring.
  const canonicalHeader = JSON.stringify({
    alg: HOSTED_TURN_PROOF_ALGORITHM,
    typ: HOSTED_TURN_PROOF_TYPE,
    kid: header.kid,
  });
  if (parts[0] !== Buffer.from(canonicalHeader).toString('base64url')) invalid('non-canonical protected header');
  const claims = parseClaims(decodeCanonical(parts[1]!));
  if (decodeCanonical(parts[2]!).byteLength !== 64) invalid('invalid Ed25519 signature length');
  return { keyId: header.kid, claims };
}

/** Exact machine-side form of the platform's hostedDigestFallback. */
export function hostedCredentialRequestDigest(
  claims: HostedTurnProofClaims,
  sessionId: string,
  turnId = '',
): string {
  const hash = createHash('sha256');
  hash.update('botmux/hosted-credential-request/v1');
  for (const value of [
    claims.turnKey,
    claims.bodySha256,
    claims.iss,
    claims.hostedBotId,
    claims.aud,
    claims.appId,
    claims.sub,
    sessionId,
    turnId,
  ]) {
    hash.update(`${Buffer.byteLength(value, 'utf8')}:${value}`);
  }
  return hash.digest('hex');
}

function matchString(expected: string | undefined, actual: string | undefined): boolean {
  return expected === undefined || expected === '' || expected === actual;
}

function matchCounter(expected: number | undefined, actual: number): boolean {
  return expected === undefined || expected === 0 || expected === actual;
}

function matchesBinding(claims: HostedTurnProofClaims, expected: HostedTurnProofBinding): boolean {
  return matchString(expected.platformId, claims.iss)
    && matchString(expected.machineId, claims.aud)
    && matchString(expected.subjectUnionId, claims.sub)
    && matchString(expected.tenantKey, claims.tenantKey)
    && matchString(expected.appId, claims.appId)
    && matchString(expected.hostedBotId, claims.hostedBotId)
    && matchString(expected.ownerUnionId, claims.ownerUnionId)
    && matchCounter(expected.hostedGeneration, claims.hostedGeneration)
    && matchCounter(expected.hostedIncarnation, claims.hostedIncarnation)
    && matchString(expected.eventId, claims.eventId)
    && matchString(expected.eventType, claims.eventType)
    && matchString(expected.messageId, claims.messageId)
    && matchString(expected.chatId, claims.chatId)
    && matchString(expected.chatType, claims.chatType)
    && matchString(expected.senderType, claims.senderType)
    && matchString(expected.bodySha256, claims.bodySha256)
    && matchString(expected.turnKey, claims.turnKey)
    && matchString(expected.turnGrantId, claims.turnGrantId);
}

/** Verify the exact MR5 compact-JWS wire format without ever including token material in errors. */
export function verifyHostedTurnProof(
  token: string,
  keys: readonly HostedTurnProofKey[],
  options: {
    now?: () => number;
    binding?: HostedTurnProofBinding;
    maxTtlSeconds?: number;
  } = {},
): HostedTurnProofClaims {
  if (typeof token !== 'string' || Buffer.byteLength(token) > MAX_TOKEN_BYTES) invalid('malformed compact JWS');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => part === '')) invalid('malformed compact JWS');
  const [protectedPart, payloadPart, signaturePart] = parts as [string, string, string];
  const headerBytes = decodeCanonical(protectedPart);
  if (headerBytes.byteLength > MAX_HEADER_BYTES) invalid('protected header is too large');
  const header = parseObject(headerBytes);
  if (Object.keys(header).length !== 3
    || header.alg !== HOSTED_TURN_PROOF_ALGORITHM
    || header.typ !== HOSTED_TURN_PROOF_TYPE
    || !validKeyId(header.kid)) {
    invalid('unexpected protected header');
  }
  const selected = keyring(keys).get(header.kid);
  if (!selected) throw new HostedTurnProofError('unknown_key', 'turn proof key is not configured');
  if (protectedPart !== selected.protectedPart) invalid('non-canonical protected header');
  const signature = decodeCanonical(signaturePart);
  if (signature.byteLength !== 64) invalid('invalid Ed25519 signature length');
  let signatureOK = false;
  try {
    signatureOK = verifySignature(null, Buffer.from(`${protectedPart}.${payloadPart}`), selected.publicKey, signature);
  } catch {
    invalid('Ed25519 verification failed');
  }
  if (!signatureOK) invalid('Ed25519 verification failed');
  const claims = parseClaims(decodeCanonical(payloadPart));
  const maxTtlSeconds = options.maxTtlSeconds ?? HOSTED_TURN_PROOF_MAX_TTL_SECONDS;
  if (!Number.isSafeInteger(maxTtlSeconds) || maxTtlSeconds <= 0) invalid('invalid maximum TTL');
  if (claims.exp - claims.iat > maxTtlSeconds) invalid('token lifetime exceeds maximum');
  const now = options.now?.() ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(now) || now < 0) invalid('invalid verification clock');
  if (claims.iat > now && claims.iat - now > HOSTED_TURN_PROOF_MAX_CLOCK_SKEW_SECONDS) {
    throw new HostedTurnProofError('not_yet_valid', 'turn proof issuance time is too far in the future');
  }
  if (claims.exp <= now) throw new HostedTurnProofError('expired', 'turn proof has expired');
  if (options.binding && !matchesBinding(claims, options.binding)) invalid('claims do not match expected binding');
  return claims;
}
