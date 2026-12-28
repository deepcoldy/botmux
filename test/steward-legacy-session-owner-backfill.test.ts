import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LarkMessage } from '../src/types.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';

let tempDir: string;

vi.mock('../src/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      session: { ...actual.config.session, get dataDir() { return tempDir; } },
    },
  };
});

import {
  backfillLegacyStewardSessionOwnerFromVerifiedMessage,
  directLarkHumanMessageSender,
  planLegacyStewardSessionOwnerBackfill,
  type StewardOwnerAuthority,
  type StewardOwnerSessionMutation,
} from '../src/core/steward/legacy-session-owner-backfill.js';
import {
  createSession,
  getSession,
  getSessionFresh,
  init,
  mutateOwnedSessionsAtomically,
  updateSession,
} from '../src/services/session-store.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  setStewardHostService,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { StewardHostService } from '../src/core/steward/service.js';
import * as workerPool from '../src/core/worker-pool.js';
import { hasLegacySessionOwnerRecoveryHint, runStewardCommand, type StewardCommandDeps } from '../src/cli/steward-command.js';

const APP = 'cli_steward_legacy';
const CHAT = 'oc_steward_legacy';
const OWNER_OPEN = 'ou_owner';
const OWNER_UNION = 'on_owner';
const CAP = 'ab'.repeat(32);
const SECRET = 'steward-legacy-owner-test-secret';

function authority(overrides: Partial<StewardOwnerAuthority> = {}): StewardOwnerAuthority {
  return {
    steward: { enabled: true, chatId: CHAT },
    configuredOwner: { openId: OWNER_OPEN, unionId: OWNER_UNION },
    ...overrides,
  };
}

function inbound() {
  const data = {
    message: { message_id: 'om_owner_direct', chat_id: CHAT },
    sender: { sender_type: 'user', sender_id: { open_id: OWNER_OPEN, union_id: OWNER_UNION } },
  };
  const ctx = {
    chatId: CHAT, messageId: 'om_owner_direct', chatType: 'group', scope: 'chat', anchor: CHAT, larkAppId: APP,
  } as RoutingContext;
  const parsed = {
    messageId: 'om_owner_direct', senderId: OWNER_OPEN, senderUnionId: OWNER_UNION, senderType: 'user',
  } as LarkMessage;
  return { data, ctx, parsed };
}

function directSender(fixture = inbound(), options: { knownBot?: boolean; replay?: boolean } = {}) {
  return directLarkHumanMessageSender(fixture.data, fixture.ctx, fixture.parsed, {
    knownBot: options.knownBot ?? false, replay: options.replay ?? false,
  });
}

describe('legacy steward owner direct-message evidence', () => {
  it('accepts only an exact original human event and rejects replay/recovery or identity inconsistency', () => {
    expect(directSender()).toEqual({ openId: OWNER_OPEN, unionId: OWNER_UNION });
    expect(directSender(inbound(), { replay: true })).toBeUndefined();
    expect(directSender(inbound(), { knownBot: true })).toBeUndefined();

    const firstDurableAttempt = inbound();
    firstDurableAttempt.ctx.durablePrimaryDispatch = { attempt: 1, signal: new AbortController().signal };
    expect(directSender(firstDurableAttempt)).toEqual({ openId: OWNER_OPEN, unionId: OWNER_UNION });
    const durableRetry = inbound();
    durableRetry.ctx.durablePrimaryDispatch = { attempt: 2, signal: new AbortController().signal };
    expect(directSender(durableRetry)).toBeUndefined();

    const recovered = inbound();
    recovered.data = { ...recovered.data, __durableRecovery: { source: 'lark-history' } };
    expect(directSender(recovered)).toBeUndefined();

    const wrongMessage = inbound();
    wrongMessage.parsed.messageId = 'om_other';
    expect(directSender(wrongMessage)).toBeUndefined();
    const wrongChat = inbound();
    wrongChat.data.message.chat_id = 'oc_other';
    expect(directSender(wrongChat)).toBeUndefined();
    const changedPreparedIdentity = inbound();
    changedPreparedIdentity.parsed.senderUnionId = 'on_other';
    expect(directSender(changedPreparedIdentity)).toBeUndefined();
  });

  it.each([
    ['substitute', { substituteTrigger: {} }],
    ['personal bridge', { personalBridgeInbound: true }],
    ['personal substitute lane', { personalSubstituteSessionLane: 'owner' }],
    ['listener', { messageListener: {} }],
    ['cross-chat continuation', { crossChatThreadFollowUp: {} }],
    ['completion continuation', { completionProposalContinuation: true }],
    ['forward seed', { forwardSeedData: {} }],
    ['cascade reentry', { cascadeBodyReentry: true }],
    ['effort reentry', { effortTaskReentry: true }],
    ['dormant passthrough reentry', { dormantRawPassthroughReentry: {} }],
    ['ask-only answer', { askTextReplyOnly: true }],
    ['structured host input', { acceptedInput: {} }],
    ['session-group rebirth', { sessionGroupBirth: true }],
    ['history-gap delivery', { ingressGapDelivery: { createdAt: 1 } }],
    ['private intake', { oncallPrivateIntake: {} }],
    ['secretary route', { secretaryOrigin: {} }],
    ['meeting receiver route', { vcMeetingImTurnOrigin: {} }],
  ])('refuses to treat %s context as a direct owner message', (_name, marker) => {
    const fixture = inbound();
    Object.assign(fixture.ctx, marker);
    expect(directSender(fixture)).toBeUndefined();
  });

  it('rejects app/bot senders and malformed sender identities', () => {
    for (const senderType of ['app', 'bot', 'unknown']) {
      const fixture = inbound();
      fixture.data.sender.sender_type = senderType;
      fixture.parsed.senderType = senderType;
      expect(directSender(fixture)).toBeUndefined();
    }
    const malformedUnion = inbound();
    malformedUnion.data.sender.sender_id.union_id = 'not-a-union';
    malformedUnion.parsed.senderUnionId = 'not-a-union';
    expect(directSender(malformedUnion)).toBeUndefined();
  });
});

describe('legacy steward owner durable backfill and IPC recovery', () => {
  let active: any;
  let handle: IpcServerHandle;
  let listLocalSessions: ReturnType<typeof vi.fn>;
  let send: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'steward-legacy-owner-'));
    init(APP);
    const session = createSession(CHAT, CHAT, 'legacy steward', 'group', 'chat', { source: 'external' });
    session.larkAppId = APP;
    session.ownerOpenId = undefined;
    session.ownerUnionId = undefined;
    updateSession(session);
    active = {
      session, larkAppId: APP, chatId: CHAT,
      managedTurnOrigin: { capability: CAP, turnId: 'turn_current' },
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === active.session.sessionId ? active : undefined);
    listLocalSessions = vi.fn(async () => []);
    send = vi.fn(async () => ({ ok: true, messageId: 'om_sent' }));
    setStewardHostService(new StewardHostService({
      bot: () => ({ larkAppId: APP, larkAppSecret: '', steward: { enabled: true, chatId: CHAT } }),
      owner: () => ({ openId: OWNER_OPEN, unionId: OWNER_UNION }),
      localMachineId: () => 'machine_local',
      listLocalSessions,
      readLocalSessionMessages: async () => ({ status: 404, body: { ok: false, error: 'session_not_found' } }),
      platformCredentialsUrl: () => null,
      send,
    }));
    setLarkAppId(APP);
    setIpcAuthSecret(SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    await handle.close();
    setStewardHostService(undefined);
    setIpcAuthSecret(null);
    setLarkAppId('');
    vi.restoreAllMocks();
    init(APP);
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function post(body: Record<string, unknown> = {}) {
    const sessionId = active.session.sessionId;
    const path = `/api/sessions/${sessionId}/steward`;
    const headers = new Headers({ 'content-type': 'application/json' });
    const signed = daemonIpcAuthHeaders({ secret: SECRET, port: handle.port, method: 'POST', path });
    signed.forEach((value, key) => headers.set(key, value));
    return fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST', headers,
      body: JSON.stringify({ action: 'sessions', originCapability: CAP, originTurnId: 'turn_current', ...body }),
    });
  }

  function performBackfill(options: {
    fixture?: ReturnType<typeof inbound>;
    knownBot?: boolean;
    replay?: boolean;
    readAuthority?: () => StewardOwnerAuthority;
    mutate?: StewardOwnerSessionMutation;
  } = {}) {
    const sender = directSender(options.fixture ?? inbound(), options);
    return backfillLegacyStewardSessionOwnerFromVerifiedMessage({
      session: active.session,
      chatId: active.chatId,
      larkAppId: APP,
      sender,
      readAuthority: options.readAuthority ?? (() => authority()),
      mutate: options.mutate ?? mutateOwnedSessionsAtomically,
    });
  }

  function persistedOwner() {
    const persisted = getSessionFresh(active.session.sessionId);
    return { openId: persisted?.ownerOpenId, unionId: persisted?.ownerUnionId };
  }

  it('stays fail closed before a direct owner message, including scheduled and replay turns', async () => {
    const before = await post();
    expect(before.status).toBe(403);
    expect(await before.json()).toMatchObject({ ok: false, error: 'owner_identity_unavailable' });

    // Scheduled/background callers have no original human-message evidence.
    expect(backfillLegacyStewardSessionOwnerFromVerifiedMessage({
      session: active.session, chatId: CHAT, larkAppId: APP, sender: undefined,
      readAuthority: () => authority(), mutate: mutateOwnedSessionsAtomically,
    })).toBeUndefined();
    const continued = inbound();
    continued.ctx.completionProposalContinuation = true;
    expect(performBackfill({ fixture: continued })).toBeUndefined();
    expect(performBackfill({ replay: true })).toBeUndefined();
    const durableRetry = inbound();
    durableRetry.ctx.durablePrimaryDispatch = { attempt: 2, signal: new AbortController().signal };
    expect(performBackfill({ fixture: durableRetry })).toBeUndefined();
    expect(persistedOwner()).toEqual({ openId: undefined, unionId: undefined });

    const after = await post();
    expect(after.status).toBe(403);
    expect(await after.json()).toMatchObject({ error: 'owner_identity_unavailable' });
    expect(listLocalSessions).not.toHaveBeenCalled();
  });

  it('does not write for a non-owner human, an app sender or a known peer bot', () => {
    const stranger = inbound();
    stranger.data.sender.sender_id = { open_id: 'ou_stranger', union_id: undefined as unknown as string };
    stranger.parsed.senderId = 'ou_stranger';
    stranger.parsed.senderUnionId = undefined;
    expect(performBackfill({ fixture: stranger })).toBeUndefined();

    const app = inbound();
    app.data.sender.sender_type = 'app';
    app.parsed.senderType = 'app';
    expect(performBackfill({ fixture: app })).toBeUndefined();

    const peer = inbound();
    expect(performBackfill({ fixture: peer, knownBot: true })).toBeUndefined();
    expect(persistedOwner()).toEqual({ openId: undefined, unionId: undefined });
  });

  it('persists both IDs on a direct owner message and restores sessions/send-as-owner after reload', async () => {
    expect(performBackfill()).toEqual({ ownerOpenId: OWNER_OPEN, ownerUnionId: OWNER_UNION });
    expect(active.session.ownerOpenId).toBe(OWNER_OPEN);
    expect(active.session.ownerUnionId).toBe(OWNER_UNION);
    expect(persistedOwner()).toEqual({ openId: OWNER_OPEN, unionId: OWNER_UNION });

    const sessions = await post();
    expect(sessions.status).toBe(200);
    expect(await sessions.json()).toMatchObject({ ok: true, sessions: [] });
    const sent = await post({
      action: 'send-as-owner', text: 'after repair', chatId: 'oc_target', replyInThread: false,
      mentions: [], clientRequestId: 'legacy-owner-repair',
    });
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ ok: true, messageId: 'om_sent' });

    const sessionId = active.session.sessionId;
    init(APP);
    active.session = getSession(sessionId);
    expect(active.session.ownerOpenId).toBe(OWNER_OPEN);
    expect(active.session.ownerUnionId).toBe(OWNER_UNION);
    const scheduledInspection = await post();
    expect(scheduledInspection.status).toBe(200);
    expect(await scheduledInspection.json()).toMatchObject({ ok: true, sessions: [] });
  });

  it('never overwrites a different persisted owner and keeps session_owner_mismatch', async () => {
    active.session.ownerOpenId = 'ou_other';
    active.session.ownerUnionId = 'on_other';
    updateSession(active.session);
    expect(performBackfill()).toBeUndefined();
    expect(persistedOwner()).toEqual({ openId: 'ou_other', unionId: 'on_other' });
    const response = await post();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, error: 'session_owner_mismatch' });
  });

  it('leaves an ownerless session outside the enabled steward chat untouched', () => {
    active.chatId = 'oc_ordinary';
    active.session.chatId = 'oc_ordinary';
    updateSession(active.session);
    expect(performBackfill()).toBeUndefined();
    expect(persistedOwner()).toEqual({ openId: undefined, unionId: undefined });

    active.chatId = CHAT;
    active.session.chatId = CHAT;
    updateSession(active.session);
    expect(performBackfill({ readAuthority: () => authority({ steward: { enabled: false, chatId: CHAT } }) })).toBeUndefined();
    expect(persistedOwner()).toEqual({ openId: undefined, unionId: undefined });
  });

  it('completes only a missing union_id for the already matching owner', () => {
    active.session.ownerOpenId = OWNER_OPEN;
    active.session.ownerUnionId = undefined;
    updateSession(active.session);
    const withoutEventUnion = inbound();
    withoutEventUnion.data.sender.sender_id.union_id = undefined as unknown as string;
    withoutEventUnion.parsed.senderUnionId = undefined;
    expect(performBackfill({ fixture: withoutEventUnion })).toEqual({
      ownerOpenId: OWNER_OPEN, ownerUnionId: OWNER_UNION,
    });
    expect(persistedOwner()).toEqual({ openId: OWNER_OPEN, unionId: OWNER_UNION });
  });

  it('refuses conflicting union evidence and never converts a union-only row', () => {
    const conflict = inbound();
    conflict.data.sender.sender_id.union_id = 'on_other';
    conflict.parsed.senderUnionId = 'on_other';
    expect(performBackfill({ fixture: conflict })).toBeUndefined();

    active.session.ownerOpenId = undefined;
    active.session.ownerUnionId = OWNER_UNION;
    updateSession(active.session);
    expect(performBackfill()).toBeUndefined();
    expect(persistedOwner()).toEqual({ openId: undefined, unionId: OWNER_UNION });
  });

  it('rechecks current authority in the durable transaction and exposes no memory-only repair', () => {
    let reads = 0;
    expect(performBackfill({
      readAuthority: () => ++reads === 1
        ? authority()
        : authority({ configuredOwner: { openId: 'ou_new_owner', unionId: 'on_new_owner' } }),
    })).toBeUndefined();
    expect(persistedOwner()).toEqual({ openId: undefined, unionId: undefined });

    expect(() => performBackfill({
      mutate: (() => { throw new Error('injected write failure'); }) as StewardOwnerSessionMutation,
    })).toThrow('injected write failure');
    expect(active.session.ownerOpenId).toBeUndefined();
    expect(active.session.ownerUnionId).toBeUndefined();
    expect(persistedOwner()).toEqual({ openId: undefined, unionId: undefined });
  });

  it('keeps the pure plan narrow for missing chat configuration and existing mismatches', () => {
    const session = { chatId: CHAT, ownerOpenId: 'ou_other', ownerUnionId: undefined };
    expect(planLegacyStewardSessionOwnerBackfill({
      session, chatId: CHAT, sender: { openId: OWNER_OPEN, unionId: OWNER_UNION }, authority: authority(),
    })).toBeUndefined();
    expect(planLegacyStewardSessionOwnerBackfill({
      session: { chatId: CHAT }, chatId: CHAT, sender: { openId: OWNER_OPEN },
      authority: authority({ steward: { enabled: true } }),
    })).toBeUndefined();
  });
});

describe('owner_identity_unavailable CLI diagnosis', () => {
  function cliFixture(details: Record<string, unknown> = {}) {
    let stdout = '';
    let stderr = '';
    const deps: StewardCommandDeps = {
      resolveSession: async () => ({ sessionId: 'sess_steward', ipcPort: 1234 }),
      post: async () => Response.json({ ok: false, error: 'owner_identity_unavailable', ...details }, { status: 403 }),
      readFile: () => '',
      readStdin: async () => '',
      write: text => { stdout += text; },
      writeError: text => { stderr += text; },
    };
    return { deps, stdout: () => stdout, stderr: () => stderr };
  }

  it('selects the legacy recovery hint only by the session-ownerless reason and preserves JSON details', async () => {
    const ownerless = { error: 'owner_identity_unavailable', reason: 'session_owner_unavailable' };
    expect(hasLegacySessionOwnerRecoveryHint(ownerless)).toBe(true);
    expect(hasLegacySessionOwnerRecoveryHint({ error: 'owner_identity_unavailable' })).toBe(false);
    expect(hasLegacySessionOwnerRecoveryHint({ error: 'owner_identity_unavailable', reason: 'current_owner_unavailable' })).toBe(false);

    const human = cliFixture({ reason: 'session_owner_unavailable' });
    const otherFailure = cliFixture();
    expect(await runStewardCommand(['sessions'], human.deps)).toBe(1);
    expect(await runStewardCommand(['sessions'], otherFailure.deps)).toBe(1);
    // Behavior contract: the structured ownerless reason selects an additional
    // recovery path; unrelated identity failures do not inherit that path.
    expect(human.stderr()).not.toEqual(otherFailure.stderr());

    const json = cliFixture({ reason: 'session_owner_unavailable' });
    expect(await runStewardCommand(['sessions', '--json'], json.deps)).toBe(1);
    expect(JSON.parse(json.stdout())).toEqual({
      ok: false, error: 'owner_identity_unavailable', reason: 'session_owner_unavailable', status: 403,
    });
    expect(json.stderr()).toBe('');

    const otherJson = cliFixture();
    expect(await runStewardCommand(['sessions', '--json'], otherJson.deps)).toBe(1);
    expect(JSON.parse(otherJson.stdout())).toEqual({ ok: false, error: 'owner_identity_unavailable', status: 403 });
  });
});
