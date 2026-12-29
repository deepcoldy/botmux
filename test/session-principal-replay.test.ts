/**
 * Tool calls that were refused in recorded sessions, replayed against the
 * daemon routes. Each case names the session pattern it reproduces: a call
 * the daemon cannot tie to a live human turn runs as the session principal
 * (the latest person a turn of this session ran as, else the bot owner).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as registry from '../src/bot-registry.js';
import * as attestation from '../src/core/current-actor-attestation.js';
import * as identities from '../src/im/lark/identity-cache.js';
import * as larkClient from '../src/im/lark/client.js';
import * as sessionGroups from '../src/services/session-groups-store.js';
import * as tokens from '../src/utils/user-token.js';
import { config } from '../src/config.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { __setPlatformCredentialDepsForTest, noteSenderUnionId } from '../src/core/platform-credential-source.js';
import * as teamStore from '../src/services/platform-team-store.js';
import { __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import * as credentialRequestClient from '../src/platform/credential-request-client.js';
import { prepareLarkToolEnv, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { publishTurnCliIdentity } from '../src/core/turn-cli-identity.js';
import { sessionPrincipalOpenId } from '../src/core/session-principal.js';
import { readAttestedProcessStartIdentity } from '../src/utils/process-identity.js';
import type { CredentialGrantRequest, CredentialGrantResult } from '../src/platform/credential-grant-client.js';
import { noteTurnReceived } from '../src/daemon.js';
import * as sessionStore from '../src/services/session-store.js';

const APP = 'cli_replay';
const SID = 's-replay';
const ALICE = 'ou_alice';
const BOB = 'ou_bobby';
const OWNER = 'ou_owner';
const SOURCE_BOT = 'ou_sourcebot';

// Mint one stable expiry for the whole file: the grant path and the assertion
// re-invoke cloudJwt, and a per-call Date.now() can straddle a second boundary
// so the two otherwise-identical tokens differ by exp=1 (CI flake #5523).
const CLOUD_JWT_EXP = Math.floor(Date.now() / 1000) + 3600;
const cloudJwt = (who: string, kind = 'cloud', email?: string) =>
  `e30.${Buffer.from(JSON.stringify({ region: 'cn', exp: CLOUD_JWT_EXP, who, kind, ...(email ? { email } : {}) })).toString('base64url')}.fixture`;

let ipc: IpcServerHandle | undefined;
let fixtureRoot: string;
let dataDir: string;
let previousDataDir: string;
let ds: any;
let botConfig: any;
let grants: CredentialGrantRequest[];
let platformGrants: (req: CredentialGrantRequest) => CredentialGrantResult | Promise<CredentialGrantResult>;

function liveSession(): any {
  const procStart = readAttestedProcessStartIdentity(process.pid);
  return {
    session: { sessionId: SID, status: 'active', backendType: 'tmux', chatId: 'oc_replay', larkAppId: APP },
    larkAppId: APP, chatId: 'oc_replay', workerGeneration: 7,
    worker: { pid: process.pid, killed: false },
    reportedIdentityModel: { model: 'proven', sandboxEngaged: false, loopbackShared: true,
      workerPid: process.pid, workerGeneration: 7, reportedAt: 1 },
    localProcessAttestation: { backendType: 'tmux', workerGeneration: 7, cliPid: process.pid, cliProcStart: procStart },
    managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'om_turn', dispatchAttempt: 1, callerOpenId: ALICE,
      preexistingProcessIdentities: [`${process.pid}:${procStart}`] },
  };
}

beforeEach(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'session-principal-replay-'));
  // A normal daemon keeps its shared dispatch secret beside dataDir. Give that
  // fleet layout a private parent instead of resolving the secret below /tmp.
  dataDir = join(fixtureRoot, 'data');
  mkdirSync(dataDir);
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  ds = liveSession();
  botConfig = {
    larkAppId: APP, larkAppSecret: 'secret', brand: 'feishu', larkToolBinding: true, backendType: 'tmux',
    triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli', 'lark-cli'], credentialSource: 'platform' }),
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SID ? ds : undefined);
  vi.spyOn(workerPool, 'identityModelRefusalReason').mockReturnValue(undefined);
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({
    config: botConfig, resolvedAllowedUsers: [ALICE, BOB, OWNER], resolvedBlockedUsers: [],
  }) as any);
  vi.spyOn(registry, 'getOwnerOpenId').mockReturnValue(undefined);
  vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({
    ok: true, peer: { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid) },
  });
  grants = [];
  platformGrants = req => ({ ok: true, value: {
    tool: req.tool, unionId: req.unionId, expiresAt: Date.now() + 3_600_000,
    variables: req.tool === 'lark-cli'
      ? { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: `uat-${req.unionId}` }
      : { BYTEDCLI_USER_CLOUD_JWT: cloudJwt(req.unionId), BYTEDCLI_USER_CODE_JWT: cloudJwt(req.unionId, 'code') },
    person: { name: req.unionId, email: `${req.unionId.slice(3)}@example.com` },
  } });
  __setPlatformCredentialDepsForTest({
    readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
    resolveUnionId: async (_app, openId) => openId.replace(/^ou_/, 'on_'),
    requestGrant: async req => { grants.push(req); return platformGrants(req); },
  });
  __resetPlatformAuthorizationRequestForTest();
  setIpcAuthSecret('replay-key');
  ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await ipc?.close(); ipc = undefined;
  setIpcAuthSecret(null);
  __setPlatformCredentialDepsForTest(null);
  __resetPlatformAuthorizationRequestForTest();
  config.session.dataDir = previousDataDir;
  vi.restoreAllMocks();
  rmSync(fixtureRoot, { recursive: true, force: true });
});

/** The caller is a process the daemon cannot place inside the live turn. */
function callerOutsideLiveTurn(): void {
  vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockReturnValue(null as any);
}

/** The session access key a process of this session holds through its binding. */
function sessionAccessKey(): string {
  return prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir, sessionId: SID, appId: APP }).accessKey;
}

async function bytedcliIdentity(fields: Record<string, unknown> = {}, tool = 'bytedcli', key?: string) {
  const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-botmux-lark-session': key } : {}) },
    body: JSON.stringify({ sessionId: SID, tool, ...fields }),
  });
  return { status: response.status, body: await response.json() as any };
}

describe('bytedcli / codebase / git credentials outside the live turn', () => {
  it.each([
    // bgnotify-01..06, 12: a queued notification turn took over; the background job's next call has no live turn.
    ['a background-notification turn took over (bgnotify)', () => {
      ds.managedTurnOrigin = { ...ds.managedTurnOrigin, turnId: 'bgnotify-turn', callerOpenId: undefined };
      callerOutsideLiveTurn();
    }],
    // bgnotify-09, platformturn-05: the turn ended while a background loop kept polling.
    ['the turn already ended (bgnotify-09)', () => { ds.managedTurnOrigin = undefined; }],
  ])('runs as the session principal when %s', async (_label, arrange) => {
    ds.session.identityPrincipalOpenId = ALICE;
    arrange();
    const response = await bytedcliIdentity();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'verified', identityTurnId: `session:${ALICE}` });
    expect(response.body.env).toContain(cloudJwt('on_alice'));
    const bytedcliGrants = () => grants.filter(grant => grant.tool === 'bytedcli');
    expect(bytedcliGrants().map(grant => grant.unionId)).toEqual(['on_alice']);
    expect(bytedcliGrants()[0]).not.toHaveProperty('hostedTurn');
    // A second call reuses the published identity.
    expect((await bytedcliIdentity()).status).toBe(200);
    expect(bytedcliGrants()).toHaveLength(1);
  });

  it.each([
    ['the caller is outside the session process tree', () => {
      callerOutsideLiveTurn();
      vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockReturnValue(null);
    }, 'lineage_unproven'],
    ['the peer process could not be resolved', () => {
      vi.mocked(attestation.resolveLoopbackPeerProcesses).mockResolvedValue({ ok: false, reason: 'peer_unresolved' });
    }, 'peer_unresolved'],
  ])('refuses without any grant when %s', async (_label, arrange, reason) => {
    ds.session.identityPrincipalOpenId = ALICE;
    arrange();
    const response = await bytedcliIdentity();
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ status: 'blocked', reason });
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_alice'));
    expect(grants).toEqual([]);
  });

  it.each([
    // lineage-01/02/08: a nohup or setsid job, or a Codex collab subthread, was reparented outside the session tree.
    ['the caller left the session process tree (lineage-01, lineage-08)', () => {
      callerOutsideLiveTurn();
      vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockReturnValue(null);
    }, 'lineage_unproven'],
    // lineage-09: the /proc scan could not resolve the loopback peer.
    ['the peer process could not be resolved (lineage-09)', () => {
      vi.mocked(attestation.resolveLoopbackPeerProcesses).mockResolvedValue({ ok: false, reason: 'peer_unresolved' });
    }, 'peer_unresolved'],
  ])('runs as the session principal with the session access key when %s', async (_label, arrange, reason) => {
    ds.session.identityPrincipalOpenId = ALICE;
    arrange();
    const key = sessionAccessKey();
    expect(await bytedcliIdentity({}, 'bytedcli', key)).toMatchObject({ status: 403, body: { reason } });
    botConfig.sessionKeyProof = true;
    const granted = await bytedcliIdentity({}, 'bytedcli', key);
    expect(granted.status).toBe(200);
    expect(granted.body).toMatchObject({ status: 'verified', identityTurnId: `session:${ALICE}` });
    expect(granted.body.env).toContain(cloudJwt('on_alice'));
    expect(await bytedcliIdentity({}, 'bytedcli', 'f'.repeat(64))).toMatchObject({ status: 403, body: { reason } });
    expect((await bytedcliIdentity({ as: BOB }, 'bytedcli', key)).status).toBe(403);
    expect(grants.map(grant => grant.unionId)).toEqual(['on_alice']);
  });

  it.each([
    // lineage-05: git and git-lfs in a background sparse-checkout ask for the Codebase token.
    ['codebase', 'CODEBASE_CLI_USER_JWT'],
    // bgnotify-06, lineage-01: bitscli in a background script.
    ['bitscli', 'AIME_USER_CLOUD_JWT'],
  ])('serves %s outside the live turn as the session principal (lineage-05, platformturn-12)', async (tool, variable) => {
    ds.session.identityPrincipalOpenId = ALICE;
    ds.managedTurnOrigin = undefined;
    const response = await bytedcliIdentity({}, tool);
    expect(response.status).toBe(200);
    expect(response.body.env).toContain(variable);
    expect(response.body.env).toContain(cloudJwt('on_alice', tool === 'codebase' ? 'code' : 'cloud'));
  });

  it('runs a webhook or schedule session nobody spoke in as the bot owner (lineage-09, identity-05)', async () => {
    vi.mocked(registry.getOwnerOpenId).mockReturnValue(OWNER);
    ds.managedTurnOrigin = undefined;
    const response = await bytedcliIdentity();
    expect(response.status).toBe(200);
    expect(response.body.env).toContain(cloudJwt('on_owner'));
  });

  it('runs a live turn whose identity was never published as the session principal (identity-05)', async () => {
    ds.session.identityPrincipalOpenId = ALICE;
    vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementation(() => ({
      ds, turnId: ds.managedTurnOrigin.turnId, generation: ds.workerGeneration,
      dispatchAttempt: ds.managedTurnOrigin.dispatchAttempt, capability: ds.managedTurnOrigin.capability,
      workerPid: process.pid, workerProcStart: '1', processIdentities: [],
    }) as any);
    const response = await bytedcliIdentity();
    expect(response.status).toBe(200);
    expect(response.body.env).toContain(cloudJwt('on_alice'));
  });

  it('refuses a named person without live-turn speaker proof, with zero grant', async () => {
    ds.session.identityPrincipalOpenId = ALICE;
    callerOutsideLiveTurn();
    const response = await bytedcliIdentity({ as: BOB });
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ status: 'blocked', reason: 'as_unavailable' });
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_bobby'));
    expect(grants).toEqual([]);
  });

  it('asks the platform once to authorize a principal who has not authorized yet, then succeeds once they have (identity-06, lineage-04)', async () => {
    ds.session.identityPrincipalOpenId = ALICE;
    callerOutsideLiveTurn();
    let authorized = false;
    platformGrants = req => authorized
      ? { ok: true, value: { tool: req.tool, unionId: req.unionId, expiresAt: Date.now() + 3_600_000,
        variables: { BYTEDCLI_USER_CLOUD_JWT: cloudJwt(req.unionId) } } }
      : { ok: false, reason: 'not_authorized', error: 'not authorized', authorizeUrl: 'https://platform.example.test/credentials' };
    const ask = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization').mockResolvedValue({
      ok: true, status: 'sent', deduped: false, delivery: 'dm',
    } as any);
    const refused = await bytedcliIdentity();
    expect(refused.status).toBe(200);
    expect(refused.body.env).toContain("BOTMUX_IDENTITY_MODE='denied'");
    await bytedcliIdentity();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).not.toHaveProperty('hostedTurn');
    authorized = true;
    const granted = await bytedcliIdentity();
    expect(granted.status).toBe(200);
    expect(granted.body.env).toContain(cloudJwt('on_alice'));
  });

  it('withholds a bot-owner principal whose promotion is revoked during publication', async () => {
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    const turnId = 'om_bot_owner_revoked';
    let markGrantEntered!: () => void;
    const grantEntered = new Promise<void>(resolve => { markGrantEntered = resolve; });
    let releaseGrant!: () => void;
    const grantGate = new Promise<void>(resolve => { releaseGrant = resolve; });
    const immediateGrants = platformGrants;
    platformGrants = req => {
      if (req.tool === 'bytedcli' && req.unionId === 'on_owner') {
        markGrantEntered();
        return grantGate.then(() => immediateGrants(req));
      }
      return immediateGrants(req);
    };
    botConfig.triggerUserAuth.allowBotActorOwner = true;
    // This probe is about identity, not Lark reaction delivery; keep the real
    // noteTurnReceived entry without adding an unrelated network wait.
    botConfig.silentTurnReactions = true;
    ds.session.replyTargets = {
      [turnId]: {
        senderOpenId: SOURCE_BOT,
        rootMessageId: 'om_root',
        updatedAt: new Date().toISOString(),
        participants: [{ openId: SOURCE_BOT, isBot: true }],
      },
    };
    ds.managedTurnOrigin = {
      ...ds.managedTurnOrigin,
      turnId,
      callerOpenId: SOURCE_BOT,
      trustedCaller: {
        requestUserOpenId: SOURCE_BOT,
        requestUserUnionId: 'on_sourcebot',
        requestLarkAppId: APP,
        senderType: 'bot',
        botOwner: {
          openId: OWNER,
          unionId: 'on_owner',
          email: 'owner@example.com',
          source: 'bot_config',
        },
      },
    };

    const preparing = noteTurnReceived(ds, turnId, undefined, undefined, turnId);
    await grantEntered;
    botConfig.triggerUserAuth.allowBotActorOwner = false;
    releaseGrant();
    await preparing;

    // No live turn remains. Any principal left by the failed promotion would
    // now be used by this detached request; the preparation grants are not part
    // of the route assertion.
    ds.managedTurnOrigin = undefined;
    grants = [];
    const response = await bytedcliIdentity();
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ status: 'blocked' });
    expect(grants).toEqual([]);
  });

  it('still refuses a session with no principal and no bot owner', async () => {
    ds.managedTurnOrigin = undefined;
    const response = await bytedcliIdentity();
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ status: 'blocked' });
    expect(grants).toHaveLength(0);
  });
});

describe('git author (botmux actor current)', () => {
  async function actor(key?: string) {
    const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-actor`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'x-botmux-lark-session': key } : {}) },
      body: JSON.stringify({ sessionId: SID }),
    });
    return { status: response.status, body: await response.json() as any };
  }

  it.skipIf(process.platform !== 'linux')('uses the email the platform issued for, without a contact lookup (identity-01, identity-11)', async () => {
    vi.mocked(attestation.resolveLoopbackPeerProcesses).mockRestore();
    const contact = vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockResolvedValue(null);
    await publishTurnCliIdentity({ botConfig, sessionDataDir: dataDir, sessionId: SID,
      senderOpenId: ALICE, turnId: 'om_turn', storageModel: 'proven' });
    const response = await actor();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'verified', actor: { email: 'alice@example.com' } });
    expect(contact).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'linux')('commits as the delegated person when the turn was relayed by another bot (identity-02, identity-03)', async () => {
    vi.mocked(attestation.resolveLoopbackPeerProcesses).mockRestore();
    const contact = vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockResolvedValue(null);
    vi.spyOn(identities, 'getIdentity').mockImplementation((_app, openId) =>
      openId === SOURCE_BOT ? { openId, type: 'bot', source: 'sender' } as any : undefined);
    await publishTurnCliIdentity({ botConfig, sessionDataDir: dataDir, sessionId: SID,
      senderOpenId: ALICE, turnId: 'om_turn', storageModel: 'proven' });
    ds.managedTurnOrigin.callerOpenId = SOURCE_BOT;
    ds.session.identityPrincipalOpenId = ALICE;
    const response = await actor();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ actor: { email: 'alice@example.com' }, turnId: `session:${ALICE}` });
    expect(contact).not.toHaveBeenCalledWith(APP, SOURCE_BOT);
  });

  it('commits from a background job as the session principal (bgnotify-03, bgnotify-06)', async () => {
    ds.managedTurnOrigin = undefined;
    ds.session.identityPrincipalOpenId = ALICE;
    const response = await actor();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ actor: { email: 'alice@example.com' }, chatId: 'oc_replay' });
  });

  it.each([
    ['left the session process tree (lineage-01)', () => {
      vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockReturnValue(null);
    }],
    ['could not be resolved to a process (lineage-09)', () => {
      vi.mocked(attestation.resolveLoopbackPeerProcesses).mockResolvedValue({ ok: false, reason: 'peer_unresolved' });
    }],
  ])('commits as the session principal with the session access key when the caller %s', async (_label, arrange) => {
    ds.managedTurnOrigin = undefined;
    ds.session.identityPrincipalOpenId = ALICE;
    arrange();
    expect((await actor(sessionAccessKey())).status).toBe(403);
    botConfig.sessionKeyProof = true;
    expect((await actor()).status).toBe(403);
    expect((await actor('f'.repeat(64))).status).toBe(403);
    expect(await actor(sessionAccessKey())).toMatchObject({ status: 200, body: { actor: { email: 'alice@example.com' } } });
  });
});

describe('lark-cli --as user outside the live turn', () => {
  let binding: LarkToolBinding;
  beforeEach(() => {
    binding = prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir, sessionId: SID, appId: APP });
    vi.spyOn(tokens, 'resolveUserToken').mockResolvedValue(null as any);
    vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockImplementation(async (_app, openId) => ({ openId, type: 'user' }) as any);
  });

  async function larkUser(fields: Record<string, unknown> = {}) {
    const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/${SID}/lark-tool-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey },
      body: JSON.stringify({ mode: 'user', ...fields }),
    });
    return { status: response.status, body: await response.json() as any };
  }

  it.each([
    // bgnotify-01/05, lineage-02/04: the call came after a notification turn took over or from a nohup lane.
    ['no live turn is left (bgnotify-01, lineage-02)', () => { ds.managedTurnOrigin = undefined; }],
    // lineage-02/09: a nohup lane outside the session process tree, during a live turn.
    ['the caller cannot be traced to the session (lineage-02, lineage-09)', () => {
      botConfig.sessionKeyProof = true;
      vi.mocked(attestation.resolveLoopbackPeerProcesses).mockResolvedValue({ ok: false, reason: 'peer_unresolved' });
    }],
    // bgnotify-11, platformturn-03/07, identity-04: a scheduled or retry turn with nobody behind it.
    ['the live turn has no sender (bgnotify-11, identity-04)', () => {
      ds.managedTurnOrigin = { ...ds.managedTurnOrigin, turnId: 'schedule:abcdef12:12345678-1234-1234-1234-123456789abc', callerOpenId: undefined };
      vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementation(() => ({
        ds, turnId: ds.managedTurnOrigin.turnId, generation: ds.workerGeneration,
        dispatchAttempt: ds.managedTurnOrigin.dispatchAttempt, capability: ds.managedTurnOrigin.capability,
        workerPid: process.pid, workerProcStart: '1', processIdentities: [],
      }) as any);
    }],
  ])('uses the session principal when %s', async (_label, arrange) => {
    ds.session.identityPrincipalOpenId = ALICE;
    arrange();
    const response = await larkUser();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, mode: 'user', appId: 'cli_platform', credential: 'uat-on_alice' });
  });

  it.each([
    { change: 'unchanged', expectedStatus: 200 },
    { change: 'binding-disabled', expectedStatus: 403 },
    { change: 'headless-added', expectedStatus: 403 },
    { change: 'stored-chat', expectedStatus: 403 },
  ] as const)('handles $change during a private session-principal grant', async ({ change, expectedStatus }) => {
    ds.chatId = 'schedule-private:abcdef12:run';
    ds.session.chatId = ds.chatId;
    ds.managedTurnOrigin = undefined;
    ds.session.identityPrincipalOpenId = ALICE;
    let releaseGrant!: () => void;
    const grantGate = new Promise<void>(resolve => { releaseGrant = resolve; });
    const immediateGrant = platformGrants;
    platformGrants = async req => { await grantGate; return immediateGrant(req); };

    const pending = larkUser();
    await vi.waitFor(() => expect(grants).toHaveLength(1));
    if (change === 'binding-disabled') botConfig.larkToolBinding = false;
    if (change === 'headless-added') {
      ds.session.headless = { id: 'hl_11111111-1111-4111-8111-111111111111', source: 'cli' };
    }
    if (change === 'stored-chat') ds.session.chatId = 'oc_transferred';
    releaseGrant();
    const response = await pending;

    expect(response.status).toBe(expectedStatus);
    expect(grants).toHaveLength(1);
    if (expectedStatus === 200) {
      expect(response.body).toMatchObject({ ok: true, credential: 'uat-on_alice' });
    } else {
      expect(response.body.credential).toBeUndefined();
      expect(JSON.stringify(response.body)).not.toContain('uat-on_alice');
    }
  });

  it('refuses a caller that cannot be traced to the session unless the bot opted into sessionKeyProof', async () => {
    ds.session.identityPrincipalOpenId = ALICE;
    vi.mocked(attestation.resolveLoopbackPeerProcesses).mockResolvedValue({ ok: false, reason: 'peer_unresolved' });
    const response = await larkUser();
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain('uat-on_alice');
  });

  it('uses the bot owner when no person ever ran a turn here (identity-04, platformturn-03)', async () => {
    vi.mocked(registry.getOwnerOpenId).mockReturnValue(OWNER);
    ds.managedTurnOrigin = undefined;
    const response = await larkUser();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, credential: 'uat-on_owner' });
  });

  it('refuses BOTMUX_AS when no live turn proves the speaker, with zero grant', async () => {
    ds.session.identityPrincipalOpenId = ALICE;
    ds.managedTurnOrigin = undefined;
    const response = await larkUser({ as: BOB });
    expect(response.status).toBe(403);
    expect(response.body.ok).toBe(false);
    expect(JSON.stringify(response.body)).not.toContain('uat-on_bobby');
    expect(grants).toEqual([]);
  });
});

describe('a person the bot only lets talk', () => {
  const CAROL = 'ou_carol';
  let chatMembers: Set<string>;

  async function actor() {
    const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-actor`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: SID }),
    });
    return { status: response.status, body: await response.json() as any };
  }

  async function larkUser() {
    const binding = prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir, sessionId: SID, appId: APP });
    const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/${SID}/lark-tool-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-botmux-lark-session': binding.accessKey },
      body: JSON.stringify({ mode: 'user' }),
    });
    return { status: response.status, body: await response.json() as any };
  }

  beforeEach(() => {
    botConfig.allowedUsers = [ALICE, BOB, OWNER];
    ds.session.identityPrincipalOpenId = CAROL;
    ds.session.chatType = 'group';
    ds.chatType = 'group';
    ds.managedTurnOrigin = undefined;
    chatMembers = new Set([CAROL]);
    sessionGroups.initSessionGroups(APP);
    vi.spyOn(larkClient, 'findCurrentChatUserMembers').mockImplementation(async (_app, _chat, openIds) =>
      new Set(openIds.filter(openId => chatMembers.has(openId))));
    vi.spyOn(tokens, 'resolveUserToken').mockResolvedValue(null as any);
    // The bot's contact range does not include them (41050).
    vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockResolvedValue(null);
  });

  // talkonly-01: a member of a chat-wide talk grant; neither the bot's nor the platform's directory can read them.
  it('commits on a hosted bot as a chat-admitted speaker, with the email from their own cloud JWT (talkonly-01)', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.allowedChatGroups = ['oc_replay'];
    platformGrants = req => ({ ok: true, value: {
      tool: req.tool, unionId: req.unionId, expiresAt: Date.now() + 3_600_000,
      variables: { BYTEDCLI_USER_CLOUD_JWT: cloudJwt(req.unionId, 'cloud', 'carol@example.com') },
    } });
    const response = await actor();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ actor: { email: 'carol@example.com' }, turnId: `session:${CAROL}` });
    const identity = await bytedcliIdentity();
    expect(identity.status).toBe(200);
    expect(identity.body).toMatchObject({ status: 'verified', identityTurnId: `session:${CAROL}` });
  });

  // talkonly-02: a platform team member's Stop hook calls bytedcli after the turn ended.
  it('serves a platform team member of a hosted bot after the turn (talkonly-02)', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    noteSenderUnionId(APP, CAROL, 'on_carol');
    vi.spyOn(teamStore, 'isPlatformTeamMember').mockImplementation((_dir, app, union) => app === APP && union === 'on_carol');
    const response = await bytedcliIdentity();
    expect(response.status).toBe(200);
    expect(response.body.env).toContain(cloudJwt('on_carol'));
    expect(larkClient.findCurrentChatUserMembers).not.toHaveBeenCalled();
  });

  it('serves Lark user credentials while the chat-admitted principal remains a member', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.allowedChatGroups = ['oc_replay'];
    const response = await larkUser();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, credential: 'uat-on_carol' });
  });

  it('refuses a chat-admitted principal who left the group, with zero grant', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.allowedChatGroups = ['oc_replay'];
    chatMembers.clear();
    expect((await bytedcliIdentity()).status).toBe(403);
    expect((await actor()).status).toBe(403);
    expect((await larkUser()).status).toBe(403);
    expect(grants).toEqual([]);
  });

  it.each([
    ['an allowed chat group', { allowedChatGroups: ['oc_replay'] }],
    ['on-call', { oncallChats: [{ chatId: 'oc_replay', workingDir: '/tmp' }] }],
    ['a per-chat grant', { chatGrants: { oc_replay: [CAROL] } }],
  ])('serves a direct bot only with allowTalkPrincipal, while %s still finds them in the chat', async (_name, grant) => {
    Object.assign(botConfig, grant);
    vi.spyOn(registry, 'findOncallChat').mockImplementation((_app, chatId) =>
      botConfig.oncallChats?.find((entry: { chatId: string }) => entry.chatId === chatId));
    expect([(await bytedcliIdentity()).status, (await actor()).status, (await larkUser()).status]).toEqual([403, 403, 403]);
    expect(grants).toEqual([]);
    botConfig.triggerUserAuth.allowTalkPrincipal = true;
    expect([(await bytedcliIdentity()).status, (await actor()).status, (await larkUser()).status]).toEqual([200, 200, 200]);
    vi.mocked(larkClient.findCurrentChatUserMembers).mockRejectedValueOnce(new Error('chat dissolved'));
    expect((await bytedcliIdentity()).status).toBe(403);
    chatMembers.clear();
    expect((await bytedcliIdentity()).status).toBe(403);
  });

  it('allowTalkPrincipal admits nobody the bot does not let talk', async () => {
    botConfig.triggerUserAuth.allowTalkPrincipal = true;
    expect((await bytedcliIdentity()).status).toBe(403);
    botConfig.allowedChatGroups = ['oc_replay'];
    vi.mocked(registry.getBot).mockImplementation(() => ({ config: botConfig, resolvedAllowedUsers: [OWNER], resolvedBlockedUsers: [CAROL] }) as any);
    expect((await bytedcliIdentity()).status).toBe(403);
    expect(grants).toEqual([]);
  });

  it('fails closed when current chat membership cannot be read completely', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.allowedChatGroups = ['oc_replay'];
    vi.mocked(larkClient.findCurrentChatUserMembers).mockRejectedValue(new Error('member list incomplete'));
    expect((await bytedcliIdentity()).status).toBe(403);
    expect(grants).toEqual([]);
  });

  it('does not return a grant when the principal leaves during the provider wait', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.allowedChatGroups = ['oc_replay'];
    platformGrants = req => {
      chatMembers.clear();
      return { ok: true, value: {
        tool: req.tool, unionId: req.unionId, expiresAt: Date.now() + 3_600_000,
        variables: { BYTEDCLI_USER_CLOUD_JWT: cloudJwt(req.unionId) },
      } };
    };
    const response = await bytedcliIdentity();
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_carol'));
    expect(grants.length).toBeGreaterThan(0);
  });

  it.each(['blocked', 'principal'] as const)('refuses when %s changes during the post-grant roster wait', async change => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.allowedChatGroups = ['oc_replay'];
    const botState = { config: botConfig, resolvedAllowedUsers: [ALICE, BOB, OWNER], resolvedBlockedUsers: [] as string[] };
    vi.mocked(registry.getBot).mockImplementation(() => botState as any);
    let checks = 0;
    let enterSecond!: () => void;
    let releaseSecond!: () => void;
    const entered = new Promise<void>(resolve => { enterSecond = resolve; });
    const release = new Promise<void>(resolve => { releaseSecond = resolve; });
    vi.mocked(larkClient.findCurrentChatUserMembers).mockImplementation(async (_app, _chat, openIds) => {
      checks++;
      if (checks === 2) { enterSecond(); await release; }
      return new Set(openIds.filter(openId => chatMembers.has(openId)));
    });
    const pending = bytedcliIdentity();
    await entered;
    if (change === 'blocked') botState.resolvedBlockedUsers = [CAROL];
    if (change === 'principal') ds.session.identityPrincipalOpenId = ALICE;
    releaseSecond();
    const response = await pending;
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_carol'));
  });

  it.each(['not-an-email', 'carol@example.com\n'])('ignores an invalid JWT email claim and uses the directory: %j', async claimedEmail => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.allowedChatGroups = ['oc_replay'];
    platformGrants = req => ({ ok: true, value: {
      tool: req.tool, unionId: req.unionId, expiresAt: Date.now() + 3_600_000,
      variables: { BYTEDCLI_USER_CLOUD_JWT: cloudJwt(req.unionId, 'cloud', claimedEmail) },
    } });
    vi.mocked(identities.resolveVerifiedUserIdentity).mockResolvedValue({ openId: CAROL, type: 'user', email: 'directory@example.com' } as any);
    const response = await actor();
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ actor: { email: 'directory@example.com' } });
  });

  it('applies the same live membership guard to an oncall chat-wide grant', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.oncallChats = [{ chatId: 'oc_replay', workingDir: '/tmp' }];
    vi.spyOn(registry, 'findOncallChat').mockImplementation((_app, chatId) =>
      botConfig.oncallChats?.find((entry: { chatId: string }) => entry.chatId === chatId));
    const session = { identityPrincipalOpenId: CAROL, chatId: 'oc_replay', chatType: 'group' as const };
    expect(sessionPrincipalOpenId(session, APP)).toBeUndefined();
    expect((await bytedcliIdentity()).status).toBe(200);
    chatMembers.clear();
    expect((await bytedcliIdentity()).status).toBe(403);
  });

  it('requires live membership for a per-user chatGrant', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.chatGrants = { oc_replay: [CAROL] };
    const session = { identityPrincipalOpenId: CAROL, chatId: 'oc_replay', chatType: 'group' as const };
    expect(sessionPrincipalOpenId(session, APP)).toBeUndefined();
    expect((await bytedcliIdentity()).status).toBe(200);
    chatMembers.clear();
    expect((await bytedcliIdentity()).status).toBe(403);
  });

  it('re-evaluates a session group at its source chat instead of trusting its birth verdict', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.p2pOpen = true;
    sessionGroups.registerSessionGroup('oc_replay', {
      ownerOpenId: CAROL, lastSessionId: SID, originReason: 'p2pOpen', originChatId: 'oc_source_dm',
    });
    const session = { identityPrincipalOpenId: CAROL, chatId: 'oc_replay', chatType: 'group' as const };
    expect(sessionPrincipalOpenId(session, APP)).toBe(CAROL);
    botConfig.p2pOpen = false;
    expect(sessionPrincipalOpenId(session, APP)).toBeUndefined();
  });

  it('does not add a group-roster requirement to a grant recovered from the source DM', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.chatGrants = { oc_source_dm: [CAROL] };
    sessionGroups.registerSessionGroup('oc_replay', {
      ownerOpenId: CAROL, lastSessionId: SID, originReason: 'chatGrant', originChatId: 'oc_source_dm',
    });
    const session = { identityPrincipalOpenId: CAROL, chatId: 'oc_replay', chatType: 'group' as const };
    expect(sessionPrincipalOpenId(session, APP)).toBe(CAROL);
    expect(larkClient.findCurrentChatUserMembers).not.toHaveBeenCalled();
  });

  it('passes p2p chat type explicitly and fails closed for a group or missing type', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.p2pOpen = true;
    const session = { identityPrincipalOpenId: CAROL, chatId: 'oc_replay' };
    expect(sessionPrincipalOpenId(session, APP, session.chatId, 'p2p')).toBe(CAROL);
    expect(sessionPrincipalOpenId(session, APP, session.chatId, 'group')).toBeUndefined();
    expect(sessionPrincipalOpenId(session, APP)).toBeUndefined();
    expect(larkClient.findCurrentChatUserMembers).not.toHaveBeenCalled();
  });

  it('refuses them on a bot that is not hosted, with zero grant', async () => {
    botConfig.allowedChatGroups = ['oc_replay'];
    const identity = await bytedcliIdentity();
    expect(identity.status).toBe(403);
    expect((await actor()).status).toBe(403);
    expect(grants).toEqual([]);
  });

  it('refuses a blocked person on a hosted bot, with zero grant', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    botConfig.allowedChatGroups = ['oc_replay'];
    vi.mocked(registry.getBot).mockImplementation(() => ({
      config: botConfig, resolvedAllowedUsers: [ALICE, BOB, OWNER], resolvedBlockedUsers: [CAROL],
    }) as any);
    expect((await bytedcliIdentity()).status).toBe(403);
    expect(grants).toEqual([]);
  });

  // open_id is app-scoped: a union learned for the same open_id string under
  // another app must not open this app's team-member leg, even if the team
  // store would trust that union for this app.
  it('does not admit a union recorded under another app through the team leg', async () => {
    const DAVE = 'ou_dave_crossapp';
    botConfig.larkTransport = { mode: 'hosted' };
    delete botConfig.allowedChatGroups;
    noteSenderUnionId('cli_other_app', DAVE, 'on_dave_cross');
    vi.spyOn(teamStore, 'isPlatformTeamMember').mockImplementation((_dir, app, union) =>
      app === APP && union === 'on_dave_cross');
    const session = { identityPrincipalOpenId: DAVE, chatId: 'oc_replay', chatType: 'group' as const };
    expect(sessionPrincipalOpenId(session, APP)).toBeUndefined();
  });

  it('admits the same person through the team leg when the record belongs to this app', async () => {
    const ERIN = 'ou_erin_sameapp';
    botConfig.larkTransport = { mode: 'hosted' };
    delete botConfig.allowedChatGroups;
    noteSenderUnionId(APP, ERIN, 'on_erin_same');
    vi.spyOn(teamStore, 'isPlatformTeamMember').mockImplementation((_dir, app, union) =>
      app === APP && union === 'on_erin_same');
    const session = { identityPrincipalOpenId: ERIN, chatId: 'oc_replay', chatType: 'group' as const };
    expect(sessionPrincipalOpenId(session, APP)).toBe(ERIN);
  });
});
