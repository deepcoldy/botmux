import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as registry from '../src/bot-registry.js';
import * as identities from '../src/im/lark/identity-cache.js';
import * as tokens from '../src/utils/user-token.js';
import { config } from '../src/config.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import { __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import { readAttestedProcessStartIdentity } from '../src/utils/process-identity.js';
import { larkToolBindingPath, prepareLarkToolEnv } from '../src/core/lark-tool-binding.js';
import type { CredentialGrantRequest } from '../src/platform/credential-grant-client.js';

const APP = 'cli_principal_boundary';
const SID = 's-principal-boundary';
const ALICE = 'ou_alice';
const BOB = 'ou_bobby';
const OWNER = 'ou_owner';

type Route = 'identity' | 'actor' | 'lark';
const routes: Route[] = ['identity', 'actor', 'lark'];

describe.skipIf(process.platform !== 'linux')('session-principal IPC process and admission boundary', () => {
  let ipc: IpcServerHandle | undefined;
  let dataDir: string;
  let previousDataDir: string;
  let decoy: ChildProcess;
  let ds: any;
  let botConfig: any;
  let botState: any;
  let grants: CredentialGrantRequest[];
  let revokePrincipalDuringGrant: boolean;
  let grantHook: () => void;
  let grantExpiresAt: number;
  const cloudJwt = (who: string) =>
    `e30.${Buffer.from(JSON.stringify({ region: 'cn', exp: Math.floor(grantExpiresAt / 1000), who })).toString('base64url')}.fixture`;

  beforeEach(async () => {
    // Mint and check the same fixture even when the IPC call crosses a second.
    grantExpiresAt = Date.now() + 3_600_000;
    dataDir = mkdtempSync(join(tmpdir(), 'session-principal-peer-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    // The caller (this test process) is genuinely outside this attested CLI root.
    decoy = spawn('sleep', ['60']);
    const decoyPid = decoy.pid!;
    const decoyStart = readAttestedProcessStartIdentity(decoyPid);
    expect(decoyStart).toBeTruthy();
    grants = [];
    revokePrincipalDuringGrant = false;
    grantHook = () => {};
    ds = {
      session: { sessionId: SID, status: 'active', backendType: 'pty', chatId: 'oc_boundary', larkAppId: APP, identityPrincipalOpenId: ALICE },
      larkAppId: APP, chatId: 'oc_boundary', workerGeneration: 7,
      worker: { pid: process.pid, killed: false },
      reportedIdentityModel: { model: 'proven', sandboxEngaged: false, loopbackShared: true,
        workerPid: process.pid, workerGeneration: 7, reportedAt: 1 },
      localProcessAttestation: { backendType: 'pty', workerGeneration: 7, cliPid: decoyPid, cliProcStart: decoyStart },
      managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'om_turn', dispatchAttempt: 1,
        callerOpenId: ALICE, preexistingProcessIdentities: [`${decoyPid}:${decoyStart}`] },
    };
    botConfig = {
      larkAppId: APP, larkAppSecret: 'secret', brand: 'feishu', larkToolBinding: true, backendType: 'pty',
      allowedUsers: [ALICE, BOB, OWNER],
      triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli', 'lark-cli'], credentialSource: 'platform' }),
    };
    botState = { config: botConfig, resolvedAllowedUsers: [ALICE, BOB, OWNER], resolvedBlockedUsers: [] };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === SID ? ds : undefined);
    vi.spyOn(workerPool, 'identityModelRefusalReason').mockReturnValue(undefined);
    vi.spyOn(registry, 'getBot').mockImplementation(() => botState);
    vi.spyOn(registry, 'getOwnerOpenId').mockReturnValue(undefined);
    vi.spyOn(tokens, 'resolveUserToken').mockResolvedValue(null);
    vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockImplementation(async (_app, openId) =>
      ({ openId, type: 'user', email: `${openId.slice(3)}@example.test` }) as any);
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async (_app, openId) => openId.replace(/^ou_/, 'on_'),
      requestGrant: async req => {
        grants.push(req);
        grantHook();
        if (revokePrincipalDuringGrant) {
          botState.resolvedAllowedUsers = [BOB, OWNER];
          botState.resolvedBlockedUsers = [ALICE];
          botConfig.allowedUsers = [BOB, OWNER];
        }
        return { ok: true, value: {
          tool: req.tool, unionId: req.unionId, expiresAt: grantExpiresAt,
          variables: req.tool === 'lark-cli'
            ? { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: `uat-${req.unionId}` }
            : { BYTEDCLI_USER_CLOUD_JWT: cloudJwt(req.unionId), BYTEDCLI_USER_CODE_JWT: cloudJwt(`${req.unionId}-code`) },
          person: { email: `${req.unionId.slice(3)}@example.test` },
        } };
      },
    });
    __resetPlatformAuthorizationRequestForTest();
    setIpcAuthSecret('principal-boundary-key');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    await ipc?.close();
    ipc = undefined;
    if (decoy.exitCode === null && decoy.signalCode === null) {
      const exited = once(decoy, 'exit');
      decoy.kill('SIGKILL');
      await exited;
    }
    setIpcAuthSecret(null);
    __setPlatformCredentialDepsForTest(null);
    __resetPlatformAuthorizationRequestForTest();
    config.session.dataDir = previousDataDir;
    vi.restoreAllMocks();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const accessKeyOf = (sessionId: string) =>
    prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir, sessionId, appId: APP }).accessKey;
  const sessionKey = () => ({ 'x-botmux-lark-session': accessKeyOf(SID) });

  /** `withKey` sends this session's access key, or the given key verbatim. */
  async function call(route: Route, fields: Record<string, unknown> = {}, withKey: boolean | string = false) {
    const keyHeader = typeof withKey === 'string' ? { 'x-botmux-lark-session': withKey } : withKey ? sessionKey() : {};
    if (route === 'actor') {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-actor`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...keyHeader },
        body: JSON.stringify({ sessionId: SID, ...fields }),
      });
      return { status: response.status, body: await response.json() as any };
    }
    if (route === 'lark') {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/${SID}/lark-tool-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...sessionKey() },
        body: JSON.stringify({ mode: 'user', ...fields }),
      });
      return { status: response.status, body: await response.json() as any };
    }
    const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...keyHeader },
      body: JSON.stringify({ sessionId: SID, tool: 'bytedcli', ...fields }),
    });
    return { status: response.status, body: await response.json() as any };
  }

  function callerAtAttestedRootAfterTurnEnded() {
    const procStart = readAttestedProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    ds.localProcessAttestation = { backendType: 'pty', workerGeneration: 7, cliPid: process.pid, cliProcStart: procStart };
    ds.managedTurnOrigin = undefined;
  }

  it.each(routes)('refuses %s outside session lineage even with the session access key unless the bot opted in', async route => {
    const response = await call(route, {}, true);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_alice'));
    expect(JSON.stringify(response.body)).not.toContain('uat-on_alice');
    expect(grants).toEqual([]);
  });

  it.each(['identity', 'actor'] as const)('refuses %s without session lineage or the session access key and makes no grant', async route => {
    botConfig.sessionKeyProof = true;
    const response = await call(route);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_alice'));
    expect(grants).toEqual([]);
  });

  it.each(routes)('serves %s outside session lineage as the session principal with the session access key', async route => {
    botConfig.sessionKeyProof = true;
    const response = await call(route, {}, true);
    expect(response.status).toBe(200);
    if (route === 'identity') expect(response.body.env).toContain(cloudJwt('on_alice'));
    if (route === 'actor') expect(response.body).toMatchObject({ actor: { email: 'alice@example.test' } });
    if (route === 'lark') expect(response.body).toMatchObject({ ok: true, credential: 'uat-on_alice' });
    expect(grants.every(grant => grant.unionId === 'on_alice')).toBe(true);
  });

  it.each(routes)('refuses %s with the session access key while the session has no reserved worker generation', async route => {
    botConfig.sessionKeyProof = true;
    delete ds.workerGeneration;
    const response = await call(route, {}, true);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_alice'));
    expect(JSON.stringify(response.body)).not.toContain('uat-on_alice');
    expect(grants).toEqual([]);
  });

  it.each(['identity', 'actor'] as const)('refuses %s with an access key bound to another session', async route => {
    botConfig.sessionKeyProof = true;
    accessKeyOf(SID);
    const otherKey = accessKeyOf('s-principal-other');
    expect((await call(route, {}, otherKey)).status).toBe(403);
    copyFileSync(larkToolBindingPath(dataDir, 's-principal-other'), larkToolBindingPath(dataDir, SID));
    expect((await call(route, {}, otherKey)).status).toBe(403);
    expect(grants).toEqual([]);
  });

  it('refuses an actor fallback with the session access key when the worker generation changes during the grant', async () => {
    botConfig.sessionKeyProof = true;
    grantHook = () => { ds.workerGeneration = 8; };
    const response = await call('actor', {}, true);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain('alice@example.test');
    expect(grants.length).toBeGreaterThan(0);
  });

  it('refuses an arbitrary as principal with the session access key but without live-turn speaker proof', async () => {
    botConfig.sessionKeyProof = true;
    const response = await call('identity', { as: BOB }, true);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_bobby'));
    expect(grants).toEqual([]);
  });

  it('refuses an arbitrary as principal without live-turn speaker proof', async () => {
    const response = await call('identity', { as: BOB });
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_bobby'));
    expect(grants).toEqual([]);
  });

  it('does not replace an exact scheduled actor query with the session principal', async () => {
    callerAtAttestedRootAfterTurnEnded();
    const response = await call('actor', { expectedScheduledTurnId: 'schedule:abcdef12:12345678-1234-1234-1234-123456789abc' });
    expect(response.status).toBe(403);
    expect(grants).toEqual([]);
  });

  function callerAtAttestedRootWithLiveTurn() {
    const procStart = readAttestedProcessStartIdentity(process.pid);
    expect(procStart).toBeTruthy();
    // The real peer is the attested root but is absent from the turn's pre-existing
    // snapshot, so the initial live-turn proof succeeds without mocking /proc.
    ds.localProcessAttestation = { backendType: 'pty', workerGeneration: 7, cliPid: process.pid, cliProcStart: procStart };
  }

  it('refuses a principal fallback when the worker generation changes during the grant', async () => {
    callerAtAttestedRootWithLiveTurn();
    ds.session.identityPrincipalOpenId = BOB;
    grantHook = () => {
      ds.workerGeneration = 8;
      ds.managedTurnOrigin = { ...ds.managedTurnOrigin, turnId: 'om_t2', callerOpenId: BOB };
    };
    const response = await call('identity');
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_bobby'));
  });

  it('refuses a Lark principal fallback when the worker generation changes during contact resolution', async () => {
    callerAtAttestedRootWithLiveTurn();
    ds.session.identityPrincipalOpenId = BOB;
    let enterContact!: () => void;
    let releaseContact!: () => void;
    const entered = new Promise<void>(resolve => { enterContact = resolve; });
    const release = new Promise<void>(resolve => { releaseContact = resolve; });
    vi.mocked(identities.resolveVerifiedUserIdentity).mockImplementation(async (_app, openId) => {
      if (openId === ALICE) {
        enterContact();
        await release;
        return null;
      }
      return { openId, type: 'user', email: `${openId.slice(3)}@example.test` } as any;
    });
    const pending = call('lark');
    await entered;
    ds.workerGeneration = 8;
    ds.managedTurnOrigin = { ...ds.managedTurnOrigin, turnId: 'om_t2', callerOpenId: BOB };
    releaseContact();
    const response = await pending;
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain('uat-on_bobby');
    expect(grants).toEqual([]);
  });

  it.each(routes)('allows %s after the turn ended while the caller remains at the attested session root', async route => {
    callerAtAttestedRootAfterTurnEnded();
    const response = await call(route);
    expect(response.status).toBe(200);
    if (route === 'identity') expect(response.body.env).toContain(cloudJwt('on_alice'));
    if (route === 'actor') expect(response.body).toMatchObject({ actor: { email: 'alice@example.test' }, turnId: `session:${ALICE}` });
    if (route === 'lark') expect(response.body).toMatchObject({ ok: true, credential: 'uat-on_alice' });
    expect(grants.length).toBeGreaterThan(0);
    expect(grants.every(grant => grant.unionId === 'on_alice')).toBe(true);
  });

  it.each(routes)('refuses a revoked principal for %s with zero grant even inside the session root', async route => {
    callerAtAttestedRootAfterTurnEnded();
    botState.resolvedAllowedUsers = [BOB, OWNER];
    botState.resolvedBlockedUsers = [ALICE];
    botConfig.allowedUsers = [BOB, OWNER];
    const response = await call(route);
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_alice'));
    expect(JSON.stringify(response.body)).not.toContain('uat-on_alice');
    expect(grants).toEqual([]);
  });

  it('does not return credentials when principal admission is revoked during the provider await', async () => {
    callerAtAttestedRootAfterTurnEnded();
    revokePrincipalDuringGrant = true;
    const response = await call('identity');
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain(cloudJwt('on_alice'));
    expect(grants.length).toBeGreaterThan(0);
  });
});
