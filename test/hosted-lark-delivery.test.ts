import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EventDispatcher } from '@larksuiteoapi/node-sdk';
import { startHostedLarkConnection } from '../src/im/lark/transport/hosted-connection.js';
import {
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
  expect(thrown).toMatchObject({ statusCode: 401 });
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
