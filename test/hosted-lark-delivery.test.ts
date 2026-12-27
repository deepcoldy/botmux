import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventDispatcher } from '@larksuiteoapi/node-sdk';
import { startHostedLarkConnection } from '../src/im/lark/transport/hosted-connection.js';
import {
  HostedLarkDeliveryError,
  hostedCardResponse,
  parseHostedLarkEnvelope,
  verifyHostedLarkDelivery,
} from '../src/im/lark/hosted/hosted-delivery.js';
import {
  HOSTED_TEST_NOW,
  hostedTestEnvelope,
  hostedTestEvent,
  issueHostedTestDelivery,
  marshalHostedTestEnvelope,
} from './helpers/hosted-lark-delivery.js';

function validDelivery() {
  const eventBytes = hostedTestEvent();
  const envelope = hostedTestEnvelope(eventBytes);
  return { envelope, eventBytes, ...issueHostedTestDelivery({ envelope, eventBytes }) };
}

function expectAuthError(run: () => unknown): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(HostedLarkDeliveryError);
  expect(thrown).toMatchObject({ statusCode: 401 });
}

function expectBadEnvelopeError(run: () => unknown): void {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(HostedLarkDeliveryError);
  expect(thrown).toMatchObject({
    statusCode: 400,
    message: 'invalid_hosted_envelope',
  });
}

describe('hosted delivery wire verification', () => {
  it('preserves and verifies exact event whitespace, Unicode, and HTML bytes', () => {
    const fixture = validDelivery();
    const parsed = verifyHostedLarkDelivery({
      token: fixture.token,
      identityKey: fixture.identity.publicKey,
      expectedMachineId: fixture.envelope.machineId,
      expectedPlatformId: fixture.envelope.platformId,
      body: fixture.body,
      now: HOSTED_TEST_NOW,
    });
    expect(parsed.eventBytes.equals(fixture.eventBytes)).toBe(true);
    expect(parsed.envelope.event).toEqual(fixture.envelope.event);
    expect(fixture.body.includes(fixture.eventBytes)).toBe(true);
  });

  it('rejects a modified signature and any outer-body byte change', () => {
    const fixture = validDelivery();
    const [header, claims, signature] = fixture.token.split('.');
    const badSignature = `${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    expectAuthError(() => verifyHostedLarkDelivery({
      token: `${header}.${claims}.${badSignature}`,
      identityKey: fixture.identity.publicKey,
      expectedMachineId: fixture.envelope.machineId,
      body: fixture.body,
      now: HOSTED_TEST_NOW,
    }));

    const changedBody = Buffer.concat([Buffer.from(' '), fixture.body]);
    expectAuthError(() => verifyHostedLarkDelivery({
      token: fixture.token,
      identityKey: fixture.identity.publicKey,
      expectedMachineId: fixture.envelope.machineId,
      body: changedBody,
      now: HOSTED_TEST_NOW,
    }));
  });

  it('rejects event-byte tampering even when the outer request digest is re-signed', () => {
    const fixture = validDelivery();
    const changedEvent = Buffer.from(fixture.eventBytes.toString('utf8').replace('<synthetic>', '<changed>'));
    const changedBody = marshalHostedTestEnvelope(fixture.envelope, changedEvent);
    const changed = issueHostedTestDelivery({
      identity: fixture.identity,
      envelope: fixture.envelope,
      body: changedBody,
    });
    expectAuthError(() => verifyHostedLarkDelivery({
      token: changed.token,
      identityKey: fixture.identity.publicKey,
      expectedMachineId: fixture.envelope.machineId,
      body: changed.body,
      now: HOSTED_TEST_NOW,
    }));
  });

  it.each([
    { name: 'expired', claims: { iat: Math.floor(HOSTED_TEST_NOW.getTime() / 1000) - 61, exp: Math.floor(HOSTED_TEST_NOW.getTime() / 1000) - 1 } },
    { name: 'future issued-at beyond skew', claims: { iat: Math.floor(HOSTED_TEST_NOW.getTime() / 1000) + 6, exp: Math.floor(HOSTED_TEST_NOW.getTime() / 1000) + 66 } },
    { name: 'wrong audience', claims: { aud: 'machine_other' } },
    { name: 'excessive ttl', claims: { iat: Math.floor(HOSTED_TEST_NOW.getTime() / 1000), exp: Math.floor(HOSTED_TEST_NOW.getTime() / 1000) + 61 } },
  ])('rejects $name assertions', ({ claims }) => {
    const fixture = validDelivery();
    const changed = issueHostedTestDelivery({
      identity: fixture.identity,
      envelope: fixture.envelope,
      body: fixture.body,
      claims,
    });
    expectAuthError(() => verifyHostedLarkDelivery({
      token: changed.token,
      identityKey: fixture.identity.publicKey,
      expectedMachineId: fixture.envelope.machineId,
      body: fixture.body,
      now: HOSTED_TEST_NOW,
    }));
  });

  it('rejects a missing identity key and a mismatched key id', () => {
    const fixture = validDelivery();
    expectAuthError(() => verifyHostedLarkDelivery({
      token: fixture.token,
      identityKey: '',
      expectedMachineId: fixture.envelope.machineId,
      body: fixture.body,
      now: HOSTED_TEST_NOW,
    }));
    const wrongKid = issueHostedTestDelivery({
      identity: fixture.identity,
      envelope: fixture.envelope,
      body: fixture.body,
      header: { kid: 'wrong-key-id' },
    });
    expectAuthError(() => verifyHostedLarkDelivery({
      token: wrongKid.token,
      identityKey: fixture.identity.publicKey,
      expectedMachineId: fixture.envelope.machineId,
      body: fixture.body,
      now: HOSTED_TEST_NOW,
    }));
  });

  it('enforces ordinary and card deadline shapes', () => {
    const eventBytes = hostedTestEvent();
    const ordinary = hostedTestEnvelope(eventBytes, { deadlineAt: HOSTED_TEST_NOW.getTime() + 1000 });
    const ordinaryBody = marshalHostedTestEnvelope(ordinary, eventBytes);
    expect(() => parseHostedLarkEnvelope(ordinaryBody)).toThrow();

    const card = hostedTestEnvelope(eventBytes, {
      eventType: 'card.action.trigger',
      deadlineAt: HOSTED_TEST_NOW.getTime() - 100,
    });
    const cardBody = marshalHostedTestEnvelope(card, eventBytes);
    expect(() => parseHostedLarkEnvelope(cardBody)).toThrow();
  });

  it('rejects 30,000-level nested JSON with HostedLarkDeliveryError(400) instead of RangeError', () => {
    const deepArray = `${'['.repeat(30_000)}${']'.repeat(30_000)}`;
    const deepEventBytes = Buffer.from(`{"payload":${deepArray}}`);
    const baseEnvelope = hostedTestEnvelope(Buffer.from('{}'));
    baseEnvelope.bodySha256 = createHash('sha256').update(deepEventBytes).digest('base64url');
    const deepEnvelopeBody = marshalHostedTestEnvelope(baseEnvelope, deepEventBytes);

    expectBadEnvelopeError(() => parseHostedLarkEnvelope(deepEnvelopeBody));

    const minimalDeepBody = Buffer.from(`{"a":${deepArray}}`);
    expectBadEnvelopeError(() => parseHostedLarkEnvelope(minimalDeepBody));

    const deepObject = `${'{"a":'.repeat(30_000)}1${'}'.repeat(30_000)}`;
    expectBadEnvelopeError(() => parseHostedLarkEnvelope(Buffer.from(deepObject)));
  });

  it('accepts nesting up to the safe depth bound and rejects one level deeper', () => {
    // Total depth 128: outer envelope object (1) + event object (2) + 126 nested arrays.
    const nested126 = `${'['.repeat(126)}1${']'.repeat(126)}`;
    const okEventBytes = Buffer.from(`{"nested":${nested126}}`);
    const okEnvelope = hostedTestEnvelope(okEventBytes);
    const okSigned = issueHostedTestDelivery({ envelope: okEnvelope, eventBytes: okEventBytes });

    const verified = verifyHostedLarkDelivery({
      token: okSigned.token,
      identityKey: okSigned.identity.publicKey,
      expectedMachineId: okEnvelope.machineId,
      expectedPlatformId: okEnvelope.platformId,
      body: okSigned.body,
      now: HOSTED_TEST_NOW,
    });
    expect(verified.eventBytes.equals(okEventBytes)).toBe(true);

    // Total depth 129: outer envelope object (1) + event object (2) + 127 nested arrays.
    const nested127 = `${'['.repeat(127)}1${']'.repeat(127)}`;
    const tooDeepEventBytes = Buffer.from(`{"nested":${nested127}}`);
    const tooDeepEnvelope = hostedTestEnvelope(Buffer.from('{}'));
    tooDeepEnvelope.bodySha256 = createHash('sha256').update(tooDeepEventBytes).digest('base64url');
    const tooDeepBody = marshalHostedTestEnvelope(tooDeepEnvelope, tooDeepEventBytes);
    expectBadEnvelopeError(() => parseHostedLarkEnvelope(tooDeepBody));
  });

  it('rejects duplicate top-level keys including Unicode-escaped aliases while allowing non-duplicate extension fields', () => {
    const fixture = validDelivery();
    const raw = fixture.body.toString('utf8');
    const withoutClose = raw.slice(0, -1);

    const dupEvent = Buffer.from(`${withoutClose},"event":{"smuggled":true}}`);
    expectBadEnvelopeError(() => parseHostedLarkEnvelope(dupEvent));

    const escapedDupEvent = Buffer.from(`${withoutClose},"\\u0065vent":{"smuggled":true}}`);
    expectBadEnvelopeError(() => parseHostedLarkEnvelope(escapedDupEvent));

    const dupAppId = Buffer.from(`${withoutClose},"appId":"cli_other"}`);
    expectBadEnvelopeError(() => parseHostedLarkEnvelope(dupAppId));

    const dupExt = Buffer.from(`${withoutClose},"futureExt":1,"futureExt":2}`);
    expectBadEnvelopeError(() => parseHostedLarkEnvelope(dupExt));

    const dupSigned = issueHostedTestDelivery({
      identity: fixture.identity,
      envelope: fixture.envelope,
      body: dupEvent,
    });
    expectBadEnvelopeError(() => verifyHostedLarkDelivery({
      token: dupSigned.token,
      identityKey: fixture.identity.publicKey,
      expectedMachineId: fixture.envelope.machineId,
      body: dupEvent,
      now: HOSTED_TEST_NOW,
    }));

    const withValidExt = Buffer.from(`${withoutClose},"futureExt":{"flag":true,"count":-3.5e+2,"empty":[]}}`);
    const extSigned = issueHostedTestDelivery({
      identity: fixture.identity,
      envelope: fixture.envelope,
      body: withValidExt,
    });
    const parsedExt = verifyHostedLarkDelivery({
      token: extSigned.token,
      identityKey: fixture.identity.publicKey,
      expectedMachineId: fixture.envelope.machineId,
      body: withValidExt,
      now: HOSTED_TEST_NOW,
    });
    expect(parsedExt.eventBytes.equals(fixture.eventBytes)).toBe(true);
    expect(parsedExt.envelope.event).toEqual(fixture.envelope.event);
  });

  it.each([
    ['truncated trailing backslash', '{"requestId":"abc\\'],
    ['truncated unicode escape at EOF', '{"requestId":"abc\\u12'],
    ['short unicode escape before closing quote', '{"requestId":"abc\\u12","event":{}}'],
    ['non-hex unicode escape', '{"requestId":"abc\\u12zz","event":{}}'],
    ['invalid escape sequence', '{"requestId":"abc\\x","event":{}}'],
    ['unescaped control byte inside string', '{"requestId":"abc\n","event":{}}'],
    ['mismatched container bracket', '{"a":[1,2},"event":{}}'],
    ['trailing comma in array', '{"a":[1,],"event":{}}'],
    ['trailing garbage after top-level object', '{"event":{}} trailing'],
  ])('safely rejects %s with HostedLarkDeliveryError(400)', (_label, raw) => {
    expectBadEnvelopeError(() => parseHostedLarkEnvelope(Buffer.from(raw, 'utf8')));
  });

  it('handles all valid JSON escape sequences, scalars, and empty containers inside event payloads', () => {
    const richEventBytes = Buffer.from(
      ' \n{"escaped":"\\"\\\\\\/\\b\\f\\n\\r\\t\\u003c\\u4e2d\\u6587","nums":[0,-42,3.14,1e5,2E-3],"bools":[true,false,null],"emptyObj":{},"emptyArr":[]} ',
    );
    const envelope = hostedTestEnvelope(richEventBytes);
    const signed = issueHostedTestDelivery({ envelope, eventBytes: richEventBytes });

    const verified = verifyHostedLarkDelivery({
      token: signed.token,
      identityKey: signed.identity.publicKey,
      expectedMachineId: envelope.machineId,
      expectedPlatformId: envelope.platformId,
      body: signed.body,
      now: HOSTED_TEST_NOW,
    });
    expect(verified.eventBytes.equals(richEventBytes)).toBe(true);
    expect(verified.envelope.event).toEqual(JSON.parse(richEventBytes.toString('utf8')));
  });
});

describe('hosted connection close fencing', () => {
  it('does not dispatch after close while a credential snapshot is pending', async () => {
    const fixture = validDelivery();
    let calls = 0;
    const eventDispatcher = new EventDispatcher({}).register({
      'im.message.receive_v1': () => { calls += 1; },
    });
    let finishCredential!: (value: {
      hbt: string; hostedBotId: string; generation: number; incarnation: number;
    }) => void;
    const connection = startHostedLarkConnection({
      appId: fixture.envelope.appId,
      platformUrl: 'https://platform.test',
      eventDispatcher,
      hostedBotId: fixture.envelope.hostedBotId,
      credentialProvider: () => new Promise(resolve => { finishCredential = resolve; }),
    });
    const pending = connection.deliver(parseHostedLarkEnvelope(fixture.body));
    await Promise.resolve();
    connection.close();
    finishCredential({
      hbt: 'hosted-test-credential',
      hostedBotId: fixture.envelope.hostedBotId,
      generation: fixture.envelope.generation,
      incarnation: fixture.envelope.incarnation,
    });
    expect((await pending).status).toBe('retry');
    expect(calls).toBe(0);
  });
});

describe('hosted card response shape', () => {
  it('always keeps an empty object instead of null, undefined, arrays, or scalars', () => {
    expect(hostedCardResponse(undefined)).toEqual({});
    expect(hostedCardResponse(null)).toEqual({});
    expect(hostedCardResponse([])).toEqual({});
    expect(hostedCardResponse('')).toEqual({});
    expect(hostedCardResponse({})).toEqual({});
    const response = { toast: { type: 'info', content: 'ok' } };
    expect(hostedCardResponse(response)).toBe(response);
  });
});

// 源码结构护栏(K4)：hosted 生产文件的开源术语边界只能由机器扫描逐文件保证。
describe('hosted public-source terminology boundary', () => {
  it('keeps hosted production files free of private provider terms and deployment hosts', () => {
    const files = [
      ...readdirSync('src/im/lark/hosted').map(name => join('src/im/lark/hosted', name)),
      'src/im/lark/transport/hosted-connection.ts',
      'src/dashboard/hosted-lark-route.ts',
      'src/platform/hosted-lark-identity.ts',
    ].filter(name => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(0);
    const privateTerms = new RegExp(String.raw`\b(?:${['byte', 'dance'].join('')}|byted|tsp|zti|psm|tce|consul)\b`, 'i');
    const privateHosts = new RegExp(String.raw`\b(?:[a-z0-9-]+\.)+(?:${['byte', 'dance'].join('')}\.net|byted\.org)\b`, 'i');
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(privateTerms);
      expect(source, file).not.toMatch(privateHosts);
    }
  });
});
