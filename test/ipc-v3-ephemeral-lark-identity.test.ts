import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from '@larksuiteoapi/node-sdk';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as bots from '../src/bot-registry.js';
import * as identities from '../src/im/lark/identity-cache.js';
import * as tokens from '../src/utils/user-token.js';
import { config } from '../src/config.js';
import { prepareLarkToolEnv, larkToolBindingPath, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { sessionIdentityBinDir } from '../src/core/cli-identity.js';
import * as attestation from '../src/core/current-actor-attestation.js';
import { managedTurnEpochValue } from '../src/core/managed-turn-epoch.js';
import { NATIVE_WAKE_CLAIM_RETRY_MS } from '../src/services/claude-native-wake.js';
import { fingerprintPromptText, prefixOf } from '../src/services/prompt-context-store.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { syntheticSessionUuid, type WorkerHandle } from '../src/workflows/shared/worker-process.js';
import {
  findV3EphemeralLarkIdentity,
  registerV3EphemeralLarkIdentity,
  type V3EphemeralLarkIdentityRegistration,
} from '../src/workflows/v3/ephemeral-lark-identity.js';
import { nodeTsRunnerPrefix, spawnTsScript } from './helpers/ts-runner.js';
import { fakeLarkHelpScript } from './helpers/lark-tool-help.js';
import { createEphemeralPool } from '../src/workflows/v3/ephemeral-pool.js';
import { GOAL_ENV, type RunNodeRequest } from '../src/workflows/v3/contract.js';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';
import { validateDag } from '../src/workflows/v3/dag.js';

const runId = 'run-v3';
const attemptId = 'research/attempts/001';
const sessionId = syntheticSessionUuid(`v3-${runId}-${attemptId}`);
const cliProcStart = readProcessStartIdentity(process.pid)!;

let dir: string;
let previousDataDir: string;
let requestSessionId = sessionId;
let ipc: IpcServerHandle | undefined;
let binding: LarkToolBinding;
let registration: V3EphemeralLarkIdentityRegistration | undefined;
let botConfig: any;
const tokenFiles: string[] = [];
const botToken = vi.fn<() => Promise<unknown>>();

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ipc-v3-ephemeral-lark-'));
  requestSessionId = sessionId;
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dir;
  botConfig = {
    larkAppId: 'cli_bound', larkAppSecret: 'bound-secret',
    larkToolBinding: true, larkUserOwnerFallback: true,
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);
  vi.spyOn(bots, 'getBot').mockImplementation(() => ({ config: botConfig }) as any);
  vi.spyOn(bots, 'getOwnerOpenId').mockReturnValue('ou_owner');
  botToken.mockReset().mockResolvedValue('bound-bot-token');
  vi.spyOn(bots, 'getBotClient').mockReturnValue({ tokenManager: { getTenantAccessToken: botToken } } as unknown as Client);
  vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockImplementation(async (_appId, openId) => ({ openId, type: 'user' }) as any);
  vi.spyOn(tokens, 'resolveUserToken').mockResolvedValue('bound-user-token');
  setIpcAuthSecret('host-test-key');
  ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  binding = prepareLarkToolEnv({
    env: { PATH: '/usr/bin:/bin', BOTMUX_DAEMON_IPC_PORT: String(ipc.port) },
    dataDir: dir, sessionId, appId: 'cli_bound', brand: 'lark',
  });
});

afterEach(async () => {
  registration?.close();
  registration = undefined;
  await ipc?.close();
  ipc = undefined;
  config.session.dataDir = previousDataDir;
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tokenFiles.length > 0) rmSync(tokenFiles.pop()!, { force: true });
  rmSync(dir, { recursive: true, force: true });
});

function register(ownerOpenId?: string, attest = true, ids: { sourceAppId?: string; targetAppId?: string } = {}): void {
  const sourceAppId = ids.sourceAppId ?? 'cli_bound';
  const targetAppId = ids.targetAppId ?? 'cli_bound';
  const worker = {
    pid: process.pid,
    send: vi.fn(), on: vi.fn(), kill: vi.fn(),
  } as unknown as WorkerHandle;
  registration = registerV3EphemeralLarkIdentity({
    dataDir: dir, sessionId, runId, attemptId, worker, workerGeneration: 1,
    backendType: 'pty',
    botSnapshot: { larkAppId: targetAppId, cliId: 'traex', workingDir: dir },
    chatBinding: {
      larkAppId: sourceAppId, chatId: 'oc_chat', chatType: 'group', rootMessageId: 'om_root',
      ...(ownerOpenId ? { ownerOpenId } : {}),
    },
  });
  if (!attest) return;
  registration.update({
    type: 'local_process_attestation', backendType: 'pty', credentialIsolated: false,
    cliPid: process.pid, cliProcStart, cliSpawnGeneration: 1,
  });
  registration.update({
    type: 'managed_turn_origin', sessionId, capability: 'worker-capability', turnId: attemptId,
  });
}

function registerNode(nodeId: string, initiatorOpenId = 'ou_sender'): void {
  // Keep the fixture honest: these are valid DAG ids, not reserved turn names
  // rejected by workflow validation.
  validateDag({ runId: `validate-${nodeId}`, nodes: [{ id: nodeId, type: 'goal', goal: 'valid node' }] });
  const nodeAttemptId = `${nodeId}/attempts/001`;
  requestSessionId = syntheticSessionUuid(`v3-${runId}-${nodeAttemptId}`);
  binding = prepareLarkToolEnv({
    env: { PATH: '/usr/bin:/bin', BOTMUX_DAEMON_IPC_PORT: String(ipc!.port) },
    dataDir: dir, sessionId: requestSessionId, appId: 'cli_bound', brand: 'lark',
  });
  const worker = { pid: process.pid, send: vi.fn(), on: vi.fn(), kill: vi.fn() } as unknown as WorkerHandle;
  registration = registerV3EphemeralLarkIdentity({
    dataDir: dir, sessionId: requestSessionId, runId, attemptId: nodeAttemptId,
    worker, workerGeneration: 1, backendType: 'pty',
    botSnapshot: { larkAppId: 'cli_bound', cliId: 'traex', workingDir: dir },
    chatBinding: {
      larkAppId: 'cli_bound', chatId: 'oc_chat', chatType: 'group', rootMessageId: 'om_root',
      ...(initiatorOpenId ? { ownerOpenId: initiatorOpenId } : {}),
    },
  });
  registration.update({
    type: 'local_process_attestation', backendType: 'pty', credentialIsolated: false,
    cliPid: process.pid, cliProcStart, cliSpawnGeneration: 1,
  });
  registration.update({
    type: 'managed_turn_origin', sessionId: requestSessionId, capability: `cap-${nodeId}`, turnId: nodeAttemptId,
  });
}

function withAuthenticatedSequence<T extends object>(event: T, sequence: number): T {
  Object.defineProperty(event, 'botmuxAuthenticatedContractSequence', { value: sequence, enumerable: false });
  return event;
}

function rebind(appId: string): void {
  binding = prepareLarkToolEnv({
    env: { PATH: '/usr/bin:/bin', BOTMUX_DAEMON_IPC_PORT: String(ipc!.port) },
    dataDir: dir, sessionId, appId,
  });
}

async function request(mode: 'bot' | 'user', options: { accessKey?: string; as?: string; machineCredential?: boolean } = {}) {
  return fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/${requestSessionId}/lark-tool-identity`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-botmux-lark-session': options.accessKey ?? binding.accessKey,
    },
    body: JSON.stringify({ mode, ...(options.as ? { as: options.as } : {}), ...(options.machineCredential ? { machineCredential: true } : {}) }),
  });
}

class ManagedPoolWorker extends EventEmitter {
  readonly pid = process.pid;
  init: any;
  rawInput: any;
  scope?: WorkerSessionEventScope;
  private initResolve!: () => void;
  readonly initialized = new Promise<void>(resolve => { this.initResolve = resolve; });

  send(message: any): void {
    if (message.type === 'init') {
      this.init = message;
      const contract = message.sessionContract;
      if (!contract) throw new Error('managed pool test requires an authenticated session contract');
      this.scope = new WorkerSessionEventScope(contract.session, contract.worker);
      const binding = this.scope.beginRuntime();
      this.scope.enterRuntime(binding);
      this.emitMessage({ type: 'runtime_binding_started', bindingId: binding.bindingId });
      this.emitMessage({
        type: 'runtime_binding', bindingId: binding.bindingId,
        identity: { backend: 'pty', physicalId: 'ipc-v3-real-pool', proof: 'opaque' },
      });
      this.initResolve();
    } else if (message.type === 'runtime_contract_assigned') {
      this.scope?.assign(message.bindingId, message.runtime);
    } else if (message.type === 'raw_input') {
      this.rawInput = message;
    }
  }

  kill(): void { /* test controls the outer close edge */ }

  prepareMessage(message: any): any {
    const binding = this.scope?.currentBinding();
    const execution = ['managed_turn_origin', 'managed_turn_origin_revoked'].includes(message.type)
      ? this.rawInput?.sessionCommand?.execution : undefined;
    const origin = binding
      ? { bindingId: binding.bindingId, runtime: binding.runtime, ...(execution ? { execution } : {}) }
      : undefined;
    return this.scope ? { ...message, sessionContract: this.scope.envelope(origin) } : message;
  }

  emitPrepared(message: any): void {
    this.emit('message', message);
  }

  emitMessage(message: any): void {
    this.emitPrepared(this.prepareMessage(message));
  }
}

async function startManagedPoolAttempt() {
  vi.stubEnv('BOTMUX_DAEMON_IPC_PORT', String(ipc!.port));
  const worker = new ManagedPoolWorker();
  const pool = createEphemeralPool({
    factory: { spawn: () => worker as unknown as WorkerHandle }, workerPath: '/tmp/unused-worker.js',
    quiesceMs: 1, cancelGraceMs: 100,
    resolveLarkAppSecret: () => 'bound-secret', resolveBot: () => botConfig,
    daemonManagedLarkIdentity: true,
  });
  const attemptDir = join(dir, 'research', 'attempts', '001');
  const requestNode: RunNodeRequest = {
    runId, attemptId,
    node: { id: 'research', type: 'goal', goal: 'probe', bot: 'cli_bound', depends: [], inputs: [], humanGate: null },
    botSnapshot: { larkAppId: 'cli_bound', cliId: 'traex', workingDir: dir },
    runDir: dir, attemptDir, inputsPath: join(attemptDir, 'inputs.json'), outputDir: join(attemptDir, 'work'),
    env: {
      [GOAL_ENV.GOAL_PATH]: join(attemptDir, 'goal.txt'),
      [GOAL_ENV.INPUTS_PATH]: join(attemptDir, 'inputs.json'),
      [GOAL_ENV.OUTPUT_DIR]: join(attemptDir, 'work'),
      [GOAL_ENV.MANIFEST_PATH]: join(attemptDir, 'manifest.json'),
      [GOAL_ENV.ATTEMPT_DIR]: attemptDir,
    },
    timeoutMs: 60_000,
    chatBinding: {
      larkAppId: 'cli_bound', chatId: 'oc_chat', chatType: 'group', rootMessageId: 'om_root', ownerOpenId: 'ou_sender',
    },
  };
  const running = pool.runNode(requestNode);
  await worker.initialized;
  expect(worker.init.sessionId).toBe(sessionId);
  worker.emitMessage({ type: 'ready', port: 3001, token: 'tok' });
  worker.emitMessage({ type: 'prompt_ready' });
  expect(worker.rawInput).toBeDefined();
  worker.emitMessage({
    type: 'local_process_attestation', backendType: 'pty', credentialIsolated: false,
    cliPid: process.pid, cliProcStart, cliSpawnGeneration: 1,
  });
  return { worker, running };
}

async function closeManagedPoolAttempt(worker: ManagedPoolWorker, running: Promise<unknown>): Promise<void> {
  worker.emit('close', 1);
  await running;
}

describe('v3 ephemeral lark-tool IPC identity', () => {
  it('uses the daemon-frozen initiator for bot and user credentials, including brand and custom API base', async () => {
    botConfig.brand = 'lark';
    botConfig.openApiBaseUrl = 'https://open.larksuite.example';
    register('ou_sender');

    const bot = await request('bot');
    expect(bot.status).toBe(200);
    expect(await bot.json()).toMatchObject({
      ok: true, appId: 'cli_bound', mode: 'bot', credentialType: 'tenant_access_token', credential: 'bound-bot-token',
    });
    const user = await request('user');
    expect(user.status).toBe(200);
    expect(await user.json()).toMatchObject({
      ok: true, appId: 'cli_bound', mode: 'user', credentialType: 'user_access_token', credential: 'bound-user-token',
    });
    expect(tokens.resolveUserToken).toHaveBeenCalledWith(
      'cli_bound', 'bound-secret', 'lark', 'ou_sender', undefined, 'https://open.larksuite.example',
    );
    expect(findV3EphemeralLarkIdentity(sessionId)?.managedTurnOrigin).toMatchObject({
      turnId: attemptId, callerOpenId: 'ou_sender',
    });
  });

  it.each(['research', 'trg_runas_demo', 'trg_runas_internal_demo', 'trg_owner_demo'])(
    'treats the valid DAG node id %s as opaque for bot and user identity',
    async nodeId => {
      registerNode(nodeId);

      const bot = await request('bot');
      expect(bot.status).toBe(200);
      expect(await bot.json()).toMatchObject({ ok: true, mode: 'bot', credential: 'bound-bot-token' });
      const user = await request('user');
      expect(user.status).toBe(200);
      expect(await user.json()).toMatchObject({ ok: true, mode: 'user', credential: 'bound-user-token' });
      expect(tokens.resolveUserToken).toHaveBeenCalledWith(
        'cli_bound', 'bound-secret', 'feishu', 'ou_sender', undefined, undefined,
      );
    },
  );

  it('keeps ephemeral missing-grant guidance for a reserved-looking node id', async () => {
    botConfig.triggerUserAuth = { enabled: true, tools: ['lark-cli'] };
    registerNode('trg_runas_demo');
    vi.mocked(tokens.resolveUserToken).mockResolvedValueOnce(null);

    const response = await request('user');
    expect(response.status).toBe(403);
    const refusal = await response.json();
    expect(refusal.error).toContain('/login');
    expect(refusal.error).toContain('retry this workflow node');
    expect(refusal.error).not.toContain('reason=unattended');
  });

  it('does not apply owner-actor fallback to an owner-named ephemeral node', async () => {
    registerNode('trg_owner_demo', 'ou_owner');
    vi.mocked(tokens.resolveUserToken).mockResolvedValueOnce(null);

    const response = await request('user');
    expect(response.status).toBe(403);
    const refusal = await response.json();
    expect(refusal.error).toContain('/login');
    expect(refusal.error).toContain('retry this workflow node');
    expect(refusal.error).not.toContain('Nobody started this turn');
  });

  it('drops non-increasing authenticated origin publications', () => {
    register('ou_sender');
    registration!.update(withAuthenticatedSequence({
      type: 'managed_turn_origin', sessionId, capability: 'cap-new', turnId: attemptId,
    }, 20));
    registration!.update(withAuthenticatedSequence({
      type: 'managed_turn_origin', sessionId, capability: 'cap-stale', turnId: attemptId,
    }, 19));
    registration!.update(withAuthenticatedSequence({
      type: 'managed_turn_origin', sessionId, capability: 'cap-duplicate-sequence', turnId: attemptId,
    }, 20));

    expect(findV3EphemeralLarkIdentity(sessionId)?.managedTurnOrigin?.capability).toBe('cap-new');
  });

  it('fences a delayed older contract origin after a newer publication in the real pool', async () => {
    const { worker, running } = await startManagedPoolAttempt();
    try {
      const delayed = worker.prepareMessage({
        type: 'managed_turn_origin', sessionId, turnId: attemptId, capability: 'cap-delayed-old',
      });
      worker.emitMessage({ type: 'managed_turn_origin', sessionId, turnId: attemptId, capability: 'cap-new' });
      worker.emitPrepared(delayed);

      expect(findV3EphemeralLarkIdentity(sessionId)?.managedTurnOrigin?.capability).toBe('cap-new');
    } finally {
      await closeManagedPoolAttempt(worker, running);
    }
  });

  it('keeps a rotated capability live through a stale revoke in the real pool and IPC path', async () => {
    const { worker, running } = await startManagedPoolAttempt();
    try {
      worker.emitMessage({ type: 'managed_turn_origin', sessionId, turnId: attemptId, capability: 'cap-old' });
      worker.emitMessage({ type: 'managed_turn_origin', sessionId, turnId: attemptId, capability: 'cap-new' });
      worker.emitMessage({ type: 'managed_turn_origin_revoked', sessionId, turnId: attemptId, capability: 'cap-old' });

      expect(findV3EphemeralLarkIdentity(sessionId)?.managedTurnOrigin?.capability).toBe('cap-new');
      const user = await request('user');
      expect(user.status).toBe(200);
      expect(await user.json()).toMatchObject({ ok: true, credential: 'bound-user-token' });
    } finally {
      await closeManagedPoolAttempt(worker, running);
    }
  });

  it('never returns a user token when a revoked capability is republished through the real pool', async () => {
    const { worker, running } = await startManagedPoolAttempt();
    try {
      worker.emitMessage({ type: 'managed_turn_origin', sessionId, turnId: attemptId, capability: 'cap-old' });
      worker.emitMessage({ type: 'managed_turn_origin_revoked', sessionId, turnId: attemptId, capability: 'cap-old' });
      worker.emitMessage({ type: 'managed_turn_origin', sessionId, turnId: attemptId, capability: 'cap-old' });

      expect(findV3EphemeralLarkIdentity(sessionId)?.managedTurnOrigin).toBeUndefined();
      const user = await request('user');
      expect(user.status).toBe(403);
      expect(await user.json()).not.toHaveProperty('credential');
      expect(tokens.resolveUserToken).not.toHaveBeenCalled();
    } finally {
      await closeManagedPoolAttempt(worker, running);
    }
  });

  it('explains /login after a missing grant or scopes and succeeds on the immediate node retry', async () => {
    register('ou_sender');
    vi.mocked(tokens.resolveUserToken).mockResolvedValueOnce(null);

    const blocked = await request('user');
    expect(blocked.status).toBe(403);
    const refusal = await blocked.json();
    expect(refusal.error).toContain('/login');
    expect(refusal.error).toContain('retry this workflow node');
    expect(refusal.error).not.toContain('bound-user-token');

    vi.mocked(tokens.resolveUserToken).mockResolvedValue('after-login-token');
    const retried = await request('user');
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({ ok: true, credential: 'after-login-token' });
  });

  it('runs the real lark-tool runner and retries successfully after a per-user token is written', async () => {
    botConfig.brand = 'lark';
    register('ou_sender');
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const node = realpathSync(nodeTsRunnerPrefix().command);
    const realBinary = join(bin, 'lark-cli');
    writeFileSync(realBinary, `#!${node}\n${fakeLarkHelpScript()}process.stdout.write(JSON.stringify({app:process.env.LARKSUITE_CLI_APP_ID,brand:process.env.LARKSUITE_CLI_BRAND,user:process.env.LARKSUITE_CLI_USER_ACCESS_TOKEN,tenant:process.env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN}));\n`, { mode: 0o755 });
    binding.realBinary = realBinary;
    writeFileSync(larkToolBindingPath(dir, sessionId), JSON.stringify(binding), { mode: 0o600 });
    // Use the actual per-person token store, not a resolver stub, for this
    // missing → authorized → immediate retry sequence.
    vi.mocked(tokens.resolveUserToken).mockRestore();

    const run = async (mode: 'bot' | 'user') => {
      const child = spawnTsScript(join(process.cwd(), 'src/lark-tool-runner.ts'), [
        '--binding', larkToolBindingPath(dir, sessionId), '--',
        'docs', '+fetch', '--doc', 'doc-token', '--as', mode,
      ], {
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, BOTMUX_DAEMON_IPC_PORT: String(ipc!.port) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      child.stdout!.on('data', data => { out += data; });
      child.stderr!.on('data', data => { err += data; });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      return { code, out, err };
    };

    const blocked = await run('user');
    expect(blocked.code).toBe(77);
    expect(blocked.err).toContain('/login');
    expect(blocked.err).toContain('retry this workflow node');

    const tokenDir = join(homedir(), '.botmux', 'data');
    mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
    const tokenFile = join(tokenDir, 'user-token-cli_bound-ou_sender.json');
    tokenFiles.push(tokenFile);
    writeFileSync(tokenFile, JSON.stringify({
      appId: 'cli_bound', brand: 'lark', openId: 'ou_sender',
      access_token: 'stored-user-token', refresh_token: 'stored-refresh-token', token_type: 'Bearer',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      refresh_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      scope: 'docx:document:create docs:document.media:upload docx:document:write_only docx:document:readonly offline_access',
    }), { mode: 0o600 });

    const user = await run('user');
    expect(user.code, user.err).toBe(0);
    expect(JSON.parse(user.out)).toEqual({ app: 'cli_bound', brand: 'lark', user: 'stored-user-token' });
    const bot = await run('bot');
    expect(bot.code, bot.err).toBe(0);
    expect(JSON.parse(bot.out)).toEqual({ app: 'cli_bound', brand: 'lark', tenant: 'bound-bot-token' });
  });

  it.each([undefined, { enabled: true, tools: ['lark-cli'] }])(
    'fails closed without an authenticated initiator instead of using owner or machine credentials (trigger=%j)',
    async triggerUserAuth => {
      botConfig.triggerUserAuth = triggerUserAuth;
      register();

      const response = await request('user');
      expect(response.status).toBe(403);
      const refusal = await response.json();
      expect(refusal).toMatchObject({ ok: false });
      expect(refusal.error).toContain('no daemon-authenticated initiator');
      expect(tokens.resolveUserToken).not.toHaveBeenCalled();
      const bot = await request('bot');
      expect(bot.status).toBe(200);
    },
  );

  it('rejects a forged access key and cross-person speaker selection without reading another token', async () => {
    register('ou_sender');

    const wrongKey = await request('user', { accessKey: '0'.repeat(64) });
    expect(wrongKey.status).toBe(403);
    const other = await request('user', { as: 'ou_other' });
    expect(other.status).toBe(403);
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
    expect(await other.text()).not.toContain('bound-user-token');
  });

  it.each([undefined, 'ou_sender'])('never exports native machine identity, with or without an initiator (initiator=%s)', async owner => {
    botConfig.triggerUserAuth = { enabled: true, tools: [], capabilities: ['bytecloud'] };
    register(owner);

    const native = await request('user');
    expect(native.status).toBe(403);
    expect(await native.json()).toMatchObject({ ok: false, error: 'lark_tool_machine_identity_forbidden' });
    const machine = await request('user', { machineCredential: true });
    expect(machine.status).toBe(403);
    expect(await machine.json()).toMatchObject({ ok: false, error: 'lark_tool_machine_identity_forbidden' });
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
  });

  it('does not reuse a source app open_id for a different node app', async () => {
    botConfig = { larkAppId: 'cli_target', larkAppSecret: 'target-secret', larkToolBinding: true };
    rebind('cli_target');
    register('ou_source_human', true, { sourceAppId: 'cli_source', targetAppId: 'cli_target' });

    expect(findV3EphemeralLarkIdentity(sessionId)?.managedTurnOrigin).toMatchObject({
      provenanceIncomplete: true,
    });
    expect(findV3EphemeralLarkIdentity(sessionId)?.managedTurnOrigin?.callerOpenId).toBeUndefined();
    const response = await request('user');
    expect(response.status).toBe(403);
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
    const bot = await request('bot');
    expect(bot.status).toBe(200);
    expect(await bot.json()).toMatchObject({ appId: 'cli_target', credential: 'bound-bot-token' });
  });

  it('resolves an unregistered target bot from controlled config with a detached client', async () => {
    const targetConfig = {
      larkAppId: 'cli_target', larkAppSecret: 'target-secret', larkToolBinding: true, brand: 'feishu',
    } as any;
    vi.mocked(bots.getBot).mockImplementation(appId => {
      if (appId === 'cli_target') throw new Error('target bot is not registered');
      return { config: { larkAppId: 'cli_source', larkAppSecret: 'source-secret' } } as any;
    });
    vi.spyOn(bots, 'loadBotConfigsCached').mockReturnValue([targetConfig]);
    vi.mocked(bots.getBotClient).mockImplementation(appId => {
      if (appId === 'cli_target') throw new Error('no registered target client');
      return { tokenManager: { getTenantAccessToken: botToken } } as any;
    });
    const detachedToken = vi.fn().mockResolvedValue('detached-target-token');
    vi.spyOn(bots, 'createDetachedLarkClient').mockReturnValue({
      tokenManager: { getTenantAccessToken: detachedToken },
    } as any);
    rebind('cli_target');
    register('ou_source_human', true, { sourceAppId: 'cli_source', targetAppId: 'cli_target' });

    const bot = await request('bot');
    expect(bot.status).toBe(200);
    expect(await bot.json()).toMatchObject({ appId: 'cli_target', credential: 'detached-target-token' });
    expect(bots.createDetachedLarkClient).toHaveBeenCalledWith(targetConfig);
    // A real worker decision carrying cliExecution must not make the conflict
    // helper call the throwing registry getBot and turn the controlled 403 into 500.
    const ephemeral = findV3EphemeralLarkIdentity(sessionId)!;
    ephemeral.reportedIdentityModel = {
      model: 'single', workerGeneration: 1,
      cliExecution: { mode: 'managed', executor: { kind: 'os-user', username: 'operator', uid: 1000 } },
    } as any;
    const user = await request('user');
    expect(user.status).toBe(403);
    expect(user.status).not.toBe(500);
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
  });

  it('does not expose detached fallback to an unknown or ordinary active session', async () => {
    const targetConfig = { larkAppId: 'cli_target', larkAppSecret: 'target-secret', larkToolBinding: true } as any;
    vi.mocked(bots.getBot).mockImplementation(() => { throw new Error('target bot is not registered'); });
    const load = vi.spyOn(bots, 'loadBotConfigsCached').mockReturnValue([targetConfig]);
    const detached = vi.spyOn(bots, 'createDetachedLarkClient');
    rebind('cli_target');

    const unknown = await request('bot');
    expect(unknown.status).toBe(403);
    expect(load).not.toHaveBeenCalled();
    expect(detached).not.toHaveBeenCalled();

    const ordinary = {
      session: { sessionId, chatId: 'oc_chat', status: 'active' },
      larkAppId: 'cli_target', chatId: 'oc_chat', chatType: 'group',
      worker: { pid: process.pid, killed: false }, workerGeneration: 1,
    };
    vi.mocked(workerPool.findActiveBySessionId).mockReturnValue(ordinary as any);
    const active = await request('bot');
    expect(active.status).toBe(403);
    expect(load).not.toHaveBeenCalled();
    expect(detached).not.toHaveBeenCalled();
  });

  it('revokes the attempt and removes its complete identity directory on close', async () => {
    register('ou_sender');
    const identityDir = sessionIdentityBinDir(dir, sessionId);
    expect(existsSync(identityDir)).toBe(true);

    registration!.close();
    expect(findV3EphemeralLarkIdentity(sessionId)).toBeUndefined();
    expect(existsSync(identityDir)).toBe(false);
    const response = await request('user');
    expect(response.status).toBe(403);
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
  });

  it('removes the registry entry on close so the same session id can re-register', () => {
    register('ou_sender');
    const first = registration;
    registration = undefined;
    first?.close();
    // Deterministic synthetic ids are reused by a retried attempt after the
    // prior registration was torn down. A leaked map entry would make this throw.
    expect(() => register('ou_sender')).not.toThrow();
    expect(findV3EphemeralLarkIdentity(sessionId)?.managedTurnOrigin?.callerOpenId).toBe('ou_sender');
  });

  it('delivers an ownerless native wake through the v3 registry and worker ACK', async () => {
    const worker = Object.assign(new EventEmitter(), {
      pid: process.pid, connected: true, killed: false,
      send: vi.fn((message: any, callback?: (error: Error | null) => void) => {
        if (message.nativeWake) worker.emit('message', {
          type: 'prompt_submitted_processed', requestId: message.nativeWake.requestId, disposition: 'ordinary',
        });
        callback?.(null);
        return true;
      }),
    }) as any;
    registration = registerV3EphemeralLarkIdentity({
      dataDir: dir, sessionId, runId, attemptId, worker, workerGeneration: 1, backendType: 'tmux',
      botSnapshot: { larkAppId: 'cli_bound', cliId: 'claude-code', workingDir: dir },
      chatBinding: { larkAppId: 'cli_bound', chatId: 'oc_chat', chatType: 'group', rootMessageId: 'om_root', ownerOpenId: 'ou_sender' },
    });
    registration.update({
      type: 'local_process_attestation', backendType: 'tmux', credentialIsolated: false,
      cliPid: process.pid, cliProcStart, cliSpawnGeneration: 1, nativeWakeOwnerlessFence: true,
    });
    registration.update({ type: 'managed_turn_origin', sessionId, capability: 'worker-capability', turnId: attemptId });
    registration.update({ type: 'managed_turn_origin_revoked', sessionId, capability: 'worker-capability', turnId: attemptId });
    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({ ok: true, peer: { pid: 4242, procStart: '1' } } as any);
    vi.spyOn(attestation, 'attestSessionProcessLoopbackPeer').mockImplementation(() => findV3EphemeralLarkIdentity(sessionId)!);

    const prompt = '<task-notification>\n<task-id>task-v3</task-id>\n<status>completed</status>';
    const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/${sessionId}/prompt-ctx/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        fingerprint: fingerprintPromptText(prompt), prefix: prefixOf(prompt), nativeWakeTaskIds: ['task-v3'],
        nativeWakeRequestId: 'c'.repeat(32), nativeWakeDeadlineAt: Date.now() + NATIVE_WAKE_CLAIM_RETRY_MS,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(worker.send).toHaveBeenCalledTimes(1);
    expect(worker.send.mock.calls[0][0].nativeWake).toMatchObject({ taskIds: ['task-v3'], ownerlessAdmission: true });
    expect(managedTurnEpochValue(findV3EphemeralLarkIdentity(sessionId)!)).toBe(1);
  });

  it('preserves the ownerless fence and advances the epoch for an accepted publication', () => {
    register('ou_sender');
    registration!.update({
      type: 'local_process_attestation', backendType: 'pty', credentialIsolated: false,
      cliPid: process.pid, cliProcStart, cliSpawnGeneration: 1, nativeWakeOwnerlessFence: true,
    });
    expect(findV3EphemeralLarkIdentity(sessionId)?.localProcessAttestation?.nativeWakeOwnerlessFence).toBe(true);
    expect(managedTurnEpochValue(findV3EphemeralLarkIdentity(sessionId)!)).toBe(1);
  });

  it('fails closed for a hosted user call without current-turn process proof', async () => {
    botConfig.larkTransport = { mode: 'hosted' };
    register('ou_sender', false);

    const response = await request('user');
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, error: 'current_execution_unverified' });
    expect(tokens.resolveUserToken).not.toHaveBeenCalled();
    expect(botToken).not.toHaveBeenCalled();
  });
});
