import { Buffer } from 'node:buffer';
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HOSTED_TURN_PROOF_KDF_DOMAIN,
  HostedTurnProofError,
  hostedCredentialRequestDigest,
  hostedTurnBodySha256,
  inspectHostedTurnProof,
  verifyHostedTurnProof,
  type HostedTurnProofKey,
} from '../src/im/lark/hosted/turn-proof.js';

const golden = JSON.parse(readFileSync(new URL('./fixtures/hosted-turn-proof-golden.json', import.meta.url), 'utf8')) as {
  kdfDomain: string;
  masterKeyBase64: string;
  keyId: string;
  ed25519SeedBase64: string;
  publicKeyBase64: string;
  iat: number;
  bodyBase64: string;
  bodySha256: string;
  protectedHeaderJson: string;
  payloadJson: string;
  token: string;
};
const claims = JSON.parse(golden.payloadJson) as Record<string, unknown>;
const masterKey: HostedTurnProofKey = {
  keyId: golden.keyId,
  masterKey: Buffer.from(golden.masterKeyBase64, 'base64'),
};
const publicKey: HostedTurnProofKey = {
  keyId: golden.keyId,
  publicKey: Buffer.from(golden.publicKeyBase64, 'base64'),
};
const atIssuance = () => golden.iat + 1;

function failure(token: string, key: HostedTurnProofKey = masterKey): HostedTurnProofError {
  try {
    verifyHostedTurnProof(token, [key], { now: atIssuance });
  } catch (error) {
    expect(error).toBeInstanceOf(HostedTurnProofError);
    return error as HostedTurnProofError;
  }
  throw new Error('invalid proof unexpectedly verified');
}

function resign(payload: Record<string, unknown>): string {
  const protectedPart = Buffer.from(golden.protectedHeaderJson).toString('base64url');
  const payloadPart = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.from(golden.ed25519SeedBase64, 'base64'),
    ]),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = sign(null, Buffer.from(`${protectedPart}.${payloadPart}`), privateKey);
  return `${protectedPart}.${payloadPart}.${signature.toString('base64url')}`;
}

describe('hosted turn proof MR5 interoperability', () => {
  it('verifies the public synthetic Go golden vector with both master-derived and raw public keys', () => {
    expect(golden.kdfDomain).toBe(HOSTED_TURN_PROOF_KDF_DOMAIN);
    expect(hostedTurnBodySha256(Buffer.from(golden.bodyBase64, 'base64'))).toBe(golden.bodySha256);
    expect(verifyHostedTurnProof(golden.token, [masterKey], { now: atIssuance })).toEqual(claims);
    expect(verifyHostedTurnProof(golden.token, [publicKey], {
      now: atIssuance,
      binding: {
        platformId: claims.iss as string,
        machineId: claims.aud as string,
        appId: 'cli_example',
        hostedGeneration: 42,
        hostedIncarnation: 7,
        turnGrantId: 'grant-2026-0001',
      },
    })).toEqual(claims);
    expect(claims).not.toHaveProperty('sessionId');
    expect(claims).not.toHaveProperty('turnId');
    expect(inspectHostedTurnProof(golden.token)).toEqual({ keyId: golden.keyId, claims });
    expect(hostedCredentialRequestDigest(inspectHostedTurnProof(golden.token).claims, 'session-m4', 'om_turn_m4'))
      .toBe('f9090bf914e03aa1a3449ba1d33ab739f68280931f0a49fdc38f6bbfa5aa3d55');
  });

  it('fails closed on modification, expiry, wrong bindings and unknown keys', () => {
    const parts = golden.token.split('.');
    const signature = parts[2]!;
    const modified = `${parts[0]}.${parts[1]}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    expect(failure(modified).code).toBe('invalid');
    expect(failure(golden.token, { keyId: 'other', publicKey: publicKey.publicKey }).code).toBe('unknown_key');
    expect(() => verifyHostedTurnProof(golden.token, [masterKey], { now: () => golden.iat + 60 }))
      .toThrowError(expect.objectContaining({ code: 'expired' }));
    expect(() => verifyHostedTurnProof(golden.token, [masterKey], {
      now: atIssuance,
      binding: { machineId: 'another-machine' },
    })).toThrowError(expect.objectContaining({ code: 'invalid' }));
  });

  it.each(['sessionId', 'turnId'])('rejects a correctly signed proof that adds forbidden %s', field => {
    expect(failure(resign({ ...claims, [field]: 'not-in-the-source-proof' })).code).toBe('invalid');
  });

  it('does not put token or grant material into verification errors', () => {
    const parts = golden.token.split('.');
    const signature = parts[2]!;
    const modified = `${parts[0]}.${parts[1]}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    const error = failure(modified);
    expect(error.message).not.toContain(golden.token);
    expect(error.message).not.toContain(claims.turnGrantId as string);
  });
});
