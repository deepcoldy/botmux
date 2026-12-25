import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as registry from '../src/bot-registry.js';
import * as sessions from '../src/services/session-store.js';
import * as scheduler from '../src/core/scheduler.js';
import * as access from '../src/im/lark/event-dispatcher.js';
import * as identities from '../src/im/lark/identity-cache.js';
import * as tokens from '../src/utils/user-token.js';
import * as platformCredentials from '../src/core/platform-credential-source.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { registerScheduledBackgroundExecution } from '../src/core/detached-scheduled-identity.js';
import { sessionIdentityDataDir } from '../src/core/cli-identity.js';
import { spawnTsEval } from './helpers/ts-runner.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { config } from '../src/config.js';
import { prepareLarkToolEnv, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { machineLarkFixture } from './helpers/lark-machine-fixture.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import * as machineProbe from '../src/services/lark-machine-user-probe.js';

const app = 'cli_background_probe';
const sessionId = 's-bg-probe';
const turn = 'schedule:abcd1234:12345678-1234-1234-1234-123456789abc';
const headlessId = 'hl_11111111-1111-4111-8111-111111111111';
let root: string;
let previousDataDir: string;
let ipc: IpcServerHandle | undefined;
let binding: LarkToolBinding;
let store: ScheduleAuthorityStore;
let rootProcess: ChildProcess;
let session: any;
let ds: any;
let registrationDs: any;
let bot: any;

function peer() {
  return { pid: rootProcess.pid!, procStart: readProcessStartIdentity(rootProcess.pid!)! };
}

async function requestFromRegisteredRoot(body: Record<string, unknown> = { mode: 'user' }) {
  const result = once(rootProcess, 'message');
  rootProcess.send({ url: `http://127.0.0.1:${ipc!.port}/api/sessions/${sessionId}/lark-tool-identity`, accessKey: binding.accessKey, body });
  const [message] = await result as [any];
  if (message.error) throw new Error(message.error);
  return message.result as { status: number; body: any };
}

async function startRequestRoot() {
  rootProcess = spawnTsEval(`process.once('message', async input => {
    try {
      const response = await fetch(input.url, { method: 'POST', headers: {
        'content-type': 'application/json', 'x-botmux-lark-session': input.accessKey,
      }, body: JSON.stringify(input.body) });
      process.send({ result: { status: response.status, body: await response.json() } });
    } catch (error) { process.send({ error: String(error) }); }
  });
  setInterval(() => {}, 1000);`, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  await once(rootProcess, 'spawn');
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'detached-credential-target-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = root;
  binding = prepareLarkToolEnv({ env: { PATH: '/usr/bin:/bin' }, dataDir: root, sessionId, appId: app });
  store = ScheduleAuthorityStore.open(root);
  store.initializeApp(app, []);
  store.createDirect({ id: 'abcd1234', larkAppId: app, chatId: 'oc_bg', enabled: true,
    ownerOpenId: 'ou_bg', ownerUnionId: 'on_bg', name: 'job', prompt: 'work', workingDir: '/repo',
    parsed: { kind: 'interval', minutes: 30, display: 'every 30m' }, createdAt: new Date().toISOString() } as any);
  session = { sessionId, larkAppId: app, chatId: 'oc_bg', status: 'active', creationSource: 'message', sandbox: 'off' };
  ds = { session, larkAppId: app, chatId: 'oc_bg', workerGeneration: 1,
    worker: { pid: process.pid, killed: false, connected: true }, reportedIdentityModel: { model: 'proven' },
    localProcessAttestation: { workerGeneration: 1, cliPid: process.pid, cliProcStart: readProcessStartIdentity(process.pid) },
    managedTurnOrigin: { turnId: turn, callerOpenId: 'ou_bg', dispatchAttempt: 1,
      capability: 'a'.repeat(64), preexistingProcessIdentities: [`${process.pid}:${readProcessStartIdentity(process.pid)}`] } };
  bot = { larkAppId: app, larkAppSecret: 'probe-secret', ownerOpenId: 'ou_bg', apiOnly: false,
    larkToolBinding: true, brand: 'feishu',
    triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['lark-cli'], credentialSource: 'auto' }) };
  vi.spyOn(registry, 'getBot').mockImplementation(() => ({ config: bot }) as any);
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === sessionId ? ds : undefined);
  vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockReturnValue('proven');
  // A persisted-session read returns a fresh object; mutating a later read must
  // not silently update the route's pre-await snapshot.
  vi.spyOn(sessions, 'getOwnedSession').mockImplementation(id => id === sessionId ? structuredClone(session) : undefined);
  vi.spyOn(scheduler, 'getScheduleAuthorityRecord').mockImplementation((id, appId) => store.getRecord(appId, id));
  vi.spyOn(scheduler, 'registerBackgroundExecution').mockImplementation(job => store.registerBackgroundExecution(job));
  vi.spyOn(scheduler, 'backgroundExecutions').mockImplementation((appId, sid) => store.backgroundExecutions(appId, sid));
  vi.spyOn(scheduler, 'revokeBackgroundExecution').mockImplementation(id => store.revokeBackgroundExecution(id));
  vi.spyOn(access, 'canOperate').mockReturnValue(true);
  vi.spyOn(platformCredentials, 'noteSenderUnionId').mockImplementation(() => {});
  vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockResolvedValue({ openId: 'ou_bg', type: 'user' } as any);
  await startRequestRoot();
  const job = registerScheduledBackgroundExecution({ sessionDataDir: root, sessionId, peer: peer() });
  if (!job) throw new Error('failed to register background fixture');
  registrationDs = ds;
  ds = undefined;
  const identityDir = sessionIdentityDataDir(root, sessionId);
  mkdirSync(identityDir, { recursive: true });
  writeFileSync(join(identityDir, 'identity-layout'), 'proven-v1');
  setIpcAuthSecret('probe-host-key');
  ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  await ipc?.close();
  setIpcAuthSecret(null);
  config.session.dataDir = previousDataDir;
  platformCredentials.__setPlatformCredentialDepsForTest(null);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (rootProcess.exitCode === null && rootProcess.signalCode === null) {
    const exited = once(rootProcess, 'exit');
    rootProcess.kill('SIGKILL');
    await exited;
  }
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('detached scheduled user credential target', () => {
  describe('machine credential refresh', () => {
    let fixture: ReturnType<typeof machineLarkFixture>;
    beforeEach(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      fixture = machineLarkFixture(root);
      fixture.token.expiresAt = Date.now() - 1;
      fixture.writeToken();
      vi.stubEnv('LARKSUITE_CLI_CONFIG_DIR', fixture.configDir);
      vi.stubEnv('LARKSUITE_CLI_DATA_DIR', fixture.dataDir);
      bot.triggerUserAuth = { enabled: true, capabilities: ['bytecloud'] };
      // Register under the machine-identity policy using the real schedule
      // authority and process proof, instead of manufacturing a background job.
      const exited = once(rootProcess, 'exit');
      rootProcess.kill('SIGKILL');
      await exited;
      await startRequestRoot();
      ds = registrationDs;
      const job = registerScheduledBackgroundExecution({ sessionDataDir: root, sessionId, peer: peer(), ttlSeconds: 60 });
      if (!job) throw new Error('failed to register machine background fixture');
      ds = undefined;
    });

    it('returns a refreshed machine token for an unchanged detached target', async () => {
      vi.spyOn(machineProbe, 'verifyMachineLarkUser').mockImplementation(async () => {
        fixture.token.accessToken = 'refreshed-machine-fixture';
        fixture.token.expiresAt = Date.now() + 3_600_000;
        fixture.writeToken();
      });
      const result = await requestFromRegisteredRoot({ mode: 'user', machineCredential: true });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ issuer: 'machine', credential: 'refreshed-machine-fixture' });
    });

    it.each(['headless-stored', 'withhold-stored', 'headless-active', 'foreign-active'])(
      'refuses a machine token after the detached session changes during refresh (%s)', async change => {
        let enter!: () => void;
        let release!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const ready = new Promise<void>(resolve => { release = resolve; });
        vi.spyOn(machineProbe, 'verifyMachineLarkUser').mockImplementation(async () => {
          enter();
          await ready;
          fixture.token.expiresAt = Date.now() + 3_600_000;
          fixture.writeToken();
        });
        const pending = requestFromRegisteredRoot({ mode: 'user', machineCredential: true });
        await entered;
        vi.setSystemTime(Date.now() + 1000);
        if (change === 'headless-stored') session.headless = { id: headlessId, source: 'cli' };
        if (change === 'withhold-stored') session.sandboxWithholdBotSecret = true;
        if (change === 'headless-active') ds = { session: { ...session, headless: { id: headlessId, source: 'cli' } },
          larkAppId: app, chatId: 'oc_bg', workerGeneration: 2, reportedIdentityModel: { model: 'proven' } };
        if (change === 'foreign-active') ds = { session: { ...session, sessionId: 'different-session' },
          larkAppId: app, chatId: 'oc_bg', workerGeneration: 2, reportedIdentityModel: { model: 'proven' } };
        release();
        const result = await pending;
        expect(result.status).not.toBe(200);
        expect(result.body.credential).toBeUndefined();
        expect(JSON.stringify(result.body)).not.toContain('machine-access-fixture');
      },
    );
    it('preserves the detached machine credential when only result protection changes during refresh', async () => {
      vi.spyOn(machineProbe, 'verifyMachineLarkUser').mockImplementation(async () => {
        fixture.token.expiresAt = Date.now() + 3_600_000; fixture.writeToken();
        session.protectedResults = true;
      });
      const result = await requestFromRegisteredRoot({ mode: 'user', machineCredential: true });
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ issuer: 'machine', credential: 'machine-access-fixture' });
    });
  });

  it('allows an unchanged detached target after provider resolution', async () => {
    vi.spyOn(tokens, 'resolveUserToken').mockResolvedValue('late-detached-token');
    const result = await requestFromRegisteredRoot();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ ok: true, credential: 'late-detached-token' });
  });

  it('allows a registered private scheduler background to resolve its user identity', async () => {
    const task = store.updateTask(app, 'abcd1234', current => ({ ...current,
      chatId: 'schedule-private', executionPosition: 'new-topic',
      resultDelivery: { users: ['ou_bg'], chats: [] },
    }));
    expect(task).toBeDefined();
    const exited = once(rootProcess, 'exit');
    rootProcess.kill('SIGKILL');
    await exited;
    await startRequestRoot();
    session.chatId = 'schedule-private:abcd1234:12345678-1234-1234-1234-123456789abc';
    registrationDs.chatId = session.chatId;
    ds = registrationDs;
    const job = registerScheduledBackgroundExecution({ sessionDataDir: root, sessionId, peer: peer() });
    expect(job).not.toBeNull();
    ds = undefined;
    vi.spyOn(tokens, 'resolveUserToken').mockResolvedValue('private-background-token');
    const result = await requestFromRegisteredRoot();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ appId: app, mode: 'user', credential: 'private-background-token' });
  });

  it('refuses a session-principal fallback after the detached job is revoked during contact resolution', async () => {
    session.identityPrincipalOpenId = 'ou_new_principal';
    vi.spyOn(tokens, 'resolveUserToken').mockResolvedValue(null);
    const requestGrant = vi.fn(async (req: any) => ({ ok: true as const, value: {
      tool: 'lark-cli', unionId: req.unionId, expiresAt: Date.now() + 3_600_000,
      variables: { LARKSUITE_CLI_APP_ID: 'cli_platform', LARKSUITE_CLI_USER_ACCESS_TOKEN: `uat-${req.unionId}` },
    } }));
    platformCredentials.__setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async (_app, openId) => openId.replace(/^ou_/, 'on_'),
      requestGrant,
    });
    let enterContact!: () => void;
    let releaseContact!: () => void;
    const entered = new Promise<void>(resolve => { enterContact = resolve; });
    const release = new Promise<void>(resolve => { releaseContact = resolve; });
    vi.mocked(identities.resolveVerifiedUserIdentity).mockImplementation(async () => {
      enterContact();
      await release;
      return null;
    });
    vi.spyOn(identities, 'getIdentity').mockReturnValue(undefined);
    const pending = requestFromRegisteredRoot();
    await entered;
    const jobs = store.backgroundExecutions(app, sessionId);
    expect(jobs).toHaveLength(1);
    store.revokeBackgroundExecution(jobs[0]!.id);
    releaseContact();
    const result = await pending;
    expect(result.status).toBe(403);
    expect(JSON.stringify(result.body)).not.toContain('uat-on_new_principal');
    expect(requestGrant).not.toHaveBeenCalled();
    expect(store.backgroundExecutions(app, sessionId)).toEqual([]);
  });

  it('rejects a detached stored session that becomes headless during resolution', async () => {
    vi.spyOn(tokens, 'resolveUserToken').mockImplementation(async () => {
      session.headless = { id: headlessId, source: 'cli' };
      return 'late-detached-token';
    });
    const result = await requestFromRegisteredRoot();
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).not.toContain('late-detached-token');
  });

  it('rejects a mismatched active session even without headless metadata', async () => {
    vi.spyOn(tokens, 'resolveUserToken').mockImplementation(async () => {
      ds = { session: { ...session, sessionId: 'different-session' },
        larkAppId: app, chatId: 'oc_bg', workerGeneration: 2, reportedIdentityModel: { model: 'proven' } };
      return 'late-replacement-token';
    });
    const result = await requestFromRegisteredRoot();
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).not.toContain('late-replacement-token');
  });

  it('rejects an active session that becomes headless during resolution', async () => {
    vi.spyOn(tokens, 'resolveUserToken').mockImplementation(async () => {
      ds = { session: { ...session, headless: { id: headlessId, source: 'cli' } },
        larkAppId: app, chatId: 'oc_bg', workerGeneration: 2, reportedIdentityModel: { model: 'proven' } };
      return 'late-replacement-token';
    });
    const result = await requestFromRegisteredRoot();
    expect(result.status).toBe(409);
    expect(JSON.stringify(result.body)).not.toContain('late-replacement-token');
  });
});
