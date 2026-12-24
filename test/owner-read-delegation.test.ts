import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OWNER_READ_DELEGATION_DOMAIN,
  OWNER_READ_DELEGATION_MAX_AGE_MS,
  clearOwnerReadTurnDelegations,
  getOwnerReadTurnDelegation,
  isReadOnlyOwnerReadRequest,
  mintOwnerReadDelegation,
  normalizeOwnerReadDelegationConfig,
  ownerReadDelegationAuditLine,
  ownerReadDelegationEnabledForWorker,
  ownerDocumentEditEnabledForWorker,
  ownerDocumentEditRequestDecision,
  rememberOwnerReadTurnDelegation,
  resolveOwnerReadTurn,
  signOwnerReadDelegation,
  verifyOwnerReadDelegation,
  verifyWorkerOwnerReadDelegation,
  type OwnerReadDelegationGlobalConfig,
  type OwnerReadTurnIdentity,
} from '../src/core/owner-read-delegation.js';
import { executeOwnerReadLarkToolRequest, validateLarkToolProxyRequest } from '../src/core/lark-tool-proxy.js';
import { parseLarkToolInvocation } from '../src/core/lark-tool-command.js';
import { clearAllSessionIdentities } from '../src/core/cli-identity.js';

const ROUTER_APP = 'cli_router';
const WORKER_APP = 'cli_worker';
const MANAGED_APP = 'cli_managed';
const OWNER_UNION = 'on_owner_union';
const OWNER_OPEN = 'ou_owner';
const CHAT = 'oc_worker_chat';
const TURN = 'sa-init:T-30:1000';
const SECRET = 'unit-test-signing-secret';

const config: OwnerReadDelegationGlobalConfig = {
  enabled: true,
  allowedWorkerAppIds: [WORKER_APP],
  managedProfileAppId: MANAGED_APP,
};

const payload = {
  domain: OWNER_READ_DELEGATION_DOMAIN,
  routerAppId: ROUTER_APP,
  routerTurnId: 'om_router_turn',
  ticketId: 'T-30',
  turnId: TURN,
  workerAppId: WORKER_APP,
  workerChatId: CHAT,
  workerThreadRoot: 'om_thread_root',
  requesterUnionId: OWNER_UNION,
  issuedAt: 1_000_000,
};

const identity = (overrides: Partial<OwnerReadTurnIdentity> = {}): OwnerReadTurnIdentity => ({
  workerAppId: WORKER_APP,
  ownerOpenId: OWNER_OPEN,
  ownerUnionId: OWNER_UNION,
  routerAppId: ROUTER_APP,
  routerTurnId: 'om_router_turn',
  ticketId: 'T-30',
  turnId: TURN,
  workerChatId: CHAT,
  workerThreadRoot: 'om_thread_root',
  managedProfileAppId: MANAGED_APP,
  issuedAt: Date.now(),
  source: 'delegated',
  ...overrides,
});

afterEach(() => { vi.restoreAllMocks(); });

describe('owner read delegation policy', () => {
  it('is off unless explicitly enabled with both an allowlist and a managed profile app', () => {
    expect(normalizeOwnerReadDelegationConfig(undefined)).toBeUndefined();
    expect(normalizeOwnerReadDelegationConfig(null)).toBeUndefined();
    expect(normalizeOwnerReadDelegationConfig([])).toBeUndefined();
    expect(normalizeOwnerReadDelegationConfig({ enabled: 'yes' })).toBeUndefined();
    expect(normalizeOwnerReadDelegationConfig({
      enabled: true,
      allowedWorkerAppIds: ['cli_ok', 'cli_ok', 'bad app', 42],
      managedProfileAppId: 'cli_managed',
    })).toEqual({ enabled: true, allowedWorkerAppIds: ['cli_ok'], managedProfileAppId: 'cli_managed' });
    expect(normalizeOwnerReadDelegationConfig({
      enabled: true, allowedWorkerAppIds: [], managedProfileAppId: 'not-an-app',
    })).toEqual({ enabled: true });
    expect(ownerReadDelegationEnabledForWorker({ enabled: true, managedProfileAppId: MANAGED_APP }, WORKER_APP)).toBe(false);
    expect(ownerReadDelegationEnabledForWorker({ ...config, enabled: false }, WORKER_APP)).toBe(false);
    expect(ownerReadDelegationEnabledForWorker(config, 'cli_other')).toBe(false);
    expect(ownerReadDelegationEnabledForWorker(config, WORKER_APP)).toBe(true);
    expect(ownerDocumentEditEnabledForWorker(config, WORKER_APP)).toBe(true);
    expect(ownerDocumentEditEnabledForWorker(config, 'cli_other')).toBe(false);
    expect(ownerDocumentEditEnabledForWorker({ ...config, enabled: false }, WORKER_APP)).toBe(false);
  });
});

describe('signed owner read delegation', () => {
  it('round-trips a valid delegation and rejects tampering, wrong secrets, malformed payloads and expiry', () => {
    const signed = signOwnerReadDelegation(SECRET, payload);
    expect(verifyOwnerReadDelegation(SECRET, signed, 1_000_000)).toEqual(payload);
    expect(verifyOwnerReadDelegation('other-secret', signed, 1_000_000)).toBeUndefined();
    expect(verifyOwnerReadDelegation(SECRET, { ...signed, signature: signed.signature.slice(0, -1) + 'A' }, 1_000_000)).toBeUndefined();
    expect(verifyOwnerReadDelegation(SECRET, { ...signed, payload: { ...signed.payload, ticketId: 'T-31' } }, 1_000_000)).toBeUndefined();
    expect(verifyOwnerReadDelegation(SECRET, { ...signed, payload: { ...signed.payload, extra: true } }, 1_000_000)).toBeUndefined();
    expect(verifyOwnerReadDelegation(SECRET, signed, payload.issuedAt + OWNER_READ_DELEGATION_MAX_AGE_MS + 1)).toBeUndefined();
    expect(verifyOwnerReadDelegation(SECRET, signed, payload.issuedAt - 6 * 60_000)).toBeUndefined();
    expect(verifyOwnerReadDelegation('', signed, 1_000_000)).toBeUndefined();
    expect(verifyOwnerReadDelegation(SECRET, null, 1_000_000)).toBeUndefined();
  });

  it('mints only for the Router Owner and an allowlisted worker, resolving the Owner union id', async () => {
    const resolveUnionId = vi.fn().mockResolvedValue(OWNER_UNION);
    const minted = await mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerSessionId: 'router-session',
      routerTurnId: 'om_router_turn', ticketId: 'T-30', turnId: TURN, workerAppId: WORKER_APP,
      workerChatId: CHAT, workerThreadRoot: 'om_thread_root', requesterOpenId: OWNER_OPEN,
      routerOwnerOpenId: OWNER_OPEN, resolveUnionId, now: payload.issuedAt,
    });
    expect(minted?.payload).toEqual({ ...payload, routerSessionId: 'router-session' });
    expect(resolveUnionId).toHaveBeenCalledWith(ROUTER_APP, OWNER_OPEN);

    await expect(mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn', ticketId: 'T-30',
      turnId: TURN, workerAppId: WORKER_APP, workerChatId: CHAT, requesterOpenId: 'ou_other',
      routerOwnerOpenId: OWNER_OPEN, resolveUnionId,
    })).resolves.toBeUndefined();
    await expect(mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn', ticketId: 'T-30',
      turnId: TURN, workerAppId: 'cli_other', workerChatId: CHAT, requesterOpenId: OWNER_OPEN,
      routerOwnerOpenId: OWNER_OPEN, resolveUnionId,
    })).resolves.toBeUndefined();
    await expect(mintOwnerReadDelegation({
      secret: SECRET, config: { ...config, enabled: false }, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn',
      ticketId: 'T-30', turnId: TURN, workerAppId: WORKER_APP, workerChatId: CHAT, requesterOpenId: OWNER_OPEN,
      routerOwnerOpenId: OWNER_OPEN, resolveUnionId,
    })).resolves.toBeUndefined();
    await expect(mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn', ticketId: 'T-30',
      turnId: TURN, workerAppId: WORKER_APP, workerChatId: CHAT, requesterOpenId: OWNER_OPEN,
      routerOwnerOpenId: OWNER_OPEN, resolveUnionId: vi.fn().mockRejectedValue(new Error('network')),
    })).resolves.toBeUndefined();
    await expect(mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn', ticketId: 'T-30',
      turnId: TURN, workerAppId: WORKER_APP, workerChatId: CHAT, requesterOpenId: OWNER_OPEN,
      routerOwnerOpenId: OWNER_OPEN, resolveUnionId: vi.fn().mockResolvedValue('not-a-union'),
    })).resolves.toBeUndefined();
  });

  it('mints a document edit grant only when the policy enables it for the allowlisted Owner turn', async () => {
    const resolveUnionId = vi.fn().mockResolvedValue(OWNER_UNION);
    const minted = await mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn',
      ticketId: 'T-30', turnId: TURN, workerAppId: WORKER_APP, workerChatId: CHAT,
      workerThreadRoot: 'om_thread_root', requesterOpenId: OWNER_OPEN, routerOwnerOpenId: OWNER_OPEN,
      documentEdit: { documentId: 'doc_target_1' }, resolveUnionId, now: payload.issuedAt,
    });
    expect(minted?.payload).toMatchObject({ ...payload, documentEdit: { documentId: 'doc_target_1', operations: ['docs +update'] } });

    // A read-only task (no document edit scope from the Owner) never carries an edit grant.
    const readOnly = await mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn',
      ticketId: 'T-30', turnId: TURN, workerAppId: WORKER_APP, workerChatId: CHAT,
      workerThreadRoot: 'om_thread_root', requesterOpenId: OWNER_OPEN, routerOwnerOpenId: OWNER_OPEN,
      resolveUnionId, now: payload.issuedAt,
    });
    expect(readOnly?.payload.documentEdit).toBeUndefined();

    // Invalid document id or non-Owner request cannot mint an edit grant.
    await expect(mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn',
      ticketId: 'T-30', turnId: TURN, workerAppId: WORKER_APP, workerChatId: CHAT,
      requesterOpenId: OWNER_OPEN, routerOwnerOpenId: OWNER_OPEN,
      documentEdit: { documentId: 'bad doc id' }, resolveUnionId, now: payload.issuedAt,
    })).resolves.toBeUndefined();
    await expect(mintOwnerReadDelegation({
      secret: SECRET, config, routerAppId: ROUTER_APP, routerTurnId: 'om_router_turn',
      ticketId: 'T-30', turnId: TURN, workerAppId: WORKER_APP, workerChatId: CHAT,
      requesterOpenId: 'ou_other', routerOwnerOpenId: OWNER_OPEN,
      documentEdit: { documentId: 'doc_target_1' }, resolveUnionId, now: payload.issuedAt,
    })).resolves.toBeUndefined();
  });

  it('verifies the exact worker delivery binding and rejects non-owners, other workers and expired delegations', async () => {
    const signed = signOwnerReadDelegation(SECRET, payload);
    const base = {
      secret: SECRET, config, raw: signed, workerAppId: WORKER_APP, ticketId: 'T-30', turnId: TURN,
      workerChatId: CHAT, workerThreadRoot: 'om_thread_root', workerOwnerOpenId: OWNER_OPEN,
      workerOwnerUnionMatches: async (unionId: string) => unionId === OWNER_UNION, now: payload.issuedAt,
    };
    const accepted = await verifyWorkerOwnerReadDelegation(base);
    expect(accepted).toMatchObject({ ok: true, identity: {
      workerAppId: WORKER_APP, ownerOpenId: OWNER_OPEN, ownerUnionId: OWNER_UNION,
      managedProfileAppId: MANAGED_APP, source: 'delegated',
    } });
    await expect(verifyWorkerOwnerReadDelegation({ ...base, config: { ...config, enabled: false } }))
      .resolves.toEqual({ ok: false, reason: 'policy_off' });
    await expect(verifyWorkerOwnerReadDelegation({ ...base, config: { ...config, allowedWorkerAppIds: ['cli_other'] } }))
      .resolves.toEqual({ ok: false, reason: 'worker_not_allowed' });
    await expect(verifyWorkerOwnerReadDelegation({ ...base, raw: { ...signed, signature: 'x' } }))
      .resolves.toEqual({ ok: false, reason: 'invalid_delegation' });
    for (const mismatch of [{ ticketId: 'T-31' }, { turnId: 'other' },
      { workerChatId: 'oc_other' }, { workerThreadRoot: 'om_other' }]) {
      await expect(verifyWorkerOwnerReadDelegation({ ...base, ...mismatch }))
        .resolves.toEqual({ ok: false, reason: 'binding_mismatch' });
    }
    await expect(verifyWorkerOwnerReadDelegation({ ...base, workerAppId: 'cli_other' }))
      .resolves.toEqual({ ok: false, reason: 'worker_not_allowed' });
    await expect(verifyWorkerOwnerReadDelegation({ ...base,
      config: { ...config, allowedWorkerAppIds: [WORKER_APP, 'cli_other'] }, workerAppId: 'cli_other' }))
      .resolves.toEqual({ ok: false, reason: 'binding_mismatch' });
    await expect(verifyWorkerOwnerReadDelegation({ ...base, workerOwnerOpenId: undefined }))
      .resolves.toEqual({ ok: false, reason: 'owner_unresolved' });
    await expect(verifyWorkerOwnerReadDelegation({ ...base, workerOwnerUnionMatches: async () => false }))
      .resolves.toEqual({ ok: false, reason: 'requester_not_owner' });
    await expect(verifyWorkerOwnerReadDelegation({ ...base, workerOwnerUnionMatches: async () => { throw new Error('boom'); } }))
      .resolves.toEqual({ ok: false, reason: 'requester_not_owner' });
    await expect(verifyWorkerOwnerReadDelegation({ ...base, now: payload.issuedAt + OWNER_READ_DELEGATION_MAX_AGE_MS + 1 }))
      .resolves.toEqual({ ok: false, reason: 'invalid_delegation' });

    const editSigned = signOwnerReadDelegation(SECRET, {
      ...payload, documentEdit: { documentId: 'doc_target_1', operations: ['docs +update'] },
    });
    const editAccepted = await verifyWorkerOwnerReadDelegation({
      ...base, raw: editSigned, config,
    });
    expect(editAccepted).toMatchObject({ ok: true, identity: {
      documentEdit: { documentId: 'doc_target_1', operations: ['docs +update'] },
    } });
    await expect(verifyWorkerOwnerReadDelegation({
      ...base, raw: editSigned, workerAppId: WORKER_APP,
      config: { ...config, allowedWorkerAppIds: ['cli_other'] },
    })).resolves.toEqual({ ok: false, reason: 'worker_not_allowed' });
  });
});

describe('per-turn daemon delegation store', () => {
  it('isolates delegations by data dir, session and exact turn, and clears them explicitly', () => {
    const root = mkdtempSync(join(tmpdir(), 'owner-read-store-'));
    const dir = join(root, 'real');
    mkdirSync(dir);
    symlinkSync(dir, join(root, 'link'));
    try {
    const record = identity();
    rememberOwnerReadTurnDelegation(dir, 'session-a', TURN, record);
    expect(getOwnerReadTurnDelegation(dir, 'session-a', TURN)).toEqual(record);
    expect(getOwnerReadTurnDelegation(dir, 'session-b', TURN)).toBeUndefined();
    expect(getOwnerReadTurnDelegation(dir, 'session-a', 'sa-init:T-30:2000')).toBeUndefined();
    expect(getOwnerReadTurnDelegation(dir, 'session-a', TURN)?.turnId).toBe(TURN);
    // A new turn never inherits the previous turn's identity.
    rememberOwnerReadTurnDelegation(dir, 'session-a', 'sa-init:T-30:2000', identity({ turnId: 'sa-init:T-30:2000' }));
    expect(getOwnerReadTurnDelegation(dir, 'session-a', 'sa-init:T-30:2000')?.turnId).toBe('sa-init:T-30:2000');
    // Clearing one turn leaves the other.
    rememberOwnerReadTurnDelegation(dir, 'session-a', TURN, undefined);
    expect(getOwnerReadTurnDelegation(dir, 'session-a', TURN)).toBeUndefined();
    expect(getOwnerReadTurnDelegation(dir, 'session-a', 'sa-init:T-30:2000')).toBeDefined();
    clearOwnerReadTurnDelegations(dir, 'session-a');
    expect(getOwnerReadTurnDelegation(dir, 'session-a', 'sa-init:T-30:2000')).toBeUndefined();
    // A symlinked spelling of the same data dir resolves to the same key.
    expect(getOwnerReadTurnDelegation(join(root, 'link'), 'session-a', TURN)).toBeUndefined();
    const linkedRecord = identity();
    rememberOwnerReadTurnDelegation(join(root, 'link'), 'session-a', TURN, linkedRecord);
    expect(getOwnerReadTurnDelegation(dir, 'session-a', TURN)).toEqual(linkedRecord);
    // Daemon session teardown clears the in-memory owner-read table as well.
    clearAllSessionIdentities(dir, 'session-a');
    expect(getOwnerReadTurnDelegation(dir, 'session-a', TURN)).toBeUndefined();
    } finally {
      clearOwnerReadTurnDelegations(dir, 'session-a');
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('resolveOwnerReadTurn', () => {
  const base = {
    config,
    workerAppId: WORKER_APP,
    workerChatId: CHAT,
    ownerOpenId: OWNER_OPEN,
    turnId: TURN,
    workerOwnerUnionMatches: async (unionId: string) => unionId === OWNER_UNION,
    resolveOwnerUnionId: async (openId: string) => openId === OWNER_OPEN ? OWNER_UNION : null,
  };
  const ownerLive = {
    callerOpenId: OWNER_OPEN,
    trustedCaller: { senderType: 'user', requestUserOpenId: OWNER_OPEN },
    speakers: [{ openId: OWNER_OPEN }],
  };
  const delegatedLive = { trustedCaller: null as null, speakers: [] as { openId: string }[] };

  it('refuses when the policy or worker allowlist does not apply or the Owner is unresolved', async () => {
    await expect(resolveOwnerReadTurn({ ...base, config: { ...config, enabled: false }, liveOrigin: ownerLive }))
      .resolves.toEqual({ ok: false, reason: 'policy_off' });
    await expect(resolveOwnerReadTurn({ ...base, config: { ...config, allowedWorkerAppIds: ['cli_other'] }, liveOrigin: ownerLive }))
      .resolves.toEqual({ ok: false, reason: 'worker_not_allowed' });
    await expect(resolveOwnerReadTurn({ ...base, ownerOpenId: undefined, liveOrigin: ownerLive }))
      .resolves.toEqual({ ok: false, reason: 'owner_unresolved' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: undefined }))
      .resolves.toEqual({ ok: false, reason: 'provenance_incomplete' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: { ...ownerLive, provenanceIncomplete: true } }))
      .resolves.toEqual({ ok: false, reason: 'provenance_incomplete' });
  });

  it('allows a direct human Owner turn and refuses other speakers, other requesters and bot-only callers', async () => {
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: ownerLive })).resolves.toMatchObject({
      ok: true, source: 'owner_turn', identity: { ownerOpenId: OWNER_OPEN, ownerUnionId: OWNER_UNION },
    });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: { ...ownerLive, speakers: [{ openId: 'ou_other' }] } }))
      .resolves.toEqual({ ok: false, reason: 'other_speaker' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: { ...ownerLive,
      trustedCaller: { senderType: 'user', requestUserOpenId: 'ou_other' } } }))
      .resolves.toEqual({ ok: false, reason: 'requester_not_owner' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: { ...ownerLive, callerOpenId: 'ou_other' } }))
      .resolves.toEqual({ ok: false, reason: 'requester_not_owner' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: { callerOpenId: OWNER_OPEN, trustedCaller: { senderType: 'bot' }, speakers: [] } }))
      .resolves.toEqual({ ok: false, reason: 'no_requester' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: { trustedCaller: { senderType: 'user', requestUserOpenId: OWNER_OPEN }, speakers: [] } }))
      .resolves.toEqual({ ok: false, reason: 'no_requester' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: ownerLive, resolveOwnerUnionId: async () => null }))
      .resolves.toEqual({ ok: false, reason: 'owner_unresolved' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: ownerLive, workerOwnerUnionMatches: async () => false }))
      .resolves.toEqual({ ok: false, reason: 'requester_not_owner' });
  });

  it('accepts only the exact stored delegation for a delegated worker turn and refuses mismatches', async () => {
    const record = identity();
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: delegatedLive, delegatedRecord: record }))
      .resolves.toMatchObject({ ok: true, source: 'delegated', identity: record });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: ownerLive, delegatedRecord: record }))
      .resolves.toMatchObject({ ok: true, source: 'delegated' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: delegatedLive, delegatedRecord: record, hasDispatchDelegation: true }))
      .resolves.toEqual({ ok: false, reason: 'delegation_mismatch' });
    for (const mismatch of [
      { workerAppId: 'cli_other' }, { workerChatId: 'oc_other' }, { ownerOpenId: 'ou_other' },
      { turnId: 'other' }, { managedProfileAppId: 'cli_other' },
    ]) {
      await expect(resolveOwnerReadTurn({ ...base, liveOrigin: delegatedLive, delegatedRecord: { ...record, ...mismatch } }))
        .resolves.toEqual({ ok: false, reason: 'delegation_mismatch' });
    }
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: delegatedLive, delegatedRecord: record,
      workerOwnerUnionMatches: async () => false }))
      .resolves.toEqual({ ok: false, reason: 'requester_not_owner' });
    // A later human other than the Owner speaking into the delegated turn ends it.
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: { ...delegatedLive, speakers: [{ openId: 'ou_other' }] },
      delegatedRecord: record })).resolves.toEqual({ ok: false, reason: 'other_speaker' });
    // A delegation stored for a different turn is not accepted for this turn.
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: delegatedLive,
      delegatedRecord: identity({ turnId: 'sa-init:T-30:2000' }) }))
      .resolves.toEqual({ ok: false, reason: 'delegation_mismatch' });
    // An expired stored delegation is refused on every later IPC request.
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: delegatedLive,
      delegatedRecord: identity({ issuedAt: Date.now() - OWNER_READ_DELEGATION_MAX_AGE_MS - 1 }) }))
      .resolves.toEqual({ ok: false, reason: 'delegation_expired' });
    // Super-Agent synthetic Owner provenance cannot replace the signed requester.
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: ownerLive, requireSignedDelegation: true }))
      .resolves.toEqual({ ok: false, reason: 'delegation_mismatch' });
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: ownerLive, delegatedRecord: record, requireSignedDelegation: true }))
      .resolves.toMatchObject({ ok: true, source: 'delegated' });
    // No delegation and no live requester keeps the strict refusal.
    await expect(resolveOwnerReadTurn({ ...base, liveOrigin: delegatedLive }))
      .resolves.toEqual({ ok: false, reason: 'no_requester' });
  });
});

describe('read-only Owner read proxy boundary', () => {
  it('allows GET/HEAD and known read-only POST search/fetch endpoints, and refuses writes', () => {
    for (const request of [
      { method: 'GET', path: '/open-apis/im/v1/messages?container_id=oc_x&container_id_type=chat' },
      { method: 'HEAD', path: '/open-apis/docx/v1/documents/abc' },
      { method: 'POST', path: '/open-apis/docs_ai/v1/documents/abc/fetch' },
      { method: 'POST', path: '/open-apis/contact/v3/users/search?page_size=20' },
      { method: 'POST', path: '/open-apis/im/v1/messages/search' },
      { method: 'POST', path: '/open-apis/im/v1/messages/read_status' },
      { method: 'POST', path: '/open-apis/im/v2/chats/search?page_size=20' },
      { method: 'POST', path: '/open-apis/im/v1/messages/reactions/batch_query' },
      { method: 'POST', path: '/open-apis/im/v1/chats/batch_query' },
      { method: 'POST', path: '/open-apis/bitable/v1/apps/app/tables/tbl/records/search' },
      { method: 'POST', path: '/open-apis/wiki/v2/spaces/1/nodes/search' },
      { method: 'POST', path: '/open-apis/suite/docs-api/search/object' },
    ]) {
      expect(isReadOnlyOwnerReadRequest(request), JSON.stringify(request)).toBe(true);
    }
    for (const request of [
      { method: 'POST', path: '/open-apis/im/v1/messages' },
      { method: 'POST', path: '/open-apis/docs_ai/v1/documents/abc/fetch/extra' },
      { method: 'POST', path: '/open-apis/im/v1/messages/read_status/extra' },
      { method: 'POST', path: '/open-apis/im/v2/chats/search/extra' },
      { method: 'PUT', path: '/open-apis/docx/v1/documents/abc' },
      { method: 'PATCH', path: '/open-apis/im/v1/messages/om_1' },
      { method: 'DELETE', path: '/open-apis/im/v1/messages/om_1' },
      { method: 'OPTIONS', path: '/open-apis/im/v1/messages' },
    ]) {
      expect(isReadOnlyOwnerReadRequest(request), JSON.stringify(request)).toBe(false);
    }
  });

  it('allows only targeted document edit requests for the granted document and refuses everything else', () => {
    const grant = { documentId: 'doc_target_1', operations: ['docs +update'] as ['docs +update'] };
    for (const request of [
      { method: 'GET', path: '/open-apis/docx/v1/documents/doc_target_1' },
      { method: 'POST', path: '/open-apis/docx/v1/documents/doc_target_1/blocks/blk_1/children' },
      { method: 'PATCH', path: '/open-apis/docx/v1/documents/doc_target_1/blocks/blk_1' },
      { method: 'PATCH', path: '/open-apis/docx/v1/documents/doc_target_1/blocks/batch_update' },
      { method: 'DELETE', path: '/open-apis/docx/v1/documents/doc_target_1/blocks/blk_1/children/batch_delete' },
      { method: 'POST', path: '/open-apis/docx/v1/documents/doc_target_1/blocks/blk_1/descendant' },
      { method: 'PUT', path: '/open-apis/docs_ai/v1/documents/doc_target_1',
        body: Buffer.from(JSON.stringify({ command: 'block_insert_after', block_id: '-1', content: '<p>x</p>' })).toString('base64') },
    ]) {
      expect(ownerDocumentEditRequestDecision(request, grant), JSON.stringify(request)).toEqual({ ok: true });
    }
    expect(ownerDocumentEditRequestDecision({ method: 'POST', path: '/open-apis/docx/v1/documents/doc_other/blocks/blk_1/children' }, grant))
      .toEqual({ ok: false, reason: 'cross_document' });
    expect(ownerDocumentEditRequestDecision({ method: 'PUT', path: '/open-apis/docs_ai/v1/documents/doc_other',
      body: Buffer.from(JSON.stringify({ command: 'append' })).toString('base64') }, grant))
      .toEqual({ ok: false, reason: 'cross_document' });
    expect(ownerDocumentEditRequestDecision({ method: 'PUT', path: '/open-apis/docs_ai/v1/documents/doc_target_1',
      body: Buffer.from(JSON.stringify({ command: 'revert' })).toString('base64') }, grant))
      .toEqual({ ok: false, reason: 'non_document_write' });
    expect(ownerDocumentEditRequestDecision({ method: 'PUT', path: '/open-apis/docs_ai/v1/documents/doc_target_1',
      body: Buffer.from(JSON.stringify({ command: 'overwrite' })).toString('base64') }, grant))
      .toEqual({ ok: false, reason: 'non_document_write' });
    expect(ownerDocumentEditRequestDecision({ method: 'GET', path: '/open-apis/docx/v1/documents/doc_other' }, grant))
      .toEqual({ ok: false, reason: 'cross_document' });
    expect(ownerDocumentEditRequestDecision({ method: 'GET', path: '/open-apis/im/v1/messages' }, grant))
      .toEqual({ ok: false, reason: 'non_document_write' });
    expect(ownerDocumentEditRequestDecision({ method: 'PUT', path: '/open-apis/docs_ai/v1/documents/doc_target_1/history/revert',
      body: Buffer.from(JSON.stringify({ command: 'append' })).toString('base64') }, grant))
      .toEqual({ ok: false, reason: 'non_document_write' });
    for (const request of [
      { method: 'POST', path: '/open-apis/im/v1/messages' },
      { method: 'DELETE', path: '/open-apis/drive/v1/permissions/doc_target_1/members/ou_x' },
      { method: 'DELETE', path: '/open-apis/docx/v1/documents/doc_target_1' },
      { method: 'POST', path: '/open-apis/docx/v1/documents/doc_target_1/blocks/blk_1/children/batch_delete/extra' },
      { method: 'GET', path: '/open-apis/docx/v1/documents/doc_target_1\u0000' },
      { method: 'GET', path: '/open-apis/docx/v1/documents/doc_target_1\u0001' },
      { method: 'GET', path: '/open-apis/docx/v1/documents/doc_target_1/..%2fdoc_other' },
      { method: 'GET', path: '/open-apis/docx/v1/documents/doc_target_1%5c..%5cdoc_other' },
      { method: 'GET', path: 'https://open.feishu.cn/open-apis/docx/v1/documents/doc_target_1' },
      { method: 'GET', path: '//open.feishu.cn/open-apis/docx/v1/documents/doc_target_1' },
      { method: 'GET', path: '/open-apis/docx/v1/documents/doc_target_1\\..\\doc_other' },
    ]) {
      expect(ownerDocumentEditRequestDecision(request, grant), JSON.stringify(request)).toMatchObject({ ok: false });
    }
    expect(ownerDocumentEditRequestDecision({ method: 'POST', path: '/open-apis/docx/v1/documents/doc_target_1/blocks/blk_1/children' },
      { documentId: 'doc_target_1', operations: ['other'] as any })).toEqual({ ok: false, reason: 'unsupported_operation' });
  });

  it('validates proxy requests and keeps traversal and credential headers out', () => {
    const valid = { method: 'POST', path: '/open-apis/docs_ai/v1/documents/abc/fetch',
      headers: { 'content-type': 'application/json' }, body: Buffer.from('{"x":1}').toString('base64') };
    expect(() => validateLarkToolProxyRequest(valid)).not.toThrow();
    expect(isReadOnlyOwnerReadRequest(valid)).toBe(true);
    for (const bad of [
      { ...valid, path: '/open-apis/../../oauth/v3/token' },
      { ...valid, path: '/open-apis/%2e%2e/oauth/v3/token' },
      { ...valid, path: '/open-apis/im%2fv1/messages' },
      { ...valid, headers: { authorization: 'Bearer caller-token' } },
      { ...valid, headers: { cookie: 'session=caller' } },
      { ...valid, body: 'not-base64' },
      { ...valid, method: 'CONNECT' },
    ]) {
      expect(() => validateLarkToolProxyRequest(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('executes a read through the managed Owner token without returning the token', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return new Response(Buffer.from('{"code":0,"data":{"items":[]}}'), {
        status: 200, headers: { 'content-type': 'application/json', 'x-tt-logid': 'log-1', 'set-cookie': 'secret=1' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const response = await executeOwnerReadLarkToolRequest({
        brand: 'feishu', openApiBaseUrl: 'http://127.0.0.1:9', token: 'managed-owner-token',
        request: { method: 'GET', path: '/open-apis/im/v1/messages?container_id=oc_x&container_id_type=chat',
          headers: { accept: 'application/json' }, body: '' },
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].url).toBe('http://127.0.0.1:9/open-apis/im/v1/messages?container_id=oc_x&container_id_type=chat');
      expect(seen[0].init.method).toBe('GET');
      expect((seen[0].init.headers as Record<string, string>).authorization).toBe('Bearer managed-owner-token');
      expect(seen[0].init.redirect).toBe('manual');
      expect(response.status).toBe(200);
      expect(response.headers).toEqual({ 'content-type': 'application/json', 'x-tt-logid': 'log-1' });
      expect(JSON.stringify(response)).not.toContain('managed-owner-token');
      expect(Buffer.from(response.body, 'base64').toString()).toContain('"code":0');
    } finally { vi.unstubAllGlobals(); }
    await expect(executeOwnerReadLarkToolRequest({ brand: 'feishu', token: '',
      request: { method: 'GET', path: '/open-apis/im/v1/chats', headers: {}, body: '' } }))
      .rejects.toThrow('owner_read_token_unavailable');
  });

  it('aborts an oversized response stream instead of buffering it to completion', async () => {
    const totalChunks = 64;
    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    let upstreamSignal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
      upstreamSignal = init?.signal;
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;
          controller.enqueue(chunk);
          if (pulled === totalChunks) controller.close();
        },
      }));
    }));
    try {
      await expect(executeOwnerReadLarkToolRequest({
        brand: 'feishu', token: 'managed-owner-token',
        request: { method: 'GET', path: '/open-apis/im/v1/messages', headers: {}, body: '' },
      })).rejects.toThrow('owner_read_response_limit');
      expect(pulled).toBeGreaterThan(0);
      expect(pulled).toBeLessThan(totalChunks);
      expect(upstreamSignal?.aborted).toBe(true);
    } finally { vi.unstubAllGlobals(); }
  });

  it('writes an audit line without secrets', () => {
    const line = ownerReadDelegationAuditLine({ route: 'lark-tool-owner-read', appId: WORKER_APP,
      sessionId: 'session-1', turnId: TURN, owner: OWNER_OPEN, source: 'delegated',
      managedProfileAppId: MANAGED_APP, result: 'granted' });
    expect(line).toContain('[owner-read:audit]');
    for (const part of [`bot=${WORKER_APP}`, 'session=session-1', `turn=${TURN}`, `owner=${OWNER_OPEN}`,
      'source=delegated', `profile=${MANAGED_APP}`, 'result=granted']) expect(line).toContain(part);
    expect(line).not.toContain('token');
  });
});

describe('lark-cli command risk classification', () => {
  const help = (risk: string) => `Usage:
  lark-cli docs +fetch [flags]
${risk}
Flags:
      --as string      identity
      --doc string     document
  -h, --help           help
`;
  it('reads the CLI Risk line and treats raw api GET/HEAD as read-only', () => {
    const parse = (args: string[], reader: (command: readonly string[]) => string) =>
      parseLarkToolInvocation(args, { appId: WORKER_APP, defaultAs: 'bot' }, reader);
    expect(parse(['docs', '+fetch', '--as', 'user', '--doc', 'abc'], () => help('Risk: read')).risk).toBe('read');
    expect(parse(['docs', '+fetch', '--as', 'user', '--doc', 'abc'], () => help('Risk: write')).risk).toBe('write');
    expect(parse(['docs', '+fetch', '--as', 'user', '--doc', 'abc'], () => help('Risk: high-risk-write')).risk).toBe('high-risk-write');
    const apiHelp = (command: readonly string[]) => command.length === 0
      ? `Usage:
  lark-cli [command]
Available Commands:
  api      raw
Flags:
  -h, --help   help
` : `Usage:
  lark-cli api [flags]
Flags:
      --as string   identity
  -h, --help        help
`;
    expect(parse(['api', 'GET', '/open-apis/im/v1/chats', '--as', 'user'], apiHelp).risk).toBe('read');
    expect(parse(['api', 'HEAD', '/open-apis/im/v1/chats', '--as', 'user'], apiHelp).risk).toBe('read');
    expect(parse(['api', 'POST', '/open-apis/im/v1/messages', '--as', 'user'], apiHelp).risk).toBe('write');
    // lark-cli 1.0.100 prints this conservative static line for raw `api`.
    // The invocation's actual HTTP method must override it.
    const realApiHelp = (command: readonly string[]) => command.length === 0
      ? apiHelp(command) : `${apiHelp(command)}\nRisk: write\n`;
    expect(parse(['api', 'GET', '/open-apis/im/v1/chats', '--as', 'user'], realApiHelp).risk).toBe('read');
    expect(parse(['api', 'HEAD', '/open-apis/im/v1/chats', '--as', 'user'], realApiHelp).risk).toBe('read');
    expect(parse(['api', 'POST', '/open-apis/im/v1/messages', '--as', 'user'], realApiHelp).risk).toBe('write');
  });
});
