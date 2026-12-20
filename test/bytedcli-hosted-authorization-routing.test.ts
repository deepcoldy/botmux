import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { platformCardOutcome, requestBrokerActorAuthorization } from '../src/core/dashboard-ipc-server.js';
import { hostedTurnProvenance } from '../src/core/hosted-turn-provenance.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import { __resetProviderAuthForTest } from '../src/core/provider-auth-request.js';
import { __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import { clearPlatformBinding, setPrimaryPlatformBinding, upsertPlatformBinding, writePlatformBinding } from '../src/platform/binding.js';
import * as botRegistry from '../src/bot-registry.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as larkClient from '../src/im/lark/client.js';
import * as credentialRequestClient from '../src/platform/credential-request-client.js';
import { hostedTurnGolden } from './helpers/hosted-turn-proof.js';

const PRIMARY = 'https://primary.example.test';
const HOSTED = 'https://hosted.example.test';
const OTHER = 'https://other.example.test';
const APP = 'cli_example';
const SESSION = 'session-hosted-authorization';
const TURN = 'om_turn_hosted_authorization';
let ds: any;
let directMessages: string[];
let replies: string[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(hostedTurnGolden.iat * 1000 + 1000);
  clearPlatformBinding();
  writePlatformBinding({ platformUrl: PRIMARY, machineId: 'machine-primary', machineToken: 'primary-token' });
  upsertPlatformBinding({ platformUrl: HOSTED, machineId: 'machine-hosted', machineToken: 'hosted-token' });
  __resetProviderAuthForTest();
  __resetPlatformAuthorizationRequestForTest();
  directMessages = []; replies = [];
  ds = { session: { sessionId: SESSION, status: 'active', rootMessageId: 'om_root' },
    larkAppId: APP, chatId: 'oc_hosted', chatType: 'group', workerGeneration: 3 };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SESSION ? ds : undefined);
  vi.spyOn(larkClient, 'resolveUnionIdFromOpenId').mockResolvedValue('on_person');
  vi.spyOn(larkClient, 'sendUserMessage').mockImplementation(async (_app, _to, text) => {
    directMessages.push(String(text)); return 'om_dm';
  });
  vi.spyOn(larkClient, 'replyMessage').mockImplementation(async (_app, _root, text) => {
    replies.push(String(text)); return 'om_reply';
  });
});
afterEach(() => {
  hostedTurnProvenance.clearSession(SESSION);
  clearPlatformBinding();
  __setPlatformCredentialDepsForTest(null);
  __resetProviderAuthForTest();
  __resetPlatformAuthorizationRequestForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function configureBot(hosted: boolean) {
  const config = { larkAppId: APP, larkAppSecret: 'unused',
    ...(hosted ? { larkTransport: { mode: 'hosted' as const, platformUrl: HOSTED } } : {}),
    triggerUserAuth: { enabled: true, capabilities: ['bytecloud'] as 'bytecloud'[],
      bytecloudExecution: 'read-machine-write-actor' as const, credentialSource: 'platform' as const } };
  vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config } as any);
  return config;
}

function bindHostedTurn() {
  const claims = JSON.parse(hostedTurnGolden.payloadJson);
  const ref = hostedTurnProvenance.capture({ appId: APP, eventId: claims.eventId, eventType: claims.eventType,
    generation: 42, incarnation: 7, turnProof: hostedTurnGolden.token, turnGrantId: claims.turnGrantId });
  hostedTurnProvenance.bind(ref, { appId: APP, sessionId: SESSION, turnId: TURN, dispatchAttempt: 1, workerGeneration: 3 });
}

it.each([{ hosted: true }, { hosted: false }])('routes the broker legacy page to the executing bot platform (hosted=$hosted)', async ({ hosted }) => {
  configureBot(hosted);
  if (hosted) bindHostedTurn();
  if (hosted) upsertPlatformBinding({ platformUrl: OTHER, machineId: 'machine-other', machineToken: 'other-token' });
  const request = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
    .mockImplementation(async () => {
      // The executing hosted binding remains H; an unrelated primary switch must
      // not invalidate either the request fence or the page selected for delivery.
      if (hosted) setPrimaryPlatformBinding(OTHER);
      return { ok: false as const, reason: 'not_deployed' as const };
    });
  const authority: any = { daemonBootId: 'boot', botAppId: APP, sessionId: SESSION, turnId: TURN,
    identityTurnId: TURN, workerGeneration: 3, dispatchAttempt: 1, policyFingerprint: 'policy',
    executionIdentity: 'actor', personalAuthOpenId: 'ou_person',
    actor: { credentialOpenId: 'ou_person', verifiedEmail: 'person@example.test', source: 'platform' },
    current: () => undefined, recheck: async () => undefined };
  const result = await requestBrokerActorAuthorization({ authority, signal: new AbortController().signal });
  expect(result.status).toBe('delivered');
  expect(request).toHaveBeenCalledOnce();
  expect(request.mock.calls[0][0]).toMatchObject({ appId: APP, unionId: 'on_person',
    sessionId: SESSION, turnId: TURN, ...(hosted ? { platformUrl: HOSTED } : {}) });
  expect(request.mock.calls[0][0].platformUrl).toBe(hosted ? HOSTED : undefined);
  expect(directMessages).toHaveLength(1);
  expect(directMessages[0]).toContain(hosted ? HOSTED : PRIMARY);
  expect(directMessages[0]).not.toContain(hosted ? PRIMARY : HOSTED);
});

it.each(['undeliverable', 'request_cap'] as const)('uses the hosted platform page in %s conversation guidance', async kind => {
  configureBot(true);
  const result = await platformCardOutcome(ds, { kind } as any);
  expect(result.status).toBe(kind === 'undeliverable' ? 'undeliverable' : 'unavailable');
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain(HOSTED);
  expect(replies[0]).not.toContain(PRIMARY);
});

it.each(['undeliverable', 'request_cap'] as const)('keeps the primary platform page for direct %s guidance', async kind => {
  configureBot(false);
  await platformCardOutcome(ds, { kind } as any);
  expect(replies).toHaveLength(1);
  expect(replies[0]).toContain(PRIMARY);
  expect(replies[0]).not.toContain(HOSTED);
});
