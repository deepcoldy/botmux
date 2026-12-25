import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { EventDispatcher } from '@larksuiteoapi/node-sdk';

vi.mock('../src/im/lark/transport/connection.js', () => ({
  startLarkConnection: vi.fn(() => ({
    close: vi.fn(),
    getConnectionStatus: vi.fn(() => ({ state: 'connected', reconnectAttempts: 0 })),
    switchDomain: vi.fn(() => false),
    getActiveDomain: vi.fn(() => 'https://open.feishu.cn'),
  })),
}));

import {
  __testOnly_resetBotRegistry,
  getBot,
  parseBotConfigsFromText,
  registerBot,
  type BotConfig,
} from '../src/bot-registry.js';
import {
  __resetEventClaimsForTest,
  createLarkEventDispatcherRuntime,
  rawMessageIngressAnchor,
  type EventHandlers,
} from '../src/im/lark/event-dispatcher.js';
import { serializeByAnchor, __resetAnchorQueues } from '../src/utils/anchor-serializer.js';
import { startLarkConnection } from '../src/im/lark/transport/connection.js';
import { deliverHostedLarkEnvelope } from '../src/im/lark/transport/hosted-connection.js';
import {
  HOSTED_LARK_DELIVERY_IPC_PATH,
  HOSTED_LARK_DELIVERY_PATH,
  HOSTED_LARK_IMAGE_UPLOAD_IPC_PATH,
  HOSTED_LARK_IDENTITY_HEADER,
  parseHostedLarkEnvelope,
  type HostedLarkEnvelope,
} from '../src/im/lark/hosted/hosted-delivery.js';
import { handleHostedLarkRoute, type HostedLarkRouteDeps } from '../src/dashboard/hosted-lark-route.js';
import {
  clearHostedLarkIdentityKey,
  registerHostedLarkIdentityKey,
} from '../src/platform/hosted-lark-identity.js';
import { registerPlatformTunnelBridge } from '../src/platform/tunnel-peers.js';
import { clearPlatformBinding, readPlatformBindings, upsertPlatformBinding } from '../src/platform/binding.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { loopbackFetch } from '../src/core/loopback-fetch.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { logger } from '../src/utils/logger.js';
import { uploadHostedImageBuffer } from '../src/utils/hosted-lark-upload.js';
import { hostedTurnProvenance } from '../src/core/hosted-turn-provenance.js';
import { registerHostedSchedule } from '../src/platform/hosted-schedule-client.js';
import { hostedTurnGolden, issueHostedTurnProofForTest } from './helpers/hosted-turn-proof.js';
import { inspectHostedTurnProof } from '../src/im/lark/hosted/turn-proof.js';
import {
  HOSTED_APP_ID as UPLOAD_APP_ID,
  HOSTED_BOT_ID as UPLOAD_BOT_ID,
  HOSTED_HBT as UPLOAD_HBT,
  startMockStack,
} from './helpers/hosted-edge-mock.js';
import { config } from '../src/config.js';
import {
  hostedTestEnvelope,
  hostedTestIdentity,
  issueHostedTestDelivery,
  marshalHostedTestEnvelope,
  type HostedTestIdentity,
} from './helpers/hosted-lark-delivery.js';

const APP_ID = 'cli_hosted_test';
const BOT_OPEN_ID = 'ou_hosted_bot';
const USER_OPEN_ID = 'ou_hosted_user';
const HOSTED_BOT_ID = 'hb_hosted_test';
const PLATFORM_URL = 'https://platform.example.com';
const ALIAS_URL = 'https://alias.example.com';
const PLATFORM_ID = 'platform_hosted_test';
const MACHINE_ID = 'machine_hosted_test';
const SECRET_CANARY = 'hosted-ingress-secret-canary-7c19f4';
const TEST_IPC_SECRET = 'hosted-ingress-test-ipc-secret';

type TestHandlers = EventHandlers & {
  handleNewTopic: ReturnType<typeof vi.fn>;
  handleThreadReply: ReturnType<typeof vi.fn>;
  handleCardAction: ReturnType<typeof vi.fn>;
};

function makeHandlers(cardAction?: () => Promise<unknown>): TestHandlers {
  return {
    handleCardAction: vi.fn(cardAction ?? (async () => undefined)),
    handleNewTopic: vi.fn(async () => {}),
    handleThreadReply: vi.fn(async () => {}),
    validateTopicHeader: vi.fn(() => true),
    handleVcMeetingPush: vi.fn(async () => {}),
    isSessionOwner: vi.fn(() => false),
    resolveReplyThreadAlias: vi.fn(() => null),
    chatSessionAnsweredRootAtTopLevel: vi.fn(() => false),
    onChatModeConverted: vi.fn(),
  };
}

function messageEvent(eventId = 'evt_hosted_test', messageId = 'om_hosted_test', text = 'hello hosted'): Record<string, unknown> {
  return {
    schema: '2.0',
    header: { event_id: eventId, event_type: 'im.message.receive_v1', app_id: APP_ID },
    event: {
      message: {
        message_id: messageId,
        chat_id: 'oc_hosted_p2p',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
      },
      sender: { sender_type: 'user', sender_id: { open_id: USER_OPEN_ID } },
    },
  };
}

function cardEvent(eventId = 'evt_card_test'): Record<string, unknown> {
  return {
    schema: '2.0',
    header: { event_id: eventId, event_type: 'card.action.trigger', app_id: APP_ID },
    event: {
      operator: { open_id: USER_OPEN_ID, tenant_key: 'tenant_hosted_test' },
      action: { value: { action: 'hosted_test', session_id: 'session_hosted_test' } },
      context: { open_message_id: 'om_card_test', chat_id: 'oc_hosted_p2p' },
      token: 'card-token-hosted-test',
    },
  };
}

const roots: string[] = [];
const runtimes: Array<{ close(): void }> = [];
const bridgeCleanups: Array<() => void> = [];
const keyConnections: object[] = [];
let ipcHandle: IpcServerHandle | undefined;
let credentialPath: string;
let previousDataDir: string;

function writeCredential(generation = 7, incarnation = 3): void {
  writeFileSync(credentialPath, JSON.stringify({
    hbt: 'hosted-ingress-hbt-not-a-lark-secret',
    hostedBotId: HOSTED_BOT_ID,
    generation,
    incarnation,
  }), { mode: 0o600 });
  chmodSync(credentialPath, 0o600);
}

function configFor(hosted: boolean, overrides: Record<string, unknown> = {}): BotConfig {
  const entry = {
    larkAppId: APP_ID,
    larkAppSecret: hosted ? SECRET_CANARY : 'direct-secret',
    cliId: 'claude-code',
    allowedUsers: [USER_OPEN_ID],
    ownerOpenId: USER_OPEN_ID,
    p2pOpen: true,
    cardActionAckTimeoutMs: 500,
    ...(hosted ? {
      larkTransport: {
        mode: 'hosted',
        platformUrl: PLATFORM_URL,
        credentialRef: credentialPath,
        hostedBotId: HOSTED_BOT_ID,
      },
    } : {}),
    ...overrides,
  };
  return parseBotConfigsFromText(JSON.stringify([entry]))[0]!;
}

function installBot(hosted: boolean, overrides: Record<string, unknown> = {}): BotConfig {
  const config = configFor(hosted, overrides);
  const state = registerBot(config);
  state.botOpenId = BOT_OPEN_ID;
  state.resolvedAllowedUsers = [USER_OPEN_ID];
  state.resolvedBlockedUsers = [];
  return config;
}

function startDirectRuntime(handlers: TestHandlers): EventDispatcher {
  installBot(false);
  const runtime = createLarkEventDispatcherRuntime(APP_ID, 'direct-secret', handlers);
  runtimes.push(runtime);
  runtime.connect();
  expect(vi.mocked(startLarkConnection)).toHaveBeenCalledOnce();
  return vi.mocked(startLarkConnection).mock.calls[0]![2] as EventDispatcher;
}

function startHostedRuntime(handlers: TestHandlers, overrides: Record<string, unknown> = {}): void {
  installBot(true, overrides);
  const runtime = createLarkEventDispatcherRuntime(APP_ID, SECRET_CANARY, handlers);
  runtimes.push(runtime);
  runtime.connect();
}

function envelopeFor(raw: Record<string, unknown>, overrides: Partial<HostedLarkEnvelope> = {}): {
  envelope: HostedLarkEnvelope;
  eventBytes: Buffer;
} {
  const eventBytes = Buffer.from(JSON.stringify(raw));
  const header = raw.header as Record<string, unknown>;
  const eventType = String(header.event_type);
  const now = Date.now();
  return {
    eventBytes,
    envelope: hostedTestEnvelope(eventBytes, {
      appId: APP_ID,
      hostedBotId: HOSTED_BOT_ID,
      platformId: PLATFORM_ID,
      machineId: MACHINE_ID,
      eventId: String(header.event_id),
      eventType,
      receivedAt: now - 100,
      deadlineAt: eventType === 'card.action.trigger' ? now + 3000 : 0,
      ...overrides,
    }),
  };
}

async function deliver(raw: Record<string, unknown>, overrides: Partial<HostedLarkEnvelope> = {}) {
  const fixture = envelopeFor(raw, overrides);
  const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
  return deliverHostedLarkEnvelope(APP_ID, parseHostedLarkEnvelope(body));
}

async function flushEventWork(): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 0));
}

async function waitForNewTopic(handlers: TestHandlers): Promise<void> {
  for (let attempt = 0; attempt < 100 && handlers.handleNewTopic.mock.calls.length === 0; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(handlers.handleNewTopic).toHaveBeenCalledOnce();
}

async function waitForNewTopicCalls(handlers: TestHandlers, count: number): Promise<void> {
  for (let attempt = 0; attempt < 100 && handlers.handleNewTopic.mock.calls.length < count; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  expect(handlers.handleNewTopic).toHaveBeenCalledTimes(count);
}

/** Capture one held requester message with its own platform turn. */
function captureHeldTurn(messageId: string, eventId: string, grantId: string) {
  const raw = messageEvent(eventId, messageId, 'authorize');
  const fixture = envelopeFor(raw, { messageId });
  hostedTurnProvenance.capture({
    appId: APP_ID,
    eventId,
    eventType: 'im.message.receive_v1',
    messageId,
    bodySha256: fixture.envelope.bodySha256,
    generation: 7,
    incarnation: 3,
    turnProof: issueHostedTurnProofForTest({
      appId: APP_ID,
      eventId,
      eventType: 'im.message.receive_v1',
      messageId,
      bodySha256: fixture.envelope.bodySha256,
      hostedGeneration: 7,
      hostedIncarnation: 3,
      turnGrantId: grantId,
    }),
    turnGrantId: grantId,
  });
  return { raw, message: raw.event.message as Record<string, unknown>, data: { schema: '2.0', ...raw.header as object, ...raw.event as object } };
}

/** Deliver an approver card click carrying its own platform turn. */
async function deliverApproverClick(grantId: string): Promise<void> {
  const clickEventId = `evt_click_${grantId}`;
  const cardMessageId = `om_card_${grantId}`;
  const clickRaw = cardEvent(clickEventId);
  const clickFixture = envelopeFor(clickRaw, { messageId: cardMessageId });
  clickFixture.envelope.turnProof = issueHostedTurnProofForTest({
    appId: APP_ID,
    eventId: clickEventId,
    eventType: 'card.action.trigger',
    messageId: cardMessageId,
    bodySha256: clickFixture.envelope.bodySha256,
    hostedGeneration: 7,
    hostedIncarnation: 3,
    turnGrantId: grantId,
  });
  clickFixture.envelope.turnGrantId = grantId;
  const body = marshalHostedTestEnvelope(clickFixture.envelope, clickFixture.eventBytes);
  const result = await deliverHostedLarkEnvelope(APP_ID, parseHostedLarkEnvelope(body));
  expect(result.status).toBe('accepted');
}

/** Bind a dispatched turn the way the daemon does (no candidate ref, so the
 *  store looks the source up by message id) and drive the real schedule
 *  registration client, returning the outbound register body. */
async function scheduleRegisterBodyForTurn(
  sessionId: string,
  turnId: string,
  scheduleId: string,
): Promise<Record<string, unknown>> {
  const boundRef = hostedTurnProvenance.bindForDispatch(
    { appId: APP_ID, sessionId, turnId, dispatchAttempt: 1 },
    undefined,
  );
  expect(boundRef).toBeTruthy();
  const source = hostedTurnProvenance.sourceGrant(boundRef!);
  const bodies: Array<Record<string, unknown>> = [];
  const http = {
    post: vi.fn(async (_url: string, body: Record<string, unknown>) => {
      bodies.push(body);
      return { status: 200, json: { ok: true, subjectUnionId: body.unionId } };
    }),
  };
  const result = await registerHostedSchedule(
    {
      appId: APP_ID,
      scheduleId,
      unionId: 'un_requester',
      ...(source?.turnProof !== undefined ? { turnProof: source.turnProof } : {}),
      turnGrantId: source!.turnGrantId,
    },
    {
      platformUrl: PLATFORM_URL,
      binding: { platformUrl: PLATFORM_URL, machineToken: 'test-machine-token' },
      http: http as unknown as Parameters<typeof registerHostedSchedule>[1]['http'],
    },
  );
  expect(result.ok).toBe(true);
  expect(bodies).toHaveLength(1);
  return bodies[0]!;
}

function businessSnapshot(handlers: TestHandlers): unknown {
  const [method, call] = handlers.handleNewTopic.mock.calls.length > 0
    ? ['handleNewTopic', handlers.handleNewTopic.mock.calls[0]]
    : ['handleThreadReply', handlers.handleThreadReply.mock.calls[0]];
  return {
    method,
    data: call?.[0],
    anchor: call?.[1]?.anchor,
    newTopicCalls: handlers.handleNewTopic.mock.calls.length,
    threadReplyCalls: handlers.handleThreadReply.mock.calls.length,
  };
}

beforeEach(() => {
  clearPlatformBinding();
  const root = mkdtempSync(join(tmpdir(), 'hosted-deliver-'));
  roots.push(root);
  credentialPath = join(root, 'credential.json');
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  writeCredential();
  __testOnly_resetBotRegistry();
  __resetEventClaimsForTest();
  vi.mocked(startLarkConnection).mockClear();
  vi.stubEnv('BOTMUX_MENTION_REVERIFY', '0');
  vi.spyOn(logger, 'info').mockImplementation(() => {});
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(logger, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  for (const runtime of runtimes.splice(0).reverse()) runtime.close();
  if (ipcHandle) await ipcHandle.close();
  ipcHandle = undefined;
  setLarkAppId('');
  setIpcAuthSecret(null);
  for (const cleanup of bridgeCleanups.splice(0)) cleanup();
  for (const connection of keyConnections.splice(0)) clearHostedLarkIdentityKey(connection);
  clearPlatformBinding();
  __testOnly_resetBotRegistry();
  __resetEventClaimsForTest();
  config.session.dataDir = previousDataDir;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('direct and hosted dispatcher parity', () => {
  it('produces the same message session, owner, and sender and dedupes messageId across eventIds', async () => {
    const directHandlers = makeHandlers();
    config.session.dataDir = join(roots[0]!, 'direct-data');
    const direct = startDirectRuntime(directHandlers);
    const raw = messageEvent();
    await direct.invoke(raw);
    await flushEventWork();
    const expected = businessSnapshot(directHandlers);
    expect(expected).toMatchObject({ method: 'handleNewTopic', newTopicCalls: 1 });

    for (const runtime of runtimes.splice(0)) runtime.close();
    config.session.dataDir = join(roots[0]!, 'hosted-data');
    __resetEventClaimsForTest();
    __testOnly_resetBotRegistry();
    vi.mocked(startLarkConnection).mockClear();
    const hostedHandlers = makeHandlers();
    startHostedRuntime(hostedHandlers);
    expect(vi.mocked(startLarkConnection)).not.toHaveBeenCalled();
    expect(getBot(APP_ID).config.larkAppSecret).toBe('');

    expect((await deliver(raw)).status).toBe('accepted');
    await waitForNewTopic(hostedHandlers);
    expect(businessSnapshot(hostedHandlers)).toEqual(expected);
    expect((await deliver(raw)).status).toBe('duplicate');
    expect((await deliver(messageEvent('evt_reminted', 'om_hosted_test'))).status).toBe('duplicate');
    await flushEventWork();
    expect(hostedHandlers.handleNewTopic).toHaveBeenCalledOnce();
  });

  it('captures turnProof into daemon memory and exposes only an opaque sourceRef to routing', async () => {
    const handlers = makeHandlers();
    startHostedRuntime(handlers);
    const raw = messageEvent('evt_turn_proof', 'om_turn_proof');
    const fixture = envelopeFor(raw, { messageId: 'om_turn_proof' });
    const turnGrantId = 'grant-hosted-routing-0001';
    const turnProof = issueHostedTurnProofForTest({
      appId: APP_ID, eventId: 'evt_turn_proof', eventType: 'im.message.receive_v1', messageId: 'om_turn_proof',
      bodySha256: fixture.envelope.bodySha256, hostedGeneration: 7, hostedIncarnation: 3,
      turnGrantId,
    });
    fixture.envelope.turnProof = turnProof;
    fixture.envelope.turnGrantId = turnGrantId;
    expect(inspectHostedTurnProof(turnProof).claims).toMatchObject({
      appId: APP_ID, eventId: 'evt_turn_proof', eventType: 'im.message.receive_v1', messageId: 'om_turn_proof',
      bodySha256: fixture.envelope.bodySha256, hostedGeneration: 7, hostedIncarnation: 3, turnGrantId,
    });
    const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
    expect((await deliverHostedLarkEnvelope(APP_ID, parseHostedLarkEnvelope(body))).status).toBe('accepted');
    await waitForNewTopic(handlers);
    hostedTurnProvenance.bindMessage(APP_ID, 'om_turn_proof', {
      appId: APP_ID, sessionId: 'hosted-provenance-session', turnId: 'om_turn_proof', dispatchAttempt: 1,
    });
    const material = hostedTurnProvenance.resolveTurn(APP_ID, 'hosted-provenance-session', 'om_turn_proof');
    expect(material).toMatchObject({ turnGrantId, requestDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const [data, ctx] = handlers.handleNewTopic.mock.calls[0]!;
    expect(ctx.turnSourceRef).toMatch(/^[A-Za-z0-9_-]{16,200}$/);
    expect(JSON.stringify(ctx)).not.toContain(turnProof);
    expect(JSON.stringify(ctx)).not.toContain(turnGrantId);
    expect(JSON.stringify(data)).not.toContain(turnProof);
    expect(JSON.stringify(data)).not.toContain(turnGrantId);
    expect(material?.turnProof).toBeUndefined(); // the golden clock is expired; grant-only remains valid
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(turnProof);
    expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(turnGrantId);
    hostedTurnProvenance.clearSession('hosted-provenance-session');
  });

  it('keeps ordinary UI handling when turn proof provenance is invalid', async () => {
    const handlers = makeHandlers();
    startHostedRuntime(handlers);
    const raw = messageEvent('evt_bad_turn_proof', 'om_bad_turn_proof');
    const fixture = envelopeFor(raw, { messageId: 'om_bad_turn_proof' });
    fixture.envelope.turnProof = issueHostedTurnProofForTest({
      appId: APP_ID, eventId: 'evt_bad_turn_proof', eventType: 'im.message.receive_v1', messageId: 'om_bad_turn_proof',
      bodySha256: 'A'.repeat(43), hostedGeneration: 7, hostedIncarnation: 3,
      turnGrantId: 'grant-bad-routing-0001',
    });
    fixture.envelope.turnGrantId = 'grant-bad-routing-0001';
    const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
    expect((await deliverHostedLarkEnvelope(APP_ID, parseHostedLarkEnvelope(body))).status).toBe('accepted');
    await waitForNewTopic(handlers);
    expect(handlers.handleNewTopic.mock.calls[0]?.[1].turnSourceRef).toBeUndefined();
  });

  it('replays a grant-approved message with its own platform turn instead of the approver click turn', async () => {
    // The requester's message arrived with its own platform turn and was held
    // for a grant. The approver's card click then replays it.
    const heldEventId = 'evt_held_for_grant';
    const heldMessageId = 'om_held_for_grant';
    const requesterGrantId = 'grant-held-requester-0001';
    const heldRaw = messageEvent(heldEventId, heldMessageId, 'authorize');
    const heldFixture = envelopeFor(heldRaw, { messageId: heldMessageId });
    hostedTurnProvenance.capture({
      appId: APP_ID,
      eventId: heldEventId,
      eventType: 'im.message.receive_v1',
      messageId: heldMessageId,
      bodySha256: heldFixture.envelope.bodySha256,
      generation: 7,
      incarnation: 3,
      turnProof: issueHostedTurnProofForTest({
        appId: APP_ID,
        eventId: heldEventId,
        eventType: 'im.message.receive_v1',
        messageId: heldMessageId,
        bodySha256: heldFixture.envelope.bodySha256,
        hostedGeneration: 7,
        hostedIncarnation: 3,
        turnGrantId: requesterGrantId,
      }),
      turnGrantId: requesterGrantId,
    });
    // The SDK hands processMessageEvent the header and event fields merged.
    const heldMessageData = { schema: '2.0', ...heldRaw.header as object, ...heldRaw.event as object };

    const handlers: TestHandlers = makeHandlers(async () => {
      handlers.replayMessageEvent!(heldMessageData);
      return undefined;
    });
    startHostedRuntime(handlers);
    const clickEventId = 'evt_grant_approve_click';
    const grantCardMessageId = 'om_card_test';
    const approverGrantId = 'grant-approver-click-0001';
    const clickFixture = envelopeFor(cardEvent(clickEventId), { messageId: grantCardMessageId });
    clickFixture.envelope.turnProof = issueHostedTurnProofForTest({
      appId: APP_ID,
      eventId: clickEventId,
      eventType: 'card.action.trigger',
      messageId: grantCardMessageId,
      bodySha256: clickFixture.envelope.bodySha256,
      hostedGeneration: 7,
      hostedIncarnation: 3,
      turnGrantId: approverGrantId,
    });
    clickFixture.envelope.turnGrantId = approverGrantId;
    const clickBody = marshalHostedTestEnvelope(clickFixture.envelope, clickFixture.eventBytes);
    expect((await deliverHostedLarkEnvelope(APP_ID, parseHostedLarkEnvelope(clickBody))).status).toBe('accepted');
    await waitForNewTopic(handlers);

    const [replayedData, replayedRouting] = handlers.handleNewTopic.mock.calls[0]!;
    expect(replayedData.message.message_id).toBe(heldMessageId);
    expect(replayedRouting.turnSourceRef).toBeUndefined();
    // An absent turnSourceRef alone would also pass if the replay lost every
    // platform turn. Bind the dispatched turn the way the daemon does to show the
    // replay resolves to the requester's own turn, found by message id.
    const sessionId = 'grant-replay-session';
    const boundRef = hostedTurnProvenance.bindForDispatch(
      { appId: APP_ID, sessionId, turnId: heldMessageId, dispatchAttempt: 1 },
      replayedRouting.turnSourceRef,
    );
    expect(hostedTurnProvenance.resolveTurn(APP_ID, sessionId, heldMessageId)?.turnGrantId).toBe(requesterGrantId);
    // The remaining production consumer of a bound turn is hosted schedule
    // registration, which still sends turnProof/turnGrantId to the platform.
    // Drive the real client and assert the outbound request names the
    // requester's grant rather than the approver click's grant.
    const source = hostedTurnProvenance.sourceGrant(boundRef!);
    expect(source?.turnGrantId).toBe(requesterGrantId);
    const scheduleBodies: Array<Record<string, unknown>> = [];
    const scheduleHttp = {
      post: vi.fn(async (_url: string, body: Record<string, unknown>) => {
        scheduleBodies.push(body);
        return { status: 200, json: { ok: true, subjectUnionId: body.unionId } };
      }),
    };
    const registerResult = await registerHostedSchedule(
      {
        appId: APP_ID,
        scheduleId: 'sch_grant_replay',
        unionId: 'un_requester',
        ...(source?.turnProof !== undefined ? { turnProof: source.turnProof } : {}),
        turnGrantId: source!.turnGrantId,
      },
      {
        platformUrl: PLATFORM_URL,
        binding: { platformUrl: PLATFORM_URL, machineToken: 'test-machine-token' },
        http: scheduleHttp as unknown as Parameters<typeof registerHostedSchedule>[1]['http'],
      },
    );
    expect(registerResult.ok).toBe(true);
    expect(scheduleBodies).toHaveLength(1);
    expect(scheduleBodies[0]?.turnGrantId).toBe(requesterGrantId);
    expect(scheduleBodies[0]?.unionId).toBe('un_requester');
    expect(scheduleBodies[0]?.turnGrantId).not.toBe(approverGrantId);
    hostedTurnProvenance.clearSession(sessionId);
  });

  it('keeps the replay outside the approver context when the anchor queue is busy', async () => {
    // The replay chains behind an in-flight task on the same anchor. The exit
    // scope must survive that serializer chain, not only the empty-queue path.
    __resetAnchorQueues();
    const held = captureHeldTurn('om_busy_held', 'evt_busy_held', 'grant-busy-requester');
    const anchor = rawMessageIngressAnchor(APP_ID, held.message);
    let releasePredecessor: () => void = () => {};
    const predecessorWork = vi.fn(() => new Promise<void>(resolve => { releasePredecessor = resolve; }));
    const predecessorTail = serializeByAnchor(anchor, predecessorWork);

    const handlers: TestHandlers = makeHandlers(async () => {
      handlers.replayMessageEvent!(held.data);
      return undefined;
    });
    startHostedRuntime(handlers);
    await deliverApproverClick('grant-busy-approver');

    await new Promise(resolve => setTimeout(resolve, 50));
    expect(predecessorWork).toHaveBeenCalledOnce();
    releasePredecessor();
    await predecessorTail;
    await waitForNewTopic(handlers);

    const [, routing] = handlers.handleNewTopic.mock.calls[0]!;
    expect(routing.turnSourceRef).toBeUndefined();
    const body = await scheduleRegisterBodyForTurn('s-busy', 'om_busy_held', 'sch_busy');
    expect(body.turnGrantId).toBe('grant-busy-requester');
    expect(body.turnGrantId).not.toBe('grant-busy-approver');
    hostedTurnProvenance.clearSession('s-busy');
    __resetAnchorQueues();
  });

  it('binds every replayed message to its own turn when several are replayed', async () => {
    __resetAnchorQueues();
    const first = captureHeldTurn('om_multi_1', 'evt_multi_1', 'grant-multi-1');
    const second = captureHeldTurn('om_multi_2', 'evt_multi_2', 'grant-multi-2');
    const handlers: TestHandlers = makeHandlers(async () => {
      // Mirrors the card handler loop: each held message is replayed in order.
      handlers.replayMessageEvent!(first.data);
      handlers.replayMessageEvent!(second.data);
      return undefined;
    });
    startHostedRuntime(handlers);
    await deliverApproverClick('grant-multi-approver');

    await waitForNewTopicCalls(handlers, 2);
    const [firstData, firstRouting] = handlers.handleNewTopic.mock.calls[0]!;
    const [secondData, secondRouting] = handlers.handleNewTopic.mock.calls[1]!;
    expect(firstData.message.message_id).toBe('om_multi_1');
    expect(secondData.message.message_id).toBe('om_multi_2');
    expect(firstRouting.turnSourceRef).toBeUndefined();
    expect(secondRouting.turnSourceRef).toBeUndefined();

    const firstBody = await scheduleRegisterBodyForTurn('s-multi', 'om_multi_1', 'sch_multi_1');
    const secondBody = await scheduleRegisterBodyForTurn('s-multi', 'om_multi_2', 'sch_multi_2');
    expect(firstBody.turnGrantId).toBe('grant-multi-1');
    expect(secondBody.turnGrantId).toBe('grant-multi-2');
    expect(firstBody.turnGrantId).not.toBe(secondBody.turnGrantId);
    expect(firstBody.turnGrantId).not.toBe('grant-multi-approver');
    expect(secondBody.turnGrantId).not.toBe('grant-multi-approver');
    hostedTurnProvenance.clearSession('s-multi');
    __resetAnchorQueues();
  });

  it('waits for durable primary persistence, reports duplicates, and retries enqueue failures', async () => {
    installBot(true);
    const enqueuePrimary = vi.fn();
    let finishFirst!: (value: unknown) => void;
    enqueuePrimary
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce({ kind: 'duplicate' })
      .mockRejectedValueOnce(new Error('synthetic inbox outage'));
    const runtime = createLarkEventDispatcherRuntime(APP_ID, '', makeHandlers(), 'feishu', undefined, { enqueuePrimary });
    runtimes.push(runtime);
    runtime.connect();
    const raw = messageEvent('evt_primary_durable', 'om_primary_durable');
    let settled = false;
    const first = deliver(raw).then(result => {
      settled = true;
      return result;
    });
    await flushEventWork();
    expect(settled).toBe(false);
    finishFirst({ kind: 'accepted' });
    expect((await first).status).toBe('accepted');
    expect((await deliver(raw)).status).toBe('duplicate');
    expect((await deliver(raw)).status).toBe('retry');
    expect(enqueuePrimary).toHaveBeenCalledTimes(3);
  });

  it('monotonically fences stale lease epochs within one binding generation', async () => {
    const handlers = makeHandlers();
    startHostedRuntime(handlers);
    expect((await deliver(messageEvent('evt_lease_12', 'om_lease_12'), { leaseEpoch: 12 })).status).toBe('accepted');
    expect((await deliver(messageEvent('evt_lease_11', 'om_lease_11'), { leaseEpoch: 11 })).status).toBe('conflict');
    await waitForNewTopic(handlers);
    expect(handlers.handleNewTopic).toHaveBeenCalledOnce();
  });

  it('returns the same card response and preserves an empty object on both entries', async () => {
    for (const response of [{ toast: { type: 'success', content: 'done' } }, undefined]) {
      const directHandlers = makeHandlers(async () => response);
      const direct = startDirectRuntime(directHandlers);
      const raw = cardEvent(response ? 'evt_card_toast' : 'evt_card_empty');
      const expected = await direct.invoke(raw);
      for (const runtime of runtimes.splice(0)) runtime.close();
      __resetEventClaimsForTest();
      __testOnly_resetBotRegistry();
      vi.mocked(startLarkConnection).mockClear();

      const hostedHandlers = makeHandlers(async () => response);
      startHostedRuntime(hostedHandlers);
      const fixture = envelopeFor(raw);
      const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
      const actual = await deliverHostedLarkEnvelope(APP_ID, parseHostedLarkEnvelope(body));
      expect(actual.status).toBe('accepted');
      expect(actual.response).toEqual(expected);
      expect(actual.response).not.toBeNull();
      if (!response) expect(actual.response).toEqual({});
      __resetEventClaimsForTest();
      for (const runtime of runtimes.splice(0)) runtime.close();
      __testOnly_resetBotRegistry();
      vi.mocked(startLarkConnection).mockClear();
    }
  });

  it('uses the envelope deadline for the card fallback without changing a later result', async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const handlers = makeHandlers(() => pending);
    startHostedRuntime(handlers);
    const raw = cardEvent('evt_card_timeout');
    const now = Date.now();
    const result = await deliver(raw, {
      receivedAt: now - 2900,
      deadlineAt: now + 100,
    });
    expect(result.status).toBe('accepted');
    expect(result.response).toMatchObject({ toast: { type: 'info' } });
    const firstAck = result.response;
    finish({ toast: { type: 'success', content: 'late' } });
    await flushEventWork();
    expect(result.response).toBe(firstAck);
    expect(handlers.handleCardAction).toHaveBeenCalledOnce();
  });

  it('returns a card deadline fallback while an earlier durable enqueue is still pending', async () => {
    installBot(true);
    let releasePrimary!: (value: unknown) => void;
    const enqueuePrimary = vi.fn(() => new Promise(resolve => { releasePrimary = resolve; }));
    let finishCard!: (value: unknown) => void;
    const handlers = makeHandlers(() => new Promise(resolve => { finishCard = resolve; }));
    const runtime = createLarkEventDispatcherRuntime(APP_ID, '', handlers, 'feishu', undefined, { enqueuePrimary });
    runtimes.push(runtime);
    runtime.connect();

    let ordinarySettled = false;
    const ordinary = deliver(messageEvent('evt_stuck_primary', 'om_stuck_primary')).then(result => {
      ordinarySettled = true;
      return result;
    });
    await flushEventWork();
    expect(enqueuePrimary).toHaveBeenCalledOnce();
    expect(ordinarySettled).toBe(false);

    const now = Date.now();
    const card = await Promise.race([
      deliver(cardEvent('evt_card_behind_stuck_primary'), {
        receivedAt: now - 2900,
        deadlineAt: now + 100,
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('card missed its deadline')), 500)),
    ]);
    expect(card.status).toBe('accepted');
    expect(card.response).toMatchObject({ toast: { type: 'info' } });
    expect(ordinarySettled).toBe(false);
    expect(handlers.handleCardAction).toHaveBeenCalledOnce();

    releasePrimary({ kind: 'accepted' });
    expect((await ordinary).status).toBe('accepted');
    finishCard({});
    await flushEventWork();
  });
});

interface FakeHttpResponse {
  status: number;
  body: string;
  headers: Record<string, unknown>;
}

async function startHostedIpc(handlers: TestHandlers, overrides: Record<string, unknown> = {}): Promise<void> {
  startHostedRuntime(handlers, overrides);
  setLarkAppId(APP_ID);
  setIpcAuthSecret(TEST_IPC_SECRET);
  ipcHandle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
}

function routeDeps(): HostedLarkRouteDeps {
  return {
    getDaemon: () => ipcHandle ? { ipcPort: ipcHandle.port } : { ipcPort: 1 },
    getBotConfig: appId => {
      try { return getBot(appId).config; } catch { return undefined; }
    },
    proxyToDaemon: (_appId, path, init) => fetchDaemonIpc(ipcHandle!.port, path, init, TEST_IPC_SECRET),
  };
}

function installTunnelIdentity(
  identity: HostedTestIdentity,
  turnProofKey?: string,
  platformUrl = PLATFORM_URL,
  platformUrls?: readonly string[],
): number {
  const control = {};
  keyConnections.push(control);
  registerHostedLarkIdentityKey(control, { machineId: MACHINE_ID, platformUrl }, identity.publicKey, turnProofKey);
  const origins = platformUrls ?? [platformUrl];
  for (const origin of origins) upsertPlatformBinding({
    platformUrl: origin,
    machineId: MACHINE_ID,
    machineToken: `token-${origin}`,
  });
  const platformGenerations = Object.fromEntries(
    readPlatformBindings().map(binding => [binding.platformUrl, binding.bindingGeneration ?? 0]),
  );
  const port = 40_000 + Math.floor(Math.random() * 10_000);
  bridgeCleanups.push(registerPlatformTunnelBridge(port, {
    machineId: MACHINE_ID,
    platformUrl: platformUrls?.[0] ?? platformUrl,
    platformUrls,
    platformGenerations,
  }));
  return port;
}

async function callRoute(input: {
  body: Buffer;
  token: string;
  peerPort?: number;
  deps?: HostedLarkRouteDeps;
}): Promise<FakeHttpResponse> {
  const req = Readable.from([input.body]) as IncomingMessage;
  req.method = 'POST';
  req.url = HOSTED_LARK_DELIVERY_PATH;
  req.headers = {
    'content-type': 'application/json',
    [HOSTED_LARK_IDENTITY_HEADER]: input.token,
  };
  req.socket = {
    remoteAddress: '127.0.0.1',
    remotePort: input.peerPort ?? 59_999,
  } as IncomingMessage['socket'];
  const output: FakeHttpResponse = { status: 0, body: '', headers: {} };
  const res = {
    writeHead(status: number, headers: Record<string, unknown>) {
      output.status = status;
      output.headers = headers;
      return this;
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) output.body += String(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  await handleHostedLarkRoute(req, res, new URL(HOSTED_LARK_DELIVERY_PATH, 'http://localhost'), input.deps ?? routeDeps());
  return output;
}

describe('hosted worker image upload IPC', () => {
  it('uploads PNG through authenticated host IPC without exposing the configured secret canary', async () => {
    const stack = await startMockStack();
    try {
      vi.stubEnv('BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP', '1');
      writeFileSync(credentialPath, JSON.stringify({
        hbt: UPLOAD_HBT, hostedBotId: UPLOAD_BOT_ID, generation: 7, incarnation: 3,
      }), { mode: 0o600 });
      installBot(true, {
        larkAppId: UPLOAD_APP_ID,
        larkTransport: {
          mode: 'hosted', platformUrl: stack.edgeBase, credentialRef: credentialPath, hostedBotId: UPLOAD_BOT_ID,
        },
      });
      setLarkAppId(UPLOAD_APP_ID);
      setIpcAuthSecret(TEST_IPC_SECRET);
      ipcHandle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const fetchIpc = (port: number, path: string, init: RequestInit = {}) =>
        fetchDaemonIpc(port, path, init, TEST_IPC_SECRET);
      const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from('synthetic-png-payload')]);
      const imageKey = await uploadHostedImageBuffer(png, { port: ipcHandle.port, fetchIpc });
      expect(imageKey).toMatch(/^img_mock_/);
      expect(stack.uploads).toHaveLength(1);
      expect(stack.uploads[0]).toMatchObject({ kind: 'image', fileField: 'image', size: png.length,
        sha256: createHash('sha256').update(png).digest('hex') });
      expect(JSON.stringify(stack.requests)).not.toContain(SECRET_CANARY);
      expect(JSON.stringify(stack.uploads)).not.toContain(SECRET_CANARY);
      expect(JSON.stringify(stack.tokenExchanges)).not.toContain(SECRET_CANARY);

      const unsigned = await loopbackFetch(`http://127.0.0.1:${ipcHandle.port}${HOSTED_LARK_IMAGE_UPLOAD_IPC_PATH}`, {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: png,
      });
      expect(unsigned.status).toBe(401);
      const invalid = await fetchIpc(ipcHandle.port, HOSTED_LARK_IMAGE_UPLOAD_IPC_PATH, {
        method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from('not-a-png'),
      });
      expect(invalid.status).toBe(400);
      expect(stack.uploads).toHaveLength(1);
    } finally {
      await stack.stop();
    }
  });
});

describe('hosted private route and authenticated daemon IPC', () => {
  it('verifies the signed raw body, forwards it once over HMAC, and reports duplicate delivery', async () => {
    const handlers = makeHandlers();
    await startHostedIpc(handlers);
    const identity = hostedTestIdentity();
    const peerPort = installTunnelIdentity(identity);
    const raw = messageEvent('evt_route_accept');
    const fixture = envelopeFor(raw);
    fixture.eventBytes = Buffer.concat([
      Buffer.from(' \n\t'),
      fixture.eventBytes,
      Buffer.from('\n\t '),
    ]);
    fixture.envelope.bodySha256 = createHash('sha256').update(fixture.eventBytes).digest('base64url');
    const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
    const signed = issueHostedTestDelivery({ identity, envelope: fixture.envelope, body, now: new Date() });

    const first = await callRoute({ body, token: signed.token, peerPort });
    expect(first.status).toBe(200);
    expect(JSON.parse(first.body)).toEqual({ status: 'accepted' });
    await flushEventWork();
    expect(handlers.handleNewTopic).toHaveBeenCalledOnce();

    const second = await callRoute({ body, token: signed.token, peerPort });
    expect(second.status).toBe(200);
    expect(JSON.parse(second.body)).toEqual({ status: 'duplicate' });
    await flushEventWork();
    expect(handlers.handleNewTopic).toHaveBeenCalledOnce();

    const unsigned = await loopbackFetch(`http://127.0.0.1:${ipcHandle!.port}${HOSTED_LARK_DELIVERY_IPC_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(unsigned.status).toBe(401);
  });

  it('delivers a migrated alias bot through the owner bridge with its alias identity key', async () => {
    const handlers = makeHandlers();
    await startHostedIpc(handlers, {
      larkTransport: {
        mode: 'hosted', platformUrl: ALIAS_URL, credentialRef: credentialPath, hostedBotId: HOSTED_BOT_ID,
      },
    });
    const identity = hostedTestIdentity();
    const peerPort = installTunnelIdentity(identity, undefined, ALIAS_URL, [PLATFORM_URL, ALIAS_URL]);
    const fixture = envelopeFor(messageEvent('evt_route_alias_accept'));
    const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
    const signed = issueHostedTestDelivery({ identity, envelope: fixture.envelope, body, now: new Date() });

    const result = await callRoute({ body, token: signed.token, peerPort });
    expect(result.status).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ status: 'accepted' });
    await flushEventWork();
    expect(handlers.handleNewTopic).toHaveBeenCalledOnce();
  });

  it('verifies turnProof with its independent registered key and degrades a bad proof without dropping UI', async () => {
    const handlers = makeHandlers();
    await startHostedIpc(handlers);
    const identity = hostedTestIdentity();
    const peerPort = installTunnelIdentity(identity, hostedTurnGolden.publicKeyBase64);
    const raw = messageEvent('evt_route_turn_valid', 'om_route_turn_valid');
    const fixture = envelopeFor(raw, { messageId: 'om_route_turn_valid' });
    const turnGrantId = 'grant-route-valid-0001';
    const now = Math.floor(Date.now() / 1000);
    const turnProof = issueHostedTurnProofForTest({
      iss: PLATFORM_ID, aud: MACHINE_ID, appId: APP_ID, hostedBotId: HOSTED_BOT_ID,
      eventId: 'evt_route_turn_valid', eventType: 'im.message.receive_v1', messageId: 'om_route_turn_valid',
      bodySha256: fixture.envelope.bodySha256, hostedGeneration: 7, hostedIncarnation: 3,
      turnGrantId, iat: now, exp: now + 60,
    });
    fixture.envelope.turnProof = turnProof;
    fixture.envelope.turnGrantId = turnGrantId;
    const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
    const signed = issueHostedTestDelivery({ identity, envelope: fixture.envelope, body, now: new Date() });
    expect((await callRoute({ body, token: signed.token, peerPort })).status).toBe(200);
    await flushEventWork();
    expect(handlers.handleNewTopic.mock.calls[0]?.[1].turnSourceRef).toBeDefined();
    hostedTurnProvenance.bindMessage(APP_ID, 'om_route_turn_valid', {
      appId: APP_ID, sessionId: 'route-proof-session', turnId: 'om_route_turn_valid', dispatchAttempt: 1,
    });
    const material = hostedTurnProvenance.resolveTurn(APP_ID, 'route-proof-session', 'om_route_turn_valid');
    expect(material?.turnProof).toBe(turnProof);
    hostedTurnProvenance.clearSession('route-proof-session');

    const badRaw = messageEvent('evt_route_turn_bad', 'om_route_turn_bad');
    const badFixture = envelopeFor(badRaw, { messageId: 'om_route_turn_bad' });
    const badProof = issueHostedTurnProofForTest({
      iss: PLATFORM_ID, aud: MACHINE_ID, appId: APP_ID, hostedBotId: HOSTED_BOT_ID,
      eventId: 'evt_route_turn_bad', eventType: 'im.message.receive_v1', messageId: 'om_route_turn_bad',
      bodySha256: badFixture.envelope.bodySha256, hostedGeneration: 7, hostedIncarnation: 3,
      turnGrantId: 'grant-route-bad-0001', iat: now, exp: now + 60,
    });
    const parts = badProof.split('.');
    const signature = parts[2]!;
    badFixture.envelope.turnProof = `${parts[0]}.${parts[1]}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    badFixture.envelope.turnGrantId = 'grant-route-bad-0001';
    const badBody = marshalHostedTestEnvelope(badFixture.envelope, badFixture.eventBytes);
    const badSigned = issueHostedTestDelivery({ identity, envelope: badFixture.envelope, body: badBody, now: new Date() });
    expect((await callRoute({ body: badBody, token: badSigned.token, peerPort })).status).toBe(200);
    await flushEventWork();
    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(2);
    expect(handlers.handleNewTopic.mock.calls[1]?.[1].turnSourceRef).toBeUndefined();
  });

  it('rejects non-tunnel callers, missing keys, body tampering, expiry, and audience mismatch', async () => {
    const handlers = makeHandlers();
    await startHostedIpc(handlers);
    const identity = hostedTestIdentity();
    const peerPort = installTunnelIdentity(identity);
    const fixture = envelopeFor(messageEvent('evt_route_auth'));
    const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
    const signed = issueHostedTestDelivery({ identity, envelope: fixture.envelope, body, now: new Date() });

    expect((await callRoute({ body, token: signed.token, peerPort: undefined })).status).toBe(403);
    expect((await callRoute({ body: Buffer.concat([Buffer.from(' '), body]), token: signed.token, peerPort })).status).toBe(401);
    for (const claims of [
      { aud: 'machine_other' },
      { iat: Math.floor(Date.now() / 1000) - 61, exp: Math.floor(Date.now() / 1000) - 1 },
    ]) {
      const changed = issueHostedTestDelivery({ identity, envelope: fixture.envelope, body, now: new Date(), claims });
      expect((await callRoute({ body, token: changed.token, peerPort })).status).toBe(401);
    }
    for (const connection of keyConnections.splice(0)) clearHostedLarkIdentityKey(connection);
    expect((await callRoute({ body, token: signed.token, peerPort })).status).toBe(403);
    await flushEventWork();
    expect(handlers.handleNewTopic).not.toHaveBeenCalled();
  });

  it('rejects a direct bot as a binding conflict before invoking IPC', async () => {
    installBot(false);
    const identity = hostedTestIdentity();
    const peerPort = installTunnelIdentity(identity);
    const fixture = envelopeFor(messageEvent('evt_direct_target'));
    const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
    const signed = issueHostedTestDelivery({ identity, envelope: fixture.envelope, body, now: new Date() });
    const response = await callRoute({ body, token: signed.token, peerPort });
    expect(response.status).toBe(409);
    expect(JSON.parse(response.body)).toMatchObject({ status: 'conflict' });
  });

  it('rejects cross-app events and monotonically fences stale generations', async () => {
    const handlers = makeHandlers();
    await startHostedIpc(handlers);
    const identity = hostedTestIdentity();
    const peerPort = installTunnelIdentity(identity);

    const foreignRaw = messageEvent('evt_foreign_app');
    (foreignRaw.header as Record<string, unknown>).app_id = 'cli_other_hosted';
    const foreign = envelopeFor(foreignRaw);
    const foreignBody = marshalHostedTestEnvelope(foreign.envelope, foreign.eventBytes);
    const foreignSigned = issueHostedTestDelivery({ identity, envelope: foreign.envelope, body: foreignBody, now: new Date() });
    expect((await callRoute({ body: foreignBody, token: foreignSigned.token, peerPort })).status).toBe(409);

    const accepted7 = envelopeFor(messageEvent('evt_generation_7', 'om_generation_7'));
    const body7 = marshalHostedTestEnvelope(accepted7.envelope, accepted7.eventBytes);
    const signed7 = issueHostedTestDelivery({ identity, envelope: accepted7.envelope, body: body7, now: new Date() });
    expect((await callRoute({ body: body7, token: signed7.token, peerPort })).status).toBe(200);
    writeCredential(8);
    const accepted8 = envelopeFor(messageEvent('evt_generation_8', 'om_generation_8'), { generation: 8, requestId: 'delivery_generation_8' });
    const body8 = marshalHostedTestEnvelope(accepted8.envelope, accepted8.eventBytes);
    const signed8 = issueHostedTestDelivery({ identity, envelope: accepted8.envelope, body: body8, now: new Date() });
    expect((await callRoute({ body: body8, token: signed8.token, peerPort })).status).toBe(200);

    // Even a rolled-back local snapshot cannot revive the previous generation.
    writeCredential(7);
    const stale = envelopeFor(messageEvent('evt_generation_stale', 'om_generation_stale'), { requestId: 'delivery_generation_stale' });
    const staleBody = marshalHostedTestEnvelope(stale.envelope, stale.eventBytes);
    const staleSigned = issueHostedTestDelivery({ identity, envelope: stale.envelope, body: staleBody, now: new Date() });
    expect((await callRoute({ body: staleBody, token: staleSigned.token, peerPort })).status).toBe(409);
    await flushEventWork();
    expect(handlers.handleNewTopic).toHaveBeenCalledTimes(2);
  });

  it('returns 503 retry after the hosted runtime closes and keeps secret canaries out of ingress', async () => {
    const handlers = makeHandlers();
    await startHostedIpc(handlers);
    const identity = hostedTestIdentity();
    const peerPort = installTunnelIdentity(identity);
    const fixture = envelopeFor(messageEvent('evt_closed'));
    const body = marshalHostedTestEnvelope(fixture.envelope, fixture.eventBytes);
    const signed = issueHostedTestDelivery({ identity, envelope: fixture.envelope, body, now: new Date() });
    for (const runtime of runtimes.splice(0)) runtime.close();
    const response = await callRoute({ body, token: signed.token, peerPort });
    expect(response.status).toBe(503);
    expect(JSON.parse(response.body)).toMatchObject({ status: 'retry', retryAfterMs: 500 });

    const observable = [
      ...vi.mocked(startLarkConnection).mock.calls,
      ...vi.mocked(logger.info).mock.calls,
      ...vi.mocked(logger.warn).mock.calls,
      ...vi.mocked(logger.error).mock.calls,
    ];
    expect(JSON.stringify(observable)).not.toContain(SECRET_CANARY);
    expect(vi.mocked(startLarkConnection)).not.toHaveBeenCalled();
  });
});
