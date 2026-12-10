import { Buffer } from 'node:buffer';
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const hostedTurnGolden = JSON.parse(readFileSync(
  new URL('../fixtures/hosted-turn-proof-golden.json', import.meta.url), 'utf8',
)) as {
  keyId: string;
  publicKeyBase64: string;
  ed25519SeedBase64: string;
  protectedHeaderJson: string;
  payloadJson: string;
  token: string;
  iat: number;
};

export function issueHostedTurnProofForTest(overrides: Record<string, unknown> = {}): string {
  const claims = { ...JSON.parse(hostedTurnGolden.payloadJson) as Record<string, unknown>, ...overrides };
  const protectedPart = Buffer.from(hostedTurnGolden.protectedHeaderJson).toString('base64url');
  const payloadPart = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from('302e020100300506032b657004220420', 'hex'),
      Buffer.from(hostedTurnGolden.ed25519SeedBase64, 'base64'),
    ]),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = sign(null, Buffer.from(`${protectedPart}.${payloadPart}`), privateKey);
  return `${protectedPart}.${payloadPart}.${signature.toString('base64url')}`;
}
