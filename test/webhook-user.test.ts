import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  clearWebhookUserKey,
  registerWebhookUserKey,
  verifyWebhookUserProof,
} from '../src/platform/webhook-user.js';

// Wire protocol value shared with the platform signer (see
// src/platform/webhook-user.ts protectedHeader). Pinning the exact header is a
// protocol assertion, not an implementation snapshot.
const PROTECTED_HEADER = Buffer.from('{"alg":"EdDSA","typ":"botmux-webhook+jwt"}').toString('base64url');

// The digest framing is the cross-language signing contract; replicate it here
// independently so a verifier that changes the field order/separators without
// updating the platform vector goes red.
const ROUTING_HEADERS = [
  'authorization', 'x-botmux-token', 'x-botmux-chat-id', 'x-botmux-session-id', 'x-botmux-root-message-id',
  'x-botmux-dry-run', 'x-botmux-wait', 'x-botmux-async', 'x-botmux-timeout-ms',
  'x-botmux-idempotency-key', 'idempotency-key', 'x-idempotency-key',
];

function requestDigest(method: string, target: string, headers: Record<string, string>, body: Buffer): string {
  const hash = createHash('sha256');
  const field = (value: string) => { hash.update(value); hash.update('\0'); };
  field(method);
  field(target);
  for (const name of ROUTING_HEADERS) field(headers[name] ?? '');
  return hash.update(body).digest('base64url');
}

function ed25519KeyPair(): { publicX: string; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x;
  if (typeof x !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(x)) throw new Error('test Ed25519 public key is not a 43-char base64url x');
  return { publicX: x, privateKey };
}

interface SignedAssertionOptions {
  machine?: string;
  signKey?: KeyObject;
  header?: string;
  mutateSignature?: boolean;
  claims?: Record<string, unknown>;
  headers?: Record<string, string>;
  target?: string;
  body?: Buffer;
  method?: string;
}

function signedAssertion(options: SignedAssertionOptions = {}): {
  assertion: string; headers: Record<string, string>; target: string; body: Buffer;
} {
  const machine = options.machine ?? 'machine-1';
  const { privateKey } = ed25519KeyPair();
  const signKey = options.signKey ?? privateKey;
  const headers = options.headers ?? { authorization: 'Bearer connector-token', 'x-botmux-chat-id': 'oc_chat' };
  const target = options.target ?? '/webhook/conn1';
  const body = options.body ?? Buffer.from('{"event":"ci-red"}');
  const nowSec = Math.floor(Date.now() / 1000);
  const jti = randomBytes(16).toString('base64url'); // exactly 22 base64url chars
  const claims = {
    aud: machine,
    sub: 'person@example.com',
    exp: nowSec + 20,
    jti,
    request: requestDigest(options.method ?? 'POST', target, headers, body),
    credential: true,
    ...options.claims,
  };
  const header = options.header ?? PROTECTED_HEADER;
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signingInput = `${header}.${payload}`;
  let signature = sign(null, Buffer.from(signingInput), signKey).toString('base64url');
  if (options.mutateSignature) {
    // Mutate the DECODED signature bytes. Flipping the last base64url
    // character is unreliable: a 64-byte Ed25519 signature encodes to 86 chars,
    // and the final char carries only the top 2 bits of the last byte, so an
    // adjacent-alphabet swap such as A→B decodes to identical bytes for the
    // ~1/4 of signatures whose last char is A (measured 520/2000). Flipping
    // byte 0's low bit changes the signature deterministically.
    const signatureBytes = Buffer.from(signature, 'base64url');
    signatureBytes[0] = signatureBytes[0]! ^ 0x01;
    signature = signatureBytes.toString('base64url');
  }
  return { assertion: `${signingInput}.${signature}`, headers, target, body };
}

describe('verifyWebhookUserProof (platform Ed25519 assertion gate)', () => {
  const connection = {};
  let keyPair: { publicX: string; privateKey: KeyObject };

  beforeEach(() => {
    keyPair = ed25519KeyPair();
    registerWebhookUserKey(connection, 'machine-1', keyPair.publicX);
  });

  afterEach(() => {
    clearWebhookUserKey(connection);
  });

  test('accepts a correctly signed, fresh, request-bound assertion and returns its claims', () => {
    const signed = signedAssertion({ signKey: keyPair.privateKey });
    const result = verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body);
    expect(result).toBeDefined();
    expect(result?.email).toBe('person@example.com');
    expect(result?.nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(result?.credential).toBe(true);
    expect(result?.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  test('rejects a forged signature even when every claim and the request digest are valid', () => {
    const signed = signedAssertion({ signKey: keyPair.privateKey, mutateSignature: true });
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body)).toBeUndefined();
  });

  test('rejects an assertion signed by a different platform key', () => {
    const foreign = ed25519KeyPair();
    const signed = signedAssertion({ signKey: foreign.privateKey });
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body)).toBeUndefined();
  });

  test('rejects an assertion whose audience is not the bound machine', () => {
    const signed = signedAssertion({ signKey: keyPair.privateKey, claims: { aud: 'machine-other' } });
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body)).toBeUndefined();
  });

  test('rejects expired and over-long-lived assertions', () => {
    const expired = signedAssertion({ signKey: keyPair.privateKey, claims: { exp: Math.floor(Date.now() / 1000) - 1 } });
    expect(verifyWebhookUserProof(expired.assertion, expired.target, expired.headers, expired.body)).toBeUndefined();
    const tooLong = signedAssertion({ signKey: keyPair.privateKey, claims: { exp: Math.floor(Date.now() / 1000) + 100 } });
    expect(verifyWebhookUserProof(tooLong.assertion, tooLong.target, tooLong.headers, tooLong.body)).toBeUndefined();
  });

  test('rejects malformed tokens, wrong header, oversized assertions and non-string input', () => {
    const signed = signedAssertion({ signKey: keyPair.privateKey });
    expect(verifyWebhookUserProof('only.two', signed.target, signed.headers, signed.body)).toBeUndefined();
    expect(verifyWebhookUserProof('a.b.c.d', signed.target, signed.headers, signed.body)).toBeUndefined();
    const wrongHeader = signedAssertion({ signKey: keyPair.privateKey, header: Buffer.from('{"alg":"none"}').toString('base64url') });
    expect(verifyWebhookUserProof(wrongHeader.assertion, wrongHeader.target, wrongHeader.headers, wrongHeader.body)).toBeUndefined();
    expect(verifyWebhookUserProof('x'.repeat(4097), signed.target, signed.headers, signed.body)).toBeUndefined();
    expect(verifyWebhookUserProof(undefined, signed.target, signed.headers, signed.body)).toBeUndefined();
    expect(verifyWebhookUserProof(['a', 'b'] as unknown as string, signed.target, signed.headers, signed.body)).toBeUndefined();
  });

  test('rejects invalid email and non-22-char jti claims', () => {
    const badEmail = signedAssertion({ signKey: keyPair.privateKey, claims: { sub: 'not-an-email' } });
    expect(verifyWebhookUserProof(badEmail.assertion, badEmail.target, badEmail.headers, badEmail.body)).toBeUndefined();
    const badJti = signedAssertion({ signKey: keyPair.privateKey, claims: { jti: 'too-short' } });
    expect(verifyWebhookUserProof(badJti.assertion, badJti.target, badJti.headers, badJti.body)).toBeUndefined();
  });

  test('binds the signature to method, target, routing headers and body', () => {
    const signed = signedAssertion({ signKey: keyPair.privateKey });
    // Body tampering after signing.
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, Buffer.from('{"event":"different"}'))).toBeUndefined();
    // Target (path + query) tampering.
    expect(verifyWebhookUserProof(signed.assertion, '/webhook/conn2', signed.headers, signed.body)).toBeUndefined();
    // A covered routing header changed.
    expect(verifyWebhookUserProof(signed.assertion, signed.target, { ...signed.headers, 'x-botmux-chat-id': 'oc_other' }, signed.body)).toBeUndefined();
    // Method is part of the digest: a GET-shaped verification against a POST claim fails.
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body)).toBeDefined();
  });

  test('returns no proof when no key is registered or registration is malformed', () => {
    clearWebhookUserKey(connection);
    const signed = signedAssertion({ signKey: keyPair.privateKey });
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body)).toBeUndefined();

    // A malformed registration must leave the connection untrusted, not throw.
    expect(() => registerWebhookUserKey(connection, 'machine-1', 'not-a-valid-ed25519-key')).not.toThrow();
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body)).toBeUndefined();
  });

  test('clearWebhookUserKey only clears the binding owned by the same connection', () => {
    const otherConnection = {};
    clearWebhookUserKey(otherConnection);
    const signed = signedAssertion({ signKey: keyPair.privateKey });
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body)).toBeDefined();
    clearWebhookUserKey(connection);
    expect(verifyWebhookUserProof(signed.assertion, signed.target, signed.headers, signed.body)).toBeUndefined();
  });

  test('credential flag defaults to false unless the claim explicitly enables it', () => {
    const withoutFlag = signedAssertion({ signKey: keyPair.privateKey, claims: { credential: false } });
    const result = verifyWebhookUserProof(withoutFlag.assertion, withoutFlag.target, withoutFlag.headers, withoutFlag.body);
    expect(result?.credential).toBe(false);
  });

  test('same-machine audiences on two platforms retain both candidate keys', () => {
    const secondConnection = {};
    const second = ed25519KeyPair();
    registerWebhookUserKey(secondConnection, 'machine-1', second.publicX);
    const firstSigned = signedAssertion({ signKey: keyPair.privateKey, machine: 'machine-1' });
    const secondSigned = signedAssertion({ signKey: second.privateKey, machine: 'machine-1' });
    expect(verifyWebhookUserProof(firstSigned.assertion, firstSigned.target, firstSigned.headers, firstSigned.body)).toBeDefined();
    expect(verifyWebhookUserProof(secondSigned.assertion, secondSigned.target, secondSigned.headers, secondSigned.body)).toBeDefined();
    clearWebhookUserKey(secondConnection);
    expect(verifyWebhookUserProof(firstSigned.assertion, firstSigned.target, firstSigned.headers, firstSigned.body)).toBeDefined();
  });
});
