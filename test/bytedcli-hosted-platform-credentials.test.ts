import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../src/bot-registry.js';
import { createBytedcliHostCredentialResolver } from '../src/core/bytedcli-broker-credentials.js';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { runBytedcliSafeCommand } from '../src/core/bytedcli-safe-commands.js';
import { hostedTurnProvenance } from '../src/core/hosted-turn-provenance.js';
import { resolveBytedcliAuthority } from '../src/core/bytedcli-broker-authority.js';
import { __setPlatformCredentialDepsForTest, activePlatformCredentialBindingKey } from '../src/core/platform-credential-source.js';
import { clearPlatformBinding, setPrimaryPlatformBinding, upsertPlatformBinding, writePlatformBinding } from '../src/platform/binding.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import type { CredentialGrantRequest } from '../src/platform/credential-grant-client.js';
import { hostedTurnGolden } from './helpers/hosted-turn-proof.js';
import { bytedcliHomeFor } from '../src/services/bytedcli-auth.js';

const PRIMARY = 'https://primary.example.test';
const HOSTED = 'https://hosted.example.test';
const OTHER = 'https://other.example.test';
const APP = 'cli_example';
const SESSION = 'session-m4';
const TURN = 'om_turn_m4';
const DIGEST = 'f9090bf914e03aa1a3449ba1d33ab739f68280931f0a49fdc38f6bbfa5aa3d55';
const roots: string[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(hostedTurnGolden.iat * 1000 + 1000);
});
afterEach(() => {
  __setPlatformCredentialDepsForTest(null);
  hostedTurnProvenance.clearSession(SESSION);
  clearPlatformBinding();
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
  vi.useRealTimers();
});

function setup(hosted = true) {
  writePlatformBinding({ platformUrl: PRIMARY, machineId: 'machine-primary', machineToken: 'primary-token' });
  upsertPlatformBinding({ platformUrl: HOSTED, machineId: 'machine-hosted', machineToken: 'hosted-token' });
  let transport: BotConfig['larkTransport'] = hosted ? { mode: 'hosted', platformUrl: HOSTED } : undefined;
  const root = mkdtempSync(join(tmpdir(), 'bytedcli-hosted-')); roots.push(root);
  const jwt = `e30.${Buffer.from(JSON.stringify({ region: 'cn', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.signature`;
  const grants: Array<{ request: CredentialGrantRequest; platformUrl: string }> = [];
  let duringGrant = () => {};
  __setPlatformCredentialDepsForTest({ requestGrant: async (request, options) => {
    grants.push({ request, platformUrl: options.binding.platformUrl });
    duringGrant();
    if (hosted && (options.binding.platformUrl !== HOSTED || request.hostedTurn?.turnGrantId !== 'grant-2026-0001'
      || request.hostedTurn.requestDigest !== DIGEST)) {
      return { ok: false, reason: 'forbidden', status: 403, error: 'hosted_turn_required' };
    }
    return { ok: true, value: { tool: 'bytedcli', unionId: request.unionId, expiresAt: Date.now() + 60_000,
      variables: { BYTEDCLI_USER_CLOUD_JWT: jwt, BYTEDCLI_USER_CLOUD_JWT_CN: jwt }, cloudJwtRegions: ['cn'] } };
  } });
  const sdkCalls: string[][] = [];
  const options = {
    machineHome: root, privateRoot: join(root, 'private'),
    botConfig: (appId: string) => ({ larkAppId: appId, larkTransport: transport }),
    trustedCli: async () => ({ executable: '/trusted/node', prefixArgs: [], path: '/trusted:/usr/bin:/bin',
      version: '0.199.0', stillCurrent: () => true }),
    run: async (input: { argv: readonly string[] }) => {
      sdkCalls.push([...input.argv]);
      const fileIndex = input.argv.indexOf('--bytecloud-user-jwt-file');
      if (fileIndex < 0) return { stdout: Buffer.from('{"status":"success","data":{"authenticated":false}}'),
        stderr: Buffer.alloc(0), exitCode: 0 };
      expect(input.argv).toContain('userinfo');
      expect(readFileSync(input.argv[fileIndex + 1]!, 'utf8')).toBe(jwt);
      return { stdout: Buffer.from(JSON.stringify({ status: 'success', data: {
        auth_source: 'request_jwt', username: 'person', email: 'person@example.test',
      } })), stderr: Buffer.alloc(0), exitCode: 0 };
    },
  };
  const authority = { daemonBootId: 'boot', botAppId: APP, sessionId: SESSION, turnId: 'arrival-other',
    identityTurnId: TURN, workerGeneration: 3, dispatchAttempt: 1, policyFingerprint: 'policy',
    executionIdentity: 'actor' as const,
    actor: { source: 'auto' as const, unionId: 'on_person', credentialOpenId: 'ou_person', verifiedEmail: 'person@example.test' },
    recheck: async () => undefined };
  const leaseRequest = { region: 'cn' as const, actor: authority.actor, botAppId: APP, sessionId: SESSION,
    identityTurnId: TURN, recheck: authority.recheck, signal: new AbortController().signal };
  const bindTurn = () => {
    const claims = JSON.parse(hostedTurnGolden.payloadJson);
    const ref = hostedTurnProvenance.capture({ appId: APP, eventId: claims.eventId, eventType: claims.eventType,
      generation: 42, incarnation: 7, turnProof: hostedTurnGolden.token, turnGrantId: claims.turnGrantId });
    hostedTurnProvenance.bind(ref, { appId: APP, sessionId: SESSION, turnId: TURN, dispatchAttempt: 1, workerGeneration: 3 });
  };
  return { options, authority, leaseRequest, grants, sdkCalls, bindTurn,
    setTransport: (next: BotConfig['larkTransport']) => { transport = next; },
    duringGrant: (run: () => void) => { duringGrant = run; } };
}

describe('ByteCLI hosted platform credentials through production lease assembly', () => {
  it.each(['selfdo', 'status'] as const)('carries the executing hosted turn through %s and uses its exact platform binding', async action => {
    const s = setup(); s.bindTurn();
    const leases = await createBytedcliHostCredentialResolver(s.options);
    let businessCalls = 0;
    const executor = new BytedcliExecutor({ privateRoot: join(s.options.machineHome, 'requests'), leases,
      trustedCli: s.options.trustedCli, audit: { append: async () => {} }, hostApi: async input => {
        businessCalls++; input.onDispatch();
        return { stdout: Buffer.from('{"success":true,"data":{"ready":true}}'), stderr: Buffer.alloc(0), exitCode: 0 };
      } });
    try {
      const request = { requestId: `hosted-${action}`, authority: s.authority,
        operation: parseBytedcliOperation(action === 'selfdo'
          ? ['--json', 'skill-api', 'selfdo.auth.me', '--request', '{}'] : ['--json', 'auth', 'status']) };
      const response = action === 'selfdo' ? await executor.execute(request) : await runBytedcliSafeCommand(request, async () => leases);
      expect(response).toMatchObject({ outcome: 'completed', exitCode: 0, effectiveIdentity: { kind: 'actor' } });
      const output = Buffer.from(response.stdoutBase64, 'base64').toString();
      expect(JSON.parse(output)).toEqual(action === 'selfdo' ? { success: true, data: { ready: true } }
        : { state: 'authorized', identity: 'actor', source: 'platform' });
      expect(businessCalls).toBe(action === 'selfdo' ? 1 : 0);
      expect(s.grants).toHaveLength(1);
      expect(s.grants[0]).toMatchObject({ platformUrl: HOSTED, request: {
        appId: APP, sessionId: SESSION, turnId: TURN, unionId: 'on_person', cloudJwtRegions: ['cn'],
        hostedTurn: { turnProof: hostedTurnGolden.token, turnGrantId: 'grant-2026-0001', requestDigest: DIGEST },
      } });
      expect(output).not.toContain(hostedTurnGolden.token);
      expect(s.sdkCalls).toHaveLength(1);
    } finally { await executor.close(); }
  });

  it.each(['absent', 'other-turn', 'released'] as const)('refuses %s hosted provenance before requesting credentials', async state => {
    const s = setup();
    if (state !== 'absent') s.bindTurn();
    if (state === 'released') hostedTurnProvenance.releaseTurn(APP, SESSION, TURN, 1);
    const leases = await createBytedcliHostCredentialResolver(s.options);
    await expect(leases.actor({ ...s.leaseRequest, ...(state === 'other-turn' ? { identityTurnId: 'om_unbound' } : {}) }))
      .rejects.toMatchObject({ code: 'executor_unavailable' });
    expect(s.grants).toEqual([]);
    expect(s.sdkCalls).toEqual([]);
  });

  it('keeps direct bots on their primary platform without hosted turn material', async () => {
    const s = setup(false);
    const leases = await createBytedcliHostCredentialResolver(s.options);
    expect(await leases.actor(s.leaseRequest)).toMatchObject({ kind: 'actor', source: 'platform' });
    expect(s.grants[0]?.platformUrl).toBe(PRIMARY);
    expect(s.grants[0]?.request.hostedTurn).toBeUndefined();
  });

  it('does not borrow the primary binding or local credentials for an unbound hosted platform', async () => {
    const s = setup(); s.bindTurn();
    mkdirSync(bytedcliHomeFor('ou_person'), { recursive: true, mode: 0o700 });
    s.setTransport({ mode: 'hosted', platformUrl: 'https://unknown.example.test' });
    const leases = await createBytedcliHostCredentialResolver(s.options);
    await expect(leases.actor(s.leaseRequest)).rejects.toMatchObject({ code: 'executor_unavailable' });
    expect(s.grants).toEqual([]);
    expect(s.sdkCalls).toEqual([]);
  });

  it('invalidates the lease when the hosted bot changes platform during the grant', async () => {
    const s = setup(); s.bindTurn();
    s.duringGrant(() => s.setTransport({ mode: 'hosted', platformUrl: PRIMARY }));
    const leases = await createBytedcliHostCredentialResolver(s.options);
    await expect(leases.actor(s.leaseRequest)).rejects.toMatchObject({ code: 'binding_changed' });
    expect(s.sdkCalls).toEqual([]);
  });

  it('rechecks the hosted binding after returning a lease', async () => {
    const s = setup(); s.bindTurn();
    const leases = await createBytedcliHostCredentialResolver(s.options);
    const lease = await leases.actor(s.leaseRequest);
    s.setTransport({ mode: 'hosted', platformUrl: PRIMARY });
    expect(await lease.stillCurrent()).toBe('binding_changed');
  });

  it('refuses a host configuration for a different bot before resolving any credentials', async () => {
    const s = setup(); s.bindTurn();
    const leases = await createBytedcliHostCredentialResolver({ ...s.options,
      botConfig: () => ({ larkAppId: 'cli_other', larkTransport: { mode: 'hosted', platformUrl: HOSTED } }) });
    await expect(leases.actor(s.leaseRequest)).rejects.toMatchObject({ code: 'execution_unverified' });
    expect(s.grants).toEqual([]);
    expect(s.sdkCalls).toEqual([]);
  });

  it('keeps a dispatched hosted write current when only the primary platform changes', async () => {
    const s = setup(); s.bindTurn();
    upsertPlatformBinding({ platformUrl: OTHER, machineId: 'machine-other', machineToken: 'other-token' });
    const procStart = readProcessStartIdentity(process.pid)!;
    const ds: any = {
      session: { sessionId: SESSION, status: 'active', backendType: 'pty' },
      larkAppId: APP, chatId: 'oc_hosted', workerGeneration: 3,
      worker: { pid: process.pid, killed: false },
      localProcessAttestation: { backendType: 'pty', workerGeneration: 3, cliPid: process.pid, cliProcStart: procStart },
      managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'arrival-other', identityTurnId: TURN,
        dispatchAttempt: 1, trustedCaller: { senderType: 'user', requestUserOpenId: 'ou_person', requestUserUnionId: 'on_person' },
        callerOpenId: 'ou_person', preexistingProcessIdentities: [`${process.pid}:${procStart}`] },
    };
    const policy = { enabled: true, capabilities: ['bytecloud'] as 'bytecloud'[],
      bytecloudExecution: 'read-machine-write-actor' as const, credentialSource: 'platform' as const };
    const operation = parseBytedcliOperation(['codebase', 'mr', 'close', '42', '--repo', 'ns/repo']);
    const admitted = await resolveBytedcliAuthority({
      daemonBootId: 'boot', dataDir: join(s.options.machineHome, 'authority'),
      findSession: id => id === SESSION ? ds : undefined, botConfig: s.options.botConfig,
      policy: () => policy, contains: () => true, canTalk: () => true,
      identity: async (_app, openId) => ({ openId, type: 'user' as const, email: 'person@example.test' }),
      unionIdentity: async () => undefined, schedule: () => undefined, authEpoch: () => 0,
    }, SESSION, { pid: process.pid, procStart }, operation);
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;
    const primaryBefore = activePlatformCredentialBindingKey();
    const hostedBefore = activePlatformCredentialBindingKey(HOSTED);
    let primaryAfter: string | undefined;
    let hostedAfter: string | undefined;
    let businessCalls = 0;
    const leases = await createBytedcliHostCredentialResolver(s.options);
    const executor = new BytedcliExecutor({ privateRoot: join(s.options.machineHome, 'requests'), leases,
      trustedCli: s.options.trustedCli, audit: { append: async () => {} }, run: async () => {
        businessCalls++;
        setPrimaryPlatformBinding(OTHER);
        primaryAfter = activePlatformCredentialBindingKey();
        hostedAfter = activePlatformCredentialBindingKey(HOSTED);
        return { stdout: Buffer.from('{"success":true}'), stderr: Buffer.alloc(0), exitCode: 0 };
      } });
    try {
      const response = await executor.execute({ requestId: 'hosted-primary-switch', operation, authority: admitted.authority });
      expect(response).toMatchObject({ outcome: 'completed', exitCode: 0, effectiveIdentity: { kind: 'actor' } });
      expect(businessCalls).toBe(1);
      expect(primaryAfter).not.toBe(primaryBefore);
      expect(hostedAfter).toBe(hostedBefore);
      expect(await admitted.authority.recheck()).toBeUndefined();
      expect(s.grants).toHaveLength(1);
      expect(s.grants[0]?.platformUrl).toBe(HOSTED);
      upsertPlatformBinding({ platformUrl: HOSTED, machineId: 'machine-hosted-rebound', machineToken: 'hosted-token-new' });
      expect(await admitted.authority.recheck()).toBe('binding_changed');
    } finally { await executor.close(); }
  });
});
