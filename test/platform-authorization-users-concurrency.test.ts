import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listConfiguredAuthorizationUsers, revokePlatformAuthorizationUser } from '../src/services/platform-authorization-users.js';
import { recordPerson, personOf } from '../src/services/person-directory.js';
import { readCliAuthEpoch, captureCliAuthEpochFile } from '../src/services/cli-auth-epoch.js';
import { bumpCliAuthEpoch } from '../src/services/cli-auth-epoch.js';
import * as atomicWrite from '../src/utils/atomic-write.js';
import { spawnSyncTsEvalWithRepoImports, spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { publishTurnCliIdentity, refreshExpiredPlatformBytedcli } from '../src/core/turn-cli-identity.js';
import { activeIdentityTurns, clearActiveIdentityTurns } from '../src/core/active-identity-turns.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import { forgetProvenIdentityContent, rememberProvenIdentityContent, recallProvenIdentityContent, sessionIdentityPath, writeSessionIdentity, renderIdentityWrapper, renderIdentityEnv, publishActiveTurn } from '../src/core/cli-identity.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { resolveBytedcliAuthority, type BytedcliAuthorityDependencies } from '../src/core/bytedcli-broker-authority.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const appId = 'cli_machine_auth_fixture';
const sessionId = 'machine-auth-fixture-session';
const policy = parseTriggerUserAuthConfig({ enabled: true, capabilities: ['bytecloud'], credentialSource: 'platform' })!;
const configuration = { larkAppId: appId, larkAppSecret: 'fixture', brand: 'feishu' as const, triggerUserAuth: policy } as any;
let dataDir: string;
let server: Server | undefined;

beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'botmux-machine-auth-fixture-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  __setPlatformCredentialDepsForTest(null);
  forgetProvenIdentityContent(dataDir, sessionId);
  clearActiveIdentityTurns(dataDir, sessionId);
  if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
  server = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

async function platform(unionId: string, handler?: (request: IncomingMessage, response: ServerResponse) => boolean) {
  let committed = false;
  server = createServer((request, response) => {
    if (handler?.(request, response)) return;
    if (request.method === 'DELETE') committed = true;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(request.method === 'DELETE'
      ? { ok: true, machineId: 'machine-fixture', unionId, scope: 'machine', revoked: true }
      : { ok: true, machineId: 'machine-fixture', coverage: 'platform-authorizations', users: [{ unionId, credentials: [{ tool: 'bytedcli', state: committed ? 'revoked' : 'authorized', basis: 'machine' }] }] }));
  });
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  return {
    binding: { platformUrl: `http://127.0.0.1:${(server.address() as any).port}`, machineId: 'machine-fixture', machineToken: 'fixture-token' },
    committed: () => committed,
  };
}

function grant(unionId: string) {
  return { ok: true as const, value: { tool: 'bytedcli' as const, unionId, expiresAt: Date.now() + 3_600_000,
    variables: { BYTEDCLI_USER_CLOUD_JWT: 'fixture-cloud', BYTEDCLI_USER_CODE_JWT: 'fixture-code' } } };
}

describe('machine revocation with real local state and remote barriers', () => {
  it.each(['proven', undefined] as const)('refuses platform publication when the resolved person cannot be recorded (%s)', async storageModel => {
    const openId = `ou_unrecorded_fixture_${storageModel ?? 'file'}`, unionId = `on_unrecorded_fixture_${storageModel ?? 'file'}`;
    const blockedRecord = join(homedir(), '.botmux', 'data', 'person-directory', `${openId}.json`);
    mkdirSync(blockedRecord, { recursive: true });
    const backend = await platform(unionId);
    let requests = 0;
    __setPlatformCredentialDepsForTest({ readBinding: () => backend.binding, resolveUnionId: async () => unionId,
      requestGrant: async () => { requests++; return grant(unionId); } });
    try {
      const outcomes = await publishTurnCliIdentity({ botConfig: configuration, sessionDataDir: dataDir, sessionId,
        senderOpenId: openId, turnId: 'unrecorded', storageModel });
      expect(personOf(openId)).toBeUndefined();
      expect(outcomes.find(outcome => outcome.tool === 'bytedcli')?.state).toBe('unavailable');
      expect(requests).toBe(0);
      const content = storageModel === 'proven'
        ? recallProvenIdentityContent(dataDir, sessionId, 'unrecorded', 'bytedcli')
        : readFileSync(sessionIdentityPath(dataDir, sessionId, 'bytedcli'), 'utf8');
      expect(content ?? '').not.toContain('fixture-cloud');
      await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
      expect(storageModel === 'proven'
        ? recallProvenIdentityContent(dataDir, sessionId, 'unrecorded', 'bytedcli') ?? ''
        : readFileSync(sessionIdentityPath(dataDir, sessionId, 'bytedcli'), 'utf8')).not.toContain('fixture-cloud');
    } finally { rmSync(blockedRecord, { recursive: true, force: true }); }
  });

  it.each(['proven', undefined] as const)('denies an in-flight initial publication after remote revoke (%s)', async storageModel => {
    const openId = `ou_initial_fixture_${storageModel ?? 'file'}`, unionId = `on_initial_fixture_${storageModel ?? 'file'}`;
    recordPerson(appId, openId, unionId);
    const backend = await platform(unionId);
    const entered = deferred(), release = deferred();
    __setPlatformCredentialDepsForTest({ readBinding: () => backend.binding, resolveUnionId: async () => unionId,
      requestGrant: async () => { entered.resolve(); await release.promise; return grant(unionId); } });
    const pending = publishTurnCliIdentity({ botConfig: configuration, sessionDataDir: dataDir, sessionId, senderOpenId: openId, turnId: 'initial', storageModel });
    await entered.promise;
    const revoked = await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
    release.resolve();
    expect(revoked.cacheInvalidated).toBe(true);
    expect(backend.committed()).toBe(true);
    expect((await pending).every(outcome => outcome.state === 'off')).toBe(true);
    expect(recallProvenIdentityContent(dataDir, sessionId, 'initial', 'bytedcli')).toBeUndefined();
    expect(existsSync(sessionIdentityPath(dataDir, sessionId, 'bytedcli'))).toBe(false);
  });

  it.each(['proven', undefined] as const)('keeps a newer admitted publication and its turn pin when an older principal fence fails (%s)', async storageModel => {
    const suffix = storageModel ?? 'single';
    const openA = `ou_old_principal_${suffix}`, unionA = `on_old_principal_${suffix}`;
    const openB = `ou_new_principal_${suffix}`, unionB = `on_new_principal_${suffix}`;
    recordPerson(appId, openA, unionA);
    recordPerson(appId, openB, unionB);
    let principal = openA;
    const entered = deferred(), release = deferred();
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm1' }),
      resolveUnionId: async (_app, openId) => openId === openA ? unionA : unionB,
      requestGrant: async request => {
        if (request.unionId === unionA) { entered.resolve(); await release.promise; }
        const result = grant(request.unionId);
        result.value.variables.BYTEDCLI_USER_CLOUD_JWT = `cloud-${request.unionId}`;
        return result;
      },
    });
    const turnId = `shared-principal-turn-${suffix}`;
    const publish = (openId: string) => publishTurnCliIdentity({
      botConfig: configuration, sessionDataDir: dataDir, sessionId, senderOpenId: openId, turnId, storageModel,
      validateBeforeWrite: () => principal === openId,
    });
    const body = () => storageModel === 'proven'
      ? recallProvenIdentityContent(dataDir, sessionId, turnId, 'bytedcli') ?? ''
      : existsSync(sessionIdentityPath(dataDir, sessionId, 'bytedcli'))
        ? readFileSync(sessionIdentityPath(dataDir, sessionId, 'bytedcli'), 'utf8') : '';
    const older = publish(openA);
    await entered.promise;
    principal = openB;
    await publish(openB);
    expect(body()).toContain(`cloud-${unionB}`);
    expect(activeIdentityTurns(dataDir, sessionId)).toContain(turnId);
    release.resolve();
    await older;
    expect(body()).toContain(`cloud-${unionB}`);
    expect(activeIdentityTurns(dataDir, sessionId)).toContain(turnId);
  });

  it.each(['proven', undefined] as const)('does not let an older provider denial overwrite a newer user publication (%s)', async storageModel => {
    const suffix = storageModel ?? 'single';
    const openA = `ou_old_denied_${suffix}`, unionA = `on_old_denied_${suffix}`;
    const openB = `ou_new_user_after_denied_${suffix}`, unionB = `on_new_user_after_denied_${suffix}`;
    recordPerson(appId, openA, unionA);
    recordPerson(appId, openB, unionB);
    let principal = openA;
    const entered = deferred(), release = deferred();
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm1' }),
      resolveUnionId: async (_app, openId) => openId === openA ? unionA : unionB,
      requestGrant: async request => {
        if (request.unionId === unionA) {
          entered.resolve();
          await release.promise;
          return { ok: false as const, reason: 'network' as const, error: 'old provider outage' };
        }
        const result = grant(request.unionId);
        result.value.variables.BYTEDCLI_USER_CLOUD_JWT = `cloud-${request.unionId}`;
        return result;
      },
    });
    const turnId = `shared-old-denied-turn-${suffix}`;
    const publish = (openId: string) => publishTurnCliIdentity({
      botConfig: configuration, sessionDataDir: dataDir, sessionId, senderOpenId: openId, turnId, storageModel,
      validateBeforeWrite: () => principal === openId,
    });
    const body = () => storageModel === 'proven'
      ? recallProvenIdentityContent(dataDir, sessionId, turnId, 'bytedcli') ?? ''
      : existsSync(sessionIdentityPath(dataDir, sessionId, 'bytedcli'))
        ? readFileSync(sessionIdentityPath(dataDir, sessionId, 'bytedcli'), 'utf8') : '';
    const older = publish(openA);
    await entered.promise;
    principal = openB;
    await publish(openB);
    expect(body()).toContain(`cloud-${unionB}`);
    release.resolve();
    await older;
    expect(body()).toContain(`cloud-${unionB}`);
    expect(activeIdentityTurns(dataDir, sessionId)).toContain(turnId);
  });

  it('does not leave a readable lease when remote revoke commits but both epoch writes fail', async () => {
    const openId = 'ou_epoch_failure_fixture', unionId = 'on_epoch_failure_fixture';
    recordPerson(appId, openId, unionId);
    const backend = await platform(unionId);
    rememberProvenIdentityContent(dataDir, sessionId, 'partial', 'bytedcli', `BOTMUX_IDENTITY_OPEN_ID='${openId}'\nBOTMUX_IDENTITY_MODE='user'`);
    expect(recallProvenIdentityContent(dataDir, sessionId, 'partial', 'bytedcli')).toBeDefined();
    const epochRoot = join(homedir(), '.botmux', 'data', 'cli-auth-epoch');
    const obstructed = [join(epochRoot, openId), join(epochRoot, unionId)];
    try {
      for (const path of obstructed) mkdirSync(path, { recursive: true });
      const result = await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
      expect(backend.committed()).toBe(true);
      expect(result.cacheInvalidated).toBe(false);
      const usableAfterRemoteCommit = recallProvenIdentityContent(dataDir, sessionId, 'partial', 'bytedcli') !== undefined;
      expect(result.identitiesDropped).toBeGreaterThan(0);
      expect(usableAfterRemoteCommit).toBe(false);
    } finally {
      for (const path of obstructed) rmSync(path, { recursive: true, force: true });
    }
  });

  it('does not revive an in-flight lease after partial local epoch write failure', async () => {
    const openId = 'ou_pending_epoch_failure_fixture', unionId = 'on_pending_epoch_failure_fixture';
    recordPerson(appId, openId, unionId);
    const backend = await platform(unionId);
    const entered = deferred(), release = deferred();
    __setPlatformCredentialDepsForTest({ readBinding: () => backend.binding, resolveUnionId: async () => unionId,
      requestGrant: async () => { entered.resolve(); await release.promise; return grant(unionId); } });
    const pending = publishTurnCliIdentity({ botConfig: configuration, sessionDataDir: dataDir, sessionId, senderOpenId: openId, turnId: 'partial-in-flight', storageModel: 'proven' });
    await entered.promise;
    const epochRoot = join(homedir(), '.botmux', 'data', 'cli-auth-epoch');
    const obstructed = [join(epochRoot, openId), join(epochRoot, unionId)];
    try {
      for (const path of obstructed) mkdirSync(path, { recursive: true });
      const revoked = await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
      release.resolve();
      const outcomes = await pending;
      const revived = recallProvenIdentityContent(dataDir, sessionId, 'partial-in-flight', 'bytedcli') !== undefined;
      expect(backend.committed()).toBe(true);
      expect(revoked.cacheInvalidated).toBe(false);
      expect(outcomes.every(outcome => outcome.state === 'off')).toBe(true);
      expect(revived).toBe(false);
    } finally {
      release.resolve();
      for (const path of obstructed) rmSync(path, { recursive: true, force: true });
    }
  });

  it('does not republish an old authorized roster response after concurrent remote revocation', async () => {
    const unionId = 'on_roster_overlap_fixture';
    const entered = deferred(), release = deferred();
    const backend = await platform(unionId, (request, response) => {
      if (request.method !== 'GET') return false;
      entered.resolve();
      void release.promise.then(() => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, machineId: 'machine-fixture', coverage: 'platform-authorizations', users: [{ unionId,
          credentials: [{ tool: 'bytedcli', state: 'authorized', basis: 'machine' }] }] }));
      });
      return true;
    });
    const pending = listConfiguredAuthorizationUsers({ appId, brand: 'feishu', policy }, { binding: backend.binding });
    await entered.promise;
    await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
    release.resolve();
    await expect(pending).rejects.toMatchObject({ code: 'platform_authorization_changed' });
  });

  it('uses a direct authenticated caller union ID to fence a broker lookup even without a directory mapping', async () => {
    const openId = 'ou_unmapped_broker_fixture', unionId = 'on_unmapped_broker_fixture';
    expect(personOf(openId)).toBeUndefined();
    const backend = await platform(unionId);
    const entered = deferred(), release = deferred();
    const start = readProcessStartIdentity(process.pid)!;
    const ds: any = { session: { sessionId, status: 'active', backendType: 'pty' }, larkAppId: appId, chatId: 'oc_fixture', workerGeneration: 7,
      worker: { pid: process.pid, killed: false }, localProcessAttestation: { backendType: 'pty', workerGeneration: 7, cliPid: process.pid, cliProcStart: start },
      managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'arrival', identityTurnId: 'executing',
        trustedCaller: { senderType: 'user', requestUserOpenId: openId, requestUserUnionId: unionId }, callerOpenId: openId,
        preexistingProcessIdentities: [`${process.pid}:${start}`] } };
    const brokerPolicy: any = { ...policy, bytecloudExecution: 'read-machine-write-actor' };
    const dependencies: BytedcliAuthorityDependencies = { daemonBootId: 'boot', dataDir, findSession: id => id === sessionId ? ds : undefined,
      policy: () => brokerPolicy, contains: () => true, canTalk: () => true,
      identity: async (_app, id) => { entered.resolve(); await release.promise; return { openId: id, type: 'user', email: 'actor@example.test' }; },
      unionIdentity: async () => undefined, schedule: () => undefined, authEpoch: readCliAuthEpoch, bindingKey: () => 'binding' };
    const operation = parseBytedcliOperation(['codebase', 'mr', 'create', '--repo', 'ns/repo', '--head', 'feature', '--base', 'master', '--title', 'fixture']);
    const pending = resolveBytedcliAuthority(dependencies, sessionId, { pid: process.pid, procStart: start }, operation);
    await entered.promise;
    const epochBefore = readCliAuthEpoch(openId);
    await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
    release.resolve();
    const result = await pending;
    expect(backend.committed()).toBe(true);
    expect(readCliAuthEpoch(openId)).toBe(epochBefore);
    expect(result).toMatchObject({ ok: false, errorCode: 'authorization_revoked' });
  });

  it.each(['bytedcli', 'codebase', 'bitscli', 'lark-cli'] as const)('revokes a second daemon single-file same-principal %s wrapper across different session data directories', async tool => {
    const suffix = tool.replace('-', '_');
    const unionId = `on_cross_daemon_wrapper_${suffix}`;
    const firstOpenId = `ou_cross_daemon_first_${suffix}`, secondOpenId = `ou_cross_daemon_second_${suffix}`;
    recordPerson(appId, firstOpenId, unionId);
    recordPerson('cli_second_daemon_fixture', secondOpenId, unionId);
    const backend = await platform(unionId);
    const secondDir = join(dataDir, 'second-daemon');
    mkdirSync(secondDir);
    const real = join(secondDir, 'fixture-tool'), wrapper = join(secondDir, tool);
    writeFileSync(real, '#!/bin/sh\nprintf executed\n', { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper(tool, real, 'single'), { mode: 0o700 });
    writeSessionIdentity(secondDir, sessionId, { tool: 'bytedcli', cloudJwt: 'fixture', codeJwt: 'fixture', openId: secondOpenId, turnId: 'previous' }, 'single');
    writeSessionIdentity(secondDir, sessionId, { tool: 'lark-cli', appId: 'cli_second_daemon_fixture', userAccessToken: 'fixture', openId: secondOpenId, turnId: 'previous' }, 'single');
    rememberProvenIdentityContent(secondDir, sessionId, 'proven', 'bytedcli', `BOTMUX_IDENTITY_OPEN_ID='${secondOpenId}'\nBOTMUX_IDENTITY_MODE='user'`);
    publishActiveTurn(secondDir, sessionId, 'current', undefined, secondOpenId);
    const args = tool === 'lark-cli' ? ['docx', 'get', '--as', 'user'] : ['some-service', 'list'];
    const execute = () => spawnSync(wrapper, args, { env: { ...process.env, SESSION_DATA_DIR: secondDir, BOTMUX_SESSION_ID: sessionId }, encoding: 'utf8' });
    expect(execute().stdout).toBe('executed');
    const epochBefore = readCliAuthEpoch(secondOpenId);
    await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
    const after = execute();
    expect(backend.committed()).toBe(true);
    expect(readCliAuthEpoch(secondOpenId)).toBeGreaterThan(epochBefore);
    expect(existsSync(sessionIdentityPath(secondDir, sessionId, 'bytedcli'))).toBe(true);
    expect(recallProvenIdentityContent(secondDir, sessionId, 'proven', 'bytedcli')).toBeUndefined();
    expect(after.status).toBe(77);
    expect(after.stdout).toBe('');
  });

  it('does not restamp old companion credentials with a revocation occurring between file writes', () => {
    const openId = 'ou_companion_write_overlap', unionId = 'on_companion_write_overlap';
    recordPerson(appId, openId, unionId);
    const real = join(dataDir, 'companion-fixture'), wrapper = join(dataDir, 'codebase');
    writeFileSync(real, '#!/bin/sh\nprintf executed\n', { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('codebase', real, 'single'), { mode: 0o700 });
    const write = atomicWrite.atomicWriteFileSync;
    let revoked = false;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, body, options) => {
      write(path, body, options);
      if (path.endsWith('/bytedcli.env') && !revoked) { revoked = true; bumpCliAuthEpoch(unionId); }
    });
    writeSessionIdentity(dataDir, sessionId, { tool: 'bytedcli', cloudJwt: 'fixture', codeJwt: 'fixture', openId, turnId: 'old-grant' }, 'single');
    publishActiveTurn(dataDir, sessionId, 'old-grant', undefined, openId);
    const result = spawnSync(wrapper, ['mr', 'list'], { env: { ...process.env, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId }, encoding: 'utf8' });
    expect(revoked).toBe(true);
    expect(result.status).toBe(77);
    expect(result.stdout).toBe('');
  });

  it('persists the pending revocation floor for fresh processes after explicit retry', async () => {
    const openId = 'ou_pending_floor_retry_fixture', unionId = 'on_pending_floor_retry_fixture';
    recordPerson(appId, openId, unionId);
    const backend = await platform(unionId);
    const epochRoot = join(homedir(), '.botmux', 'data', 'cli-auth-epoch');
    const path = join(epochRoot, unionId);
    mkdirSync(path, { recursive: true });
    try {
      const partial = await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
      expect(partial.cacheInvalidated).toBe(false);
      const pendingFloor = readCliAuthEpoch(unionId);
      expect(pendingFloor).toBeGreaterThan(0);
      rmSync(path, { recursive: true, force: true });
      const repaired = await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
      expect(repaired.cacheInvalidated).toBe(true);
      const child = spawnSyncTsEvalWithRepoImports(`import { readCliAuthEpoch } from './src/services/cli-auth-epoch.js'; process.stdout.write(String(readCliAuthEpoch('${unionId}')));`, {
        cwd: process.cwd(), env: { ...process.env }, encoding: 'utf8', timeout: 10000,
      });
      expect(child.status).toBe(0);
      expect(Number(child.stdout)).toBeGreaterThanOrEqual(pendingFloor);
    } finally { rmSync(path, { recursive: true, force: true }); }
  });

  it('keeps primary and companion wrappers denied after a second file write fails during revocation', () => {
    const openId = 'ou_partial_companion_fixture', unionId = 'on_partial_companion_fixture';
    recordPerson(appId, openId, unionId);
    const identity = { tool: 'bytedcli' as const, cloudJwt: 'fixture', codeJwt: 'fixture', openId, turnId: 'partial-files' };
    writeSessionIdentity(dataDir, sessionId, identity, 'single');
    const write = atomicWrite.atomicWriteFileSync;
    let revoked = false;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, body, options) => {
      if (path.endsWith('/codebase.env')) throw new Error('injected companion write failure');
      write(path, body, options);
      if (path.endsWith('/bytedcli.env') && !revoked) { revoked = true; bumpCliAuthEpoch(unionId); }
    });
    expect(() => writeSessionIdentity(dataDir, sessionId, identity, 'single')).toThrow();
    publishActiveTurn(dataDir, sessionId, 'partial-files', undefined, openId);
    const real = join(dataDir, 'half-write-fixture');
    writeFileSync(real, '#!/bin/sh\nprintf executed\n', { mode: 0o700 });
    for (const tool of ['bytedcli', 'codebase', 'bitscli'] as const) {
      const wrapper = join(dataDir, `partial-${tool}`);
      writeFileSync(wrapper, renderIdentityWrapper(tool, real, 'single'), { mode: 0o700 });
      const result = spawnSync(wrapper, ['mr', 'list'], { env: { ...process.env, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId }, encoding: 'utf8' });
      expect(result.status).toBe(77);
      expect(result.stdout).toBe('');
    }
  });

  it('serializes a revocation waiting on first epoch creation instead of overwriting it with zero', async () => {
    const key = 'ou_epoch_creation_fixture';
    const begin = join(dataDir, 'capture-begin'), waiting = join(dataDir, 'revoker-waiting');
    const completed = join(dataDir, 'revoker-completed');
    const write = atomicWrite.atomicWriteFileSync;
    let child: ReturnType<typeof spawnTsEvalWithRepoImports> | undefined;
    let exit: Promise<number | null> | undefined;
    vi.spyOn(atomicWrite, 'atomicWriteFileSync').mockImplementation((path, body, options) => {
      if (path.endsWith(`/${key}`) && String(body) === '0') {
        child = spawnTsEvalWithRepoImports(`
          import { existsSync, writeFileSync } from 'node:fs';
          import { bumpCliAuthEpoch } from './src/services/cli-auth-epoch.js';
          while (!existsSync(${JSON.stringify(begin)})) await new Promise(resolve => setTimeout(resolve, 5));
          writeFileSync(${JSON.stringify(waiting)}, 'waiting');
          bumpCliAuthEpoch('${key}');
          writeFileSync(${JSON.stringify(completed)}, 'completed');
        `, { cwd: process.cwd(), env: { ...process.env }, stdio: ['ignore', 'ignore', 'pipe'] });
        exit = new Promise(resolve => child!.once('exit', resolve));
        writeFileSync(begin, 'begin');
        const deadline = Date.now() + 5000;
        while (!existsSync(waiting)) {
          if (Date.now() > deadline) throw new Error('revoker did not reach the creation barrier');
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        const exclusionDeadline = Date.now() + 250;
        while (!existsSync(completed) && Date.now() < exclusionDeadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        }
        expect(existsSync(completed)).toBe(false);
      }
      write(path, body, options);
    });
    try {
      const stamp = captureCliAuthEpochFile(key);
      expect(await exit).toBe(0);
      expect(readCliAuthEpoch(key)).toBeGreaterThan(stamp.epoch);
      expect(Number(readFileSync(stamp.path, 'utf8'))).toBe(readCliAuthEpoch(key));
    } finally { if (child?.exitCode === null) child.kill('SIGKILL'); }
  });

  it('refuses an unstamped old personal snapshot despite inherited metadata and accepts its explicit republication', () => {
    const openId = 'ou_legacy_migration_fixture';
    const identity = { tool: 'bytedcli' as const, cloudJwt: 'fixture', codeJwt: 'fixture', openId, turnId: 'legacy-turn' };
    writeSessionIdentity(dataDir, sessionId, identity, 'single');
    writeFileSync(sessionIdentityPath(dataDir, sessionId, 'bytedcli'), renderIdentityEnv(identity), { mode: 0o600 });
    const real = join(dataDir, 'migration-fixture'), wrapper = join(dataDir, 'migration-wrapper');
    writeFileSync(real, '#!/bin/sh\nif [ -n "${BOTMUX_IDENTITY_AUTH_EPOCH_PATH:-}${BOTMUX_IDENTITY_AUTH_EPOCH:-}${BOTMUX_IDENTITY_PERSON_EPOCH_PATH:-}${BOTMUX_IDENTITY_PERSON_EPOCH:-}" ]; then printf leaked; else printf clean; fi\n', { mode: 0o700 });
    writeFileSync(wrapper, renderIdentityWrapper('bytedcli', real, 'single'), { mode: 0o700 });
    publishActiveTurn(dataDir, sessionId, 'legacy-turn', undefined, openId);
    const stamp = captureCliAuthEpochFile(openId);
    const execute = () => spawnSync(wrapper, ['some-service', 'list'], { env: { ...process.env, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId,
      BOTMUX_IDENTITY_AUTH_EPOCH_PATH: stamp.path, BOTMUX_IDENTITY_AUTH_EPOCH: String(stamp.epoch) }, encoding: 'utf8' });
    expect(execute().status).toBe(77);
    writeSessionIdentity(dataDir, sessionId, identity, 'single');
    const republished = execute();
    expect(republished.status).toBe(0);
    expect(republished.stdout).toBe('clean');
  });

  it('does not publish a renewed grant that resolves after revocation', async () => {
    const openId = 'ou_renewal_overlap_fixture', unionId = 'on_renewal_overlap_fixture';
    recordPerson(appId, openId, unionId);
    const backend = await platform(unionId);
    let now = Date.now(), calls = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const entered = deferred(), release = deferred();
    __setPlatformCredentialDepsForTest({ readBinding: () => backend.binding, resolveUnionId: async () => unionId,
      requestGrant: async () => {
        calls++;
        if (calls === 1) { const first = grant(unionId); first.value.expiresAt = now + 1000; return first; }
        entered.resolve(); await release.promise; return grant(unionId);
      } });
    await publishTurnCliIdentity({ botConfig: configuration, sessionDataDir: dataDir, sessionId, senderOpenId: openId, turnId: 'renewal', storageModel: 'proven' });
    now += 2000;
    const pending = refreshExpiredPlatformBytedcli({ sessionDataDir: dataDir, sessionId, turnId: 'renewal', speakerOpenId: openId,
      currentPolicy: () => policy, executionStillCurrent: () => true, waitMs: 5000 });
    await entered.promise;
    await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
    release.resolve();
    expect(await pending).toBe('superseded');
    expect(recallProvenIdentityContent(dataDir, sessionId, 'renewal', 'bytedcli')).toBeUndefined();
  });

  it('repairs remote-commit response loss through an explicit retry', async () => {
    const openId = 'ou_remote_response_loss_fixture', unionId = 'on_remote_response_loss_fixture';
    recordPerson(appId, openId, unionId);
    let firstCommit = false;
    const backend = await platform(unionId, (request, response) => {
      if (request.method !== 'DELETE' || firstCommit) return false;
      firstCommit = true;
      response.destroy();
      return true;
    });
    rememberProvenIdentityContent(dataDir, sessionId, 'response-loss', 'bytedcli', `BOTMUX_IDENTITY_OPEN_ID='${openId}'\nBOTMUX_IDENTITY_MODE='user'`);
    await expect(revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding })).rejects.toMatchObject({ code: 'platform_authorization_unavailable' });
    expect(firstCommit).toBe(true);
    const repaired = await revokePlatformAuthorizationUser({ unionId, sessionDataDir: dataDir }, { binding: backend.binding });
    expect(repaired.cacheInvalidated).toBe(true);
    expect(recallProvenIdentityContent(dataDir, sessionId, 'response-loss', 'bytedcli')).toBeUndefined();
  });

  it('resolves each union ID to only the requested bot app own open ID', async () => {
    const unionId = 'on_bot_boundary_fixture';
    const foreign = 'ou_bot_boundary_foreign', own = 'ou_bot_boundary_current';
    recordPerson('cli_foreign_boundary_fixture', foreign, unionId);
    const backend = await platform(unionId);
    const first = await listConfiguredAuthorizationUsers({ appId, brand: 'feishu', policy }, { binding: backend.binding });
    expect(first.users[0]).not.toHaveProperty('openId');
    recordPerson(appId, own, unionId);
    const current = await listConfiguredAuthorizationUsers({ appId, brand: 'feishu', policy }, { binding: backend.binding });
    expect(current.users[0]).toMatchObject({ openId: own });
  });
});
