import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import type { HostedLarkDeliveryClaims, HostedLarkEnvelope } from '../src/im/lark/hosted/hosted-delivery.js';

export interface HostedTestIdentity {
  privateKey: KeyObject;
  publicKey: string;
  keyId: string;
}

export function hostedTestIdentity(seed = Buffer.alloc(32, 0x2b)): HostedTestIdentity {
  const domainSeed = createHash('sha256')
    .update(Buffer.concat([Buffer.from('botmux/hosted-delivery/v1/ed25519\0'), seed]))
    .digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), domainSeed]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicBytes = Buffer.from(publicDer).subarray(-32);
  return {
    privateKey,
    publicKey: publicBytes.toString('base64url'),
    keyId: createHash('sha256').update(publicBytes).digest().subarray(0, 12).toString('base64url'),
  };
}

export const HOSTED_TEST_NOW = new Date('2026-12-09T12:00:00.000Z');

export function hostedTestEvent(messageId = 'om_hosted_test', eventId = 'evt_hosted_test'): Buffer {
  return Buffer.from(` \n\t{\n  "schema": "2.0",\n  "header": {"event_id":${JSON.stringify(eventId)},"event_type":"im.message.receive_v1","app_id":"cli_hosted_test"},\n  "event": {"message":{"message_id":${JSON.stringify(messageId)},"content":"<synthetic>& 合成"}}\n}\n\t `);
}

export function hostedTestEnvelope(eventBytes: Buffer, overrides: Partial<HostedLarkEnvelope> = {}): HostedLarkEnvelope {
  return {
    v: 1,
    requestId: 'delivery_hosted_test',
    hostedBotId: 'hb_hosted_test',
    platformId: 'platform_hosted_test',
    machineId: 'machine_hosted_test',
    appId: 'cli_hosted_test',
    generation: 7,
    incarnation: 3,
    leaseEpoch: 11,
    eventId: 'evt_hosted_test',
    messageId: 'om_hosted_test',
    eventType: 'im.message.receive_v1',
    receivedAt: HOSTED_TEST_NOW.getTime() - 100,
    deadlineAt: 0,
    bodySha256: createHash('sha256').update(eventBytes).digest('base64url'),
    event: JSON.parse(eventBytes.toString('utf8')) as Record<string, unknown>,
    ...overrides,
  };
}

/** Mirror the platform's custom outer encoder: event bytes are never compacted or HTML-escaped. */
export function marshalHostedTestEnvelope(envelope: HostedLarkEnvelope, eventBytes = Buffer.from(JSON.stringify(envelope.event))): Buffer {
  const fields: Array<readonly [string, string | number | undefined]> = [
    ['v', envelope.v],
    ['requestId', envelope.requestId],
    ['hostedBotId', envelope.hostedBotId],
    ['platformId', envelope.platformId],
    ['machineId', envelope.machineId],
    ['appId', envelope.appId],
    ['generation', envelope.generation],
    ['incarnation', envelope.incarnation],
    ['leaseEpoch', envelope.leaseEpoch],
    ['eventId', envelope.eventId],
    ['messageId', envelope.messageId],
    ['eventType', envelope.eventType],
    ['receivedAt', envelope.receivedAt],
    ['deadlineAt', envelope.deadlineAt],
    ['bodySha256', envelope.bodySha256],
    ['turnProof', envelope.turnProof],
    ['turnGrantId', envelope.turnGrantId],
  ];
  const encoded = fields
    .filter((field): field is readonly [string, string | number] => field[1] !== undefined)
    .map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`);
  encoded.push(`"event":${eventBytes.toString('utf8')}`);
  return Buffer.from(`{${encoded.join(',')}}`);
}

export function issueHostedTestDelivery(input: {
  identity?: HostedTestIdentity;
  envelope: HostedLarkEnvelope;
  body?: Buffer;
  eventBytes?: Buffer;
  now?: Date;
  claims?: Partial<HostedLarkDeliveryClaims>;
  header?: Record<string, unknown>;
}): { token: string; body: Buffer; identity: HostedTestIdentity } {
  const identity = input.identity ?? hostedTestIdentity();
  const body = input.body ?? marshalHostedTestEnvelope(input.envelope, input.eventBytes);
  const now = input.now ?? HOSTED_TEST_NOW;
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const claims: HostedLarkDeliveryClaims = {
    v: input.envelope.v,
    iss: input.envelope.platformId,
    aud: input.envelope.machineId,
    hostedBotId: input.envelope.hostedBotId,
    appId: input.envelope.appId,
    generation: input.envelope.generation,
    incarnation: input.envelope.incarnation,
    leaseEpoch: input.envelope.leaseEpoch,
    requestId: input.envelope.requestId,
    eventId: input.envelope.eventId,
    eventSha256: input.envelope.bodySha256,
    requestSha256: createHash('sha256').update(body).digest('base64url'),
    deadlineAt: input.envelope.deadlineAt,
    iat: nowSeconds,
    exp: Math.min(nowSeconds + 60, Math.floor((input.envelope.deadlineAt || now.getTime() + 60_000) / 1000)),
    ...input.claims,
  };
  const header = {
    alg: 'EdDSA',
    typ: 'botmux-hosted-delivery+jwt',
    kid: identity.keyId,
    ...input.header,
  };
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString('base64url');
  const encodedClaims = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const signingInput = `${encodedHeader}.${encodedClaims}`;
  const signature = sign(null, Buffer.from(signingInput), identity.privateKey).toString('base64url');
  return { token: `${signingInput}.${signature}`, body, identity };
}
