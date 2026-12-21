import { createProtectedLoopbackProxyAttestation, PROTECTED_LOOPBACK_ATTESTATION_HEADER } from '../src/core/protected-loopback-attestation.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetTriggerTurns, rememberTriggerTurn } from '../src/core/turn-origin.js';
import { startIpcServer, setIpcAuthSecret, setLarkAppId, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { readAttestedProcessStartIdentity } from '../src/utils/process-identity.js';
import * as workerPool from '../src/core/worker-pool.js';
import { spawnTsEvalWithRepoImports, spawnTsScript } from './helpers/ts-runner.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { loopbackFetchImpl } from '../src/core/loopback-fetch.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishActiveTurn, writeSessionIdentity, recallProvenIdentityContent, sessionIdentityBinDir, sessionIdentityPath } from '../src/core/cli-identity.js';
import { config } from '../src/config.js';
import type { CredentialGrantRequest, CredentialGrantResult } from '../src/platform/credential-grant-client.js';
import { trackTurnIdentityPublication } from '../src/core/turn-cli-identity.js';

let ipc: IpcServerHandle | null = null;
let previousDataDir = '';
afterEach(async () => {
  __testOnly_resetTriggerTurns();
  setLarkAppId('');
  if (ipc) await ipc.close(); ipc = null; setIpcAuthSecret(null); vi.restoreAllMocks();
  if (previousDataDir) { config.session.dataDir = previousDataDir; previousDataDir = ''; }
});
function session(): any {
  return { session: { sessionId: 's-execution', status: 'active', backendType: 'pty' },
    larkAppId: 'cli_execution', chatId: 'oc_execution', workerGeneration: 7,
    worker: { pid: process.pid, killed: false },
    // F3: the daemon's identity model comes from the worker's spawn report,
    // never from a config re-derivation. The proven-content cases below rely
    // on this report; the adopt case mutates the session into a shape where
    // this report is structurally impossible (conflict → refused).
    reportedIdentityModel: { model: 'proven', sandboxEngaged: false, loopbackShared: true,
      workerPid: process.pid, workerGeneration: 7, reportedAt: 1 },
    localProcessAttestation: { backendType: 'pty', workerGeneration: 7,
      cliPid: process.pid, cliProcStart: readAttestedProcessStartIdentity(process.pid) },
    managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'trigger-current', dispatchAttempt: 3,
      preexistingProcessIdentities: [`${process.pid}:${readAttestedProcessStartIdentity(process.pid)}`] } };
}

async function startProvenPlatformTurn() {
  const ds = session();
  const turnId = ds.managedTurnOrigin.turnId;
  ds.managedTurnOrigin.callerOpenId = 'ou_alice';
  vi.spyOn(workerPool, 'identityModelRefusalReason').mockReturnValue(undefined);
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
  const attestation = await import('../src/core/current-actor-attestation.js');
  vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({
    ok: true, peer: { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid) },
  });
  const attest = vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementation(() => ({
    ds, turnId: ds.managedTurnOrigin.turnId, generation: ds.workerGeneration,
    dispatchAttempt: ds.managedTurnOrigin.dispatchAttempt, capability: ds.managedTurnOrigin.capability,
    workerPid: process.pid, workerProcStart: '1', processIdentities: [],
  }));
  const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
  const botConfig = {
    larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
    triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' }),
  } as any;
  vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: botConfig } as any);
  ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'cli-identity-platform-renewal-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  return { ds, turnId, attest, botConfig, dataDir };
}

function promoteBotOwner(ds: any, botConfig: any): void {
  ds.managedTurnOrigin.callerOpenId = 'ou_sourcebot';
  ds.managedTurnOrigin.trustedCaller = {
    requestUserOpenId: 'ou_sourcebot', requestUserUnionId: 'on_sourcebot',
    requestLarkAppId: 'cli_execution', senderType: 'bot',
    botOwner: {
      openId: 'ou_boundowner', unionId: 'on_boundowner',
      email: 'bound@example.com', source: 'bot_config',
    },
  };
  botConfig.triggerUserAuth.allowBotActorOwner = true;
}

async function requestExecutionIdentity(ds: any, fields: Record<string, unknown> = {}) {
  return fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: ds.session.sessionId, tool: 'bytedcli', ...fields }),
  });
}

async function request(body: unknown) {
  return fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

/**
 * Spawn-level smoke for ancestor routing (see #2069):
 *
 * `resolveBotmuxAncestorContext` reads kernel-held environment of ANCESTORS
 * only, starting at `process.ppid`; the spawned CLI's own environment is not
 * attestation. A direct spawn (no wrapper) therefore routes via whatever
 * complete BotMux context the test runner's own ancestors carry:
 *  - clean runner: no ancestor context, the CLI fails closed LOCALLY and the
 *    daemon attestation is never exercised (a vacuous green),
 *  - runner inside a live BotMux session: the request is hijacked by the real
 *    production daemon.
 * The negative half is structurally unconstructable with a real spawn, so it
 * lives in deterministic fake-procfs tests instead:
 *  - local fail-closed without an ancestor: current-actor.test.ts
 *    (`resolveBotmuxAncestorContext` throws on empty/conflicting ancestry),
 *  - daemon-side lineage rejection: current-actor-attestation.test.ts
 *    (unrelated lineage, another session's root, unreadable mid-chain stat…).
 *
 * The wrapper eval below is the nearest complete ancestor of the spawned CLI
 * and always carries THIS mock's routing, so the runner's own ancestors cannot
 * hijack these legs (nearest-complete-context selection). No skip guard is
 * needed: the asserted document uniquely identifies the mock responder, so an
 * answer from any other daemon fails the test instead of passing silently.
 */
async function cliViaAncestor(opts: { poisonOwnEnv?: boolean; foreignAncestor?: boolean } = {}): Promise<
  { code: number | null; stdout: string; stderr: string }> {
  const env = { ...process.env, BOTMUX: '1', BOTMUX_SESSION_ID: 's-execution',
    BOTMUX_LARK_APP_ID: 'cli_execution', BOTMUX_DAEMON_IPC_PORT: String(ipc!.port),
    BOTMUX_TURN_ID: 'stale-spawn-turn', BOTMUX_DISPATCH_ATTEMPT: '999', BOTMUX_NO_CLAIM: '1' };
  const options = { env, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] };
  // When poisonOwnEnv is set, the CLI process keeps wrong routing in its OWN
  // environment while its wrapper ancestor holds the mock routing. Success
  // proves the resolver ignores the self layer. A dead port makes a self-env
  // regression fail fast with ECONNREFUSED instead of a timeout.
  // foreignAncestor inverts the split: the inner CLI claims the target session
  // itself, but the nearest complete ancestor routes a DIFFERENT session, so
  // the daemon must reject self-reported env alone.
  const innerEnv = opts.poisonOwnEnv
    ? `env: { ...process.env, BOTMUX_DAEMON_IPC_PORT: '1', BOTMUX_SESSION_ID: 's-poisoned' },`
    : opts.foreignAncestor
      ? `env: { ...process.env, BOTMUX_SESSION_ID: 's-execution' },`
      : '';
  const child = spawnTsEvalWithRepoImports(`
    import { spawnTsScript } from './test/helpers/ts-runner.js';
    const child = spawnTsScript('src/cli.ts', ['execution', 'current', '--json'],
      { stdio: 'inherit', ${innerEnv} });
    process.once('SIGTERM', () => child.kill('SIGTERM'));
    child.once('error', () => { process.exitCode = 1; });
    child.once('close', code => { process.exitCode = code ?? 1; });
  `, { ...options, env: { ...env, BOTMUX_SESSION_ID: opts.foreignAncestor ? 'foreign-ancestor' : 's-execution' } });
  return await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('execution CLI timed out')); }, 20000);
    child.stdout!.on('data', data => { stdout += data; }); child.stderr!.on('data', data => { stderr += data; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/** The mock's exact verified document; any other daemon answers differently. */
const mockDocument = {
  schema: 'botmux.current-execution.v1',
  status: 'verified',
  larkAppId: 'cli_execution',
  sessionId: 's-execution',
  chatId: 'oc_execution',
  turnId: 'trigger-current',
  workerGeneration: 7,
  dispatchAttempt: 3,
  // The real CLI asks for the origin; the mock turn has no daemon record.
  origin: 'unknown',
};

it('publishes bytedcli evidence only for the proven, currently unprotected Oncall execution', async () => {
  const { ds, attest, botConfig, dataDir } = await startProvenPlatformTurn();
  const registry = await import('../src/bot-registry.js');
  const store = await import('../src/services/session-store.js');
  const { ensureSessionOncallTraceDir, recordOncallTraceTurn } = await import('../src/services/oncall-trace.js');
  const { ProtectedResultStore } = await import('../src/services/protected-result-store.js');
  const { ONCALL_BYTEDCLI_TRACE_ROUTE } = await import('../src/services/oncall-trace-bytedcli.js');
  const workingDir = realpathSync(dataDir);
  const traceDir = join(workingDir, 'trace');
  mkdirSync(traceDir);
  botConfig.defaultOncall = { enabled: true, since: 1, workingDir, traceDir, traceBytedcli: true };
  ds.initConfig = { oncallTraceBytedcli: true };
  Object.assign(ds.session, { chatId: ds.chatId, chatType: 'group', createdAt: new Date().toISOString(),
    title: 'Fixture', workingDir, cliId: 'claude-code' });
  setLarkAppId(ds.larkAppId);
  vi.spyOn(registry, 'findOncallChat').mockReturnValue({ chatId: ds.chatId, workingDir } as never);
  vi.spyOn(store, 'getSessionFresh').mockReturnValue(ds.session);
  const protection = new ProtectedResultStore(workingDir);
  const trace = ensureSessionOncallTraceDir({ bot: botConfig, session: ds.session, protection })!;
  ds.session.oncallTraceDir = trace;
  const request = () => loopbackFetchImpl(
    `http://127.0.0.1:${ipc!.port}${ONCALL_BYTEDCLI_TRACE_ROUTE}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-botmux-session': ds.session.sessionId },
      body: JSON.stringify({ schemaVersion: 1, startedAt: '2024-01-01T10:00:00.000Z',
        finishedAt: '2024-01-01T10:00:01.000Z', args: ['--token', 'fixture-token-value'],
        stdout: 'api_key = fixture-token-value', stderr: '', exitCode: 0, signal: null, truncated: false }),
    });
  const settle = () => recordOncallTraceTurn({
    bot: botConfig, session: ds.session, protection,
    turn: { turnId: ds.managedTurnOrigin.turnId, dispatchAttempt: 3, status: 'completed' },
  });
  try {
    const evidence = join(trace, 'bytedcli');
    await vi.waitFor(() => expect(JSON.parse(readFileSync(join(trace, 'meta.json'), 'utf8')).startVersions).toBeDefined());
    const proof = attest.getMockImplementation()!;
    attest.mockReturnValue(null);
    expect((await request()).status).toBe(403);
    expect(existsSync(evidence)).toBe(false);
    attest.mockImplementation(proof);
    expect((await request()).status).toBe(200);
    expect(existsSync(evidence)).toBe(false);
    await settle();
    const [leaf] = readdirSync(evidence);
    expect(JSON.parse(readFileSync(join(evidence, leaf!), 'utf8'))).toMatchObject({
      turnId: ds.managedTurnOrigin.turnId, dispatchAttempt: 3,
      args: ['--token', '<redacted>'], stdout: 'api_key = <redacted>', exitCode: 0,
    });
    expect((await request()).status).toBe(409);
    await settle();
    expect(readdirSync(evidence)).toEqual([leaf]);
    ds.managedTurnOrigin.turnId = 'om_protected_trace';
    expect((await request()).status).toBe(200);
    const fence = protection.withTraceProtectionFence.bind(protection);
    vi.spyOn(ProtectedResultStore.prototype, 'withTraceProtectionFence').mockImplementationOnce((chatId, publish) => {
      protection.begin({
        appId: ds.larkAppId, chatId, sessionId: ds.session.sessionId,
        turnId: ds.managedTurnOrigin.turnId, ownerUnionId: 'on_fixture', pluginId: 'fixture',
      }, 'fixture', 'a'.repeat(64));
      return fence(chatId, publish);
    });
    await settle();
    expect(protection.sessionHasProtection(ds.larkAppId, ds.session.sessionId)).toBe(true);
    expect(readdirSync(evidence)).toEqual([leaf]);
    const events = readFileSync(join(trace, 'events.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(events).toContainEqual(expect.objectContaining({ type: 'turn', bytedcliFilesCount: 1,
      bytedcliFilesPrefix: expect.stringMatching(/^bytedcli\/[a-f0-9]{32}-$/) }));
    expect(events.at(-1)).toMatchObject({ type: 'turn_redacted', turnId: 'om_protected_trace' });
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

describe('POST /api/current-execution', () => {
  it('classifies registered background Git separately from a live Webhook turn', async () => {
    const ds = session();
    ds.managedTurnOrigin.turnId = 'trg_runas_webhook_a';
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    const attestation = await import('../src/core/current-actor-attestation.js');
    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({
      ok: true, peer: { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid) },
    });
    const proven = vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockReturnValue({
      ds, turnId: ds.managedTurnOrigin.turnId, generation: ds.workerGeneration,
      dispatchAttempt: 3, capability: ds.managedTurnOrigin.capability,
      workerPid: process.pid, workerProcStart: '1', processIdentities: [],
    });
    const background = vi.spyOn(await import('../src/core/detached-scheduled-identity.js'),
      'resolveRegisteredBackgroundContext').mockReturnValue(null);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const classify = () => request({ sessionId: 's-execution', fields: ['git-webhook'] });
    expect(await (await classify()).json()).toEqual({
      sessionId: 's-execution', larkAppId: 'cli_execution', gitTurn: 'trg_runas_webhook_a',
    });
    background.mockReturnValue({ larkAppId: 'cli_execution' } as ReturnType<typeof background>);
    expect(await (await classify()).json()).toEqual({
      sessionId: 's-execution', larkAppId: 'cli_execution', gitTurn: 'legacy',
    });
    background.mockReturnValue(null);
    proven.mockReturnValue(null);
    const { rememberWebhookGitPreDispatchProcesses } = await import('../src/core/webhook-tool-credential.js');
    const before = new Set(['123:456']);
    vi.spyOn(attestation, 'snapshotPreDispatchGitProcesses').mockReturnValue(before);
    rememberWebhookGitPreDispatchProcesses(ds, 'trg_runas_webhook_a');
    const prior = vi.spyOn(attestation, 'attestPreDispatchGitPeer').mockReturnValue(true);
    expect(await (await classify()).json()).toEqual({
      sessionId: 's-execution', larkAppId: 'cli_execution', gitTurn: 'legacy',
    });
    expect(prior.mock.calls[0]?.[1]).toBe(before);
    prior.mockReturnValue(false);
    expect((await classify()).status).toBe(403);
    prior.mockReturnValue(true);
    ds.workerGeneration++;
    expect((await classify()).status).toBe(403);
  });

  it.each(['bytedcli', 'bitscli', 'codebase'] as const)('serves only the current request credential for %s without operation admission', async tool => {
    const { ds, botConfig, dataDir } = await startProvenPlatformTurn();
    const turnId = 'trg_runas_webhook_bound';
    botConfig.triggerUserAuth.gitTokenExchangeUrl = 'https://code.example.test/exchange';
    vi.spyOn(await import('../src/platform/platform-http.js'), 'postJson').mockResolvedValue({
      status: 200, json: { code: 0, data: { code_base_token: 'current.code.token' } },
    });
    ds.managedTurnOrigin.turnId = turnId;
    const credentials = await import('../src/core/webhook-tool-credential.js');
    const allow = vi.spyOn(await import('../src/im/lark/event-dispatcher.js'), 'canOperate').mockReturnValue(true);
    const fetchIdentity = (fields: Record<string, unknown> = {}) => fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: ds.session.sessionId, tool, ...fields }),
    });
    try {
      writeSessionIdentity(dataDir, ds.session.sessionId, {
        tool: 'bytedcli', cloudJwt: 'stored.user.token', openId: ds.managedTurnOrigin.callerOpenId, turnId,
      }, 'proven');
      const token = `header.${Buffer.from('{"region":"cn"}').toString('base64url')}.signature`;
      expect(await credentials.bindWebhookToolCredential(
        'proof', ds.larkAppId, ds.managedTurnOrigin.callerOpenId, 'on_caller', turnId,
        async () => ({ status: 200, json: { jwt: token, username: 'caller', expiresAt: Date.now() + 60_000 } }),
        { machineId: 'test-machine', machineToken: 'test-token', platformUrl: 'https://platform.example.test' },
      )).toBe(true);
      const verifiedResponse = await fetchIdentity(tool === 'bytedcli' ? { region: 'cn' } : {});
      expect(verifiedResponse.status).toBe(200);
      const verified = await verifiedResponse.json();
      expect(verified.env).toContain(tool === 'codebase' ? 'current.code.token' : token);
      expect(verified.env).not.toContain('stored.user.token');
      expect(allow).not.toHaveBeenCalled();
      const named = await fetchIdentity({ as: 'ou_else' });
      expect(named.status).toBe(403);
      expect(JSON.stringify(await named.json())).not.toMatch(/current\.code\.token|signature/);
      allow.mockReturnValue(false);
      expect((await (await fetchIdentity()).json()).env).toBe(verified.env);
      expect(allow).not.toHaveBeenCalled();
      allow.mockReturnValue(true);
      credentials.clearWebhookToolCredential(turnId);
      const missing = await (await fetchIdentity()).json();
      expect(missing.env).toContain("BOTMUX_IDENTITY_MODE='denied'");
      expect(missing.env).not.toMatch(/stored.user.token|signature/);
      ds.managedTurnOrigin.identityTurnId = 'om_prior';
      expect((await fetchIdentity()).status).toBe(403);
    } finally {
      credentials.clearWebhookToolCredential(turnId);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { tool: 'codebase', demand: {}, next: undefined },
    { tool: 'bytedcli', demand: { codebase: true }, next: 'https://new.example.test/exchange' },
    { tool: 'bitscli', demand: { needsCodebase: true }, next: undefined },
    { tool: 'bytedcli', demand: { needsCodebase: true }, next: 'https://new.example.test/exchange' },
  ])('refuses a pending Codebase exchange when its endpoint changes ($tool, $demand, $next)', async ({ tool, demand, next }) => {
    const { ds, botConfig, dataDir } = await startProvenPlatformTurn();
    const turnId = 'trg_runas_webhook_exchange';
    const initial = 'https://initial.example.test/exchange';
    ds.managedTurnOrigin.turnId = turnId;
    botConfig.triggerUserAuth.gitTokenExchangeUrl = initial;
    const credentials = await import('../src/core/webhook-tool-credential.js');
    vi.spyOn(await import('../src/im/lark/event-dispatcher.js'), 'canOperate').mockReturnValue(true);
    let started!: () => void;
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { started = resolve; });
    const result = new Promise<void>(resolve => { resume = resolve; });
    const exchange = vi.spyOn(await import('../src/platform/platform-http.js'), 'postJson').mockImplementation(async () => {
      started();
      await result;
      return { status: 200, json: { code: 0, data: { code_base_token: 'old.exchange.token' } } };
    });
    const requestIdentity = (fields: Record<string, unknown>) => fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: ds.session.sessionId, ...fields }),
    });
    try {
      expect(await credentials.bindWebhookToolCredential('proof', ds.larkAppId, ds.managedTurnOrigin.callerOpenId, 'on_caller', turnId,
        async () => ({ status: 200, json: { jwt: 'bound.request.token', username: 'caller', expiresAt: Date.now() + 60_000 } }),
        { machineId: 'test-machine', machineToken: 'test-token', platformUrl: 'https://platform.example.test' },
      )).toBe(true);
      const requested = requestIdentity({ tool, ...demand });
      await pending;
      expect(exchange.mock.calls[0]?.[0]).toBe(initial);
      botConfig.triggerUserAuth = { ...botConfig.triggerUserAuth, gitTokenExchangeUrl: next };
      resume();
      const response = await requested;
      expect(response.status).toBe(403);
      expect(await response.json()).not.toHaveProperty('env');
      const cloudOnly = await requestIdentity({ tool: 'bitscli' });
      expect((await cloudOnly.json()).env).toContain("CLOUD_JWT='bound.request.token'");
      expect(exchange).toHaveBeenCalledTimes(1);
    } finally {
      resume();
      credentials.clearWebhookToolCredential(turnId);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('checks the sticky broker policy again after resolving a Webhook credential', async () => {
    const { ds, botConfig, dataDir } = await startProvenPlatformTurn();
    ds.managedTurnOrigin.turnId = 'trg_runas_webhook_switch';
    vi.spyOn(await import('../src/im/lark/event-dispatcher.js'), 'canOperate').mockReturnValue(true);
    const render = vi.spyOn(await import('../src/core/webhook-tool-credential.js'), 'renderWebhookToolCredential')
      .mockImplementationOnce(async input => {
        expect(input.needsCodebase).toBe(true);
        expect(input.executionStillCurrent('on_caller')).toBe(true);
        botConfig.triggerUserAuth = { ...botConfig.triggerUserAuth, bytecloudExecution: 'read-machine-write-actor' };
        return 'sensitive-result';
      });
    const fetchIdentity = () => fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: ds.session.sessionId, tool: 'bytedcli', codebase: true }),
    });
    try {
      for (let check = 0; check < 2; check++) {
        const response = await fetchIdentity();
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({
          schema: 'botmux.current-execution-identity.v1', status: 'blocked',
          error: 'current_execution_unverified', reason: 'broker_export_disabled',
        });
        botConfig.triggerUserAuth = { ...botConfig.triggerUserAuth, bytecloudExecution: 'trigger-user' };
      }
      expect(render).toHaveBeenCalledTimes(1);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== 'linux')('serves the proven identity content bound to the execution turn', async () => {
    const ds = session();
    ds.managedTurnOrigin.identityTurnId = 'identity-original';
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'cli identity runner-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    writeSessionIdentity(dataDir, 's-execution', {
      tool: 'bytedcli', cloudJwt: 'jwt-original', turnId: 'identity-original', openId: 'ou-original',
    }, 'proven');
    const expected = recallProvenIdentityContent(dataDir, 's-execution', 'identity-original', 'bytedcli')!;
    const run = () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawnTsScript('src/cli-identity-runner.ts', [
        '--data-dir', dataDir, '--session-id', 's-execution', '--app-id', 'cli_execution',
        '--ipc-port', String(ipc!.port), '--tool', 'bytedcli',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout!.on('data', data => { stdout += data; }); child.stderr!.on('data', data => { stderr += data; });
      child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr }));
    });
    try {
      publishActiveTurn(dataDir, 's-execution', 'newer-envelope', 'ou_newer');
      const accepted = await run();
      expect(accepted.code, accepted.stderr).toBe(0);
      expect(accepted.stdout).toBe(expected);
      expect(accepted.stdout).toContain('jwt-original');
      delete ds.managedTurnOrigin.identityTurnId;
      const missing = await run();
      expect(missing.code).toBe(77); expect(missing.stdout).toBe('');
      ds.workerGeneration++;
      const stale = await run();
      expect(stale.code).toBe(77); expect(stale.stdout).toBe('');
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
  it.each([
    {
      name: 'promotion opt-in closes',
      invalidate: async (_ds: any, botConfig: any) => { botConfig.triggerUserAuth.allowBotActorOwner = false; },
    },
    {
      name: 'owner becomes blocked',
      invalidate: async (ds: any, _botConfig: any) => {
        const bots = await import('../src/bot-registry.js');
        (bots.getBot(ds.larkAppId) as any).resolvedBlockedUsers = ['ou_boundowner'];
      },
    },
    {
      name: 'another human interjects',
      invalidate: async (ds: any, _botConfig: any) => {
        ds.managedTurnOrigin.speakers = [{ openId: 'ou_otherhuman', turnId: 'om_interject' }];
      },
    },
    {
      name: 'provenance becomes incomplete',
      invalidate: async (ds: any, _botConfig: any) => { ds.managedTurnOrigin.provenanceIncomplete = true; },
    },
  ])('revokes and clears published bot-owner identity when $name', async ({ invalidate }) => {
    const { ds, botConfig, dataDir, turnId } = await startProvenPlatformTurn();
    promoteBotOwner(ds, botConfig);
    writeSessionIdentity(dataDir, ds.session.sessionId, {
      tool: 'bytedcli', cloudJwt: 'owner-secret-jwt', turnId, openId: 'ou_boundowner',
    }, 'proven');
    try {
      const before = await requestExecutionIdentity(ds);
      expect(before.status).toBe(200);
      expect(JSON.stringify(await before.json())).toContain('owner-secret-jwt');
      await invalidate(ds, botConfig);
      const after = await requestExecutionIdentity(ds);
      expect(after.status).toBe(403);
      expect(JSON.stringify(await after.json())).not.toContain('owner-secret-jwt');
      expect(recallProvenIdentityContent(dataDir, ds.session.sessionId, turnId, 'bytedcli')).toBeUndefined();
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it('uses the promoted owner for platform renewal without enabling explicit speaker switching', async () => {
    const { ds, botConfig, dataDir, turnId } = await startProvenPlatformTurn();
    promoteBotOwner(ds, botConfig);
    const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const cloudJwt = `e30.${Buffer.from(JSON.stringify({ region: 'cn', exp: Date.now() / 1000 + 3600 })).toString('base64url')}.fixture`;
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_boundowner',
      requestGrant: async () => ({ ok: true, value: {
        tool: 'bytedcli', unionId: 'on_boundowner', expiresAt: Date.now() + 3_600_000,
        variables: { BYTEDCLI_USER_CLOUD_JWT: cloudJwt },
      } }),
    });
    try {
      await publishTurnCliIdentity({ botConfig, sessionDataDir: dataDir, sessionId: 's-execution',
        senderOpenId: 'ou_boundowner', turnId, storageModel: 'proven' });
      const named = await requestExecutionIdentity(ds, { as: 'ou_boundowner' });
      expect(named.status).toBe(403);
      expect(JSON.stringify(await named.json())).not.toContain(cloudJwt);
      const response = await requestExecutionIdentity(ds, { region: 'cn' });
      expect(response.status).toBe(200);
      expect(JSON.stringify(await response.json())).toContain(cloudJwt);
    } finally {
      __setPlatformCredentialDepsForTest(null);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('returns a distinct terminal error when the proven material is gone', async () => {
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    // Lineage proves (the session/worker fixtures pass attestation) but nothing
    // was ever published for this turn: 404 identity_material_unavailable, not
    // the 403 proof failure.
    const response = await fetch(`http://127.0.0.1:${ipc.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli' }),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: 'identity_material_unavailable' });
  });

  it('keeps the bound owner identity when the origin capability rotates while the request waits', async () => {
    const { ds, botConfig, dataDir, turnId } = await startProvenPlatformTurn();
    promoteBotOwner(ds, botConfig);
    try {
      // The owner's publication lands while this request waits for it; in the
      // meantime the worker republishes the same turn's origin with a new token.
      void trackTurnIdentityPublication(dataDir, ds.session.sessionId, new Promise<void>(resolve => setTimeout(() => {
        ds.managedTurnOrigin = { ...ds.managedTurnOrigin, capability: 'cb'.repeat(32) };
        writeSessionIdentity(dataDir, ds.session.sessionId, {
          tool: 'bytedcli', cloudJwt: 'owner-jwt', turnId, openId: 'ou_boundowner',
        }, 'proven');
        resolve();
      }, 300)));
      const response = await requestExecutionIdentity(ds);
      expect(response.status).toBe(200);
      expect(JSON.stringify(await response.json())).toContain('owner-jwt');
      expect(recallProvenIdentityContent(dataDir, ds.session.sessionId, turnId, 'bytedcli')).toContain('owner-jwt');
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== 'linux')('refuses the old runtime when origin rotation accompanies a process rebind', async () => {
    const replacement = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    await once(replacement, 'spawn');
    const replacementPid = replacement.pid!;
    const replacementStart = readAttestedProcessStartIdentity(replacementPid);
    const { ds, botConfig, dataDir, turnId, attest } = await startProvenPlatformTurn();
    promoteBotOwner(ds, botConfig);
    // Only socket discovery is fixed. The entry and the asynchronous recheck
    // both use the real /proc lineage implementation.
    attest.mockRestore();
    try {
      void trackTurnIdentityPublication(dataDir, ds.session.sessionId, new Promise<void>(resolve => setTimeout(() => {
        ds.localProcessAttestation = {
          ...ds.localProcessAttestation,
          cliPid: replacementPid,
          cliProcStart: replacementStart,
        };
        ds.managedTurnOrigin = {
          ...ds.managedTurnOrigin,
          capability: 'cb'.repeat(32),
          // worker-pool carries this snapshot forward for the same execution.
        };
        writeSessionIdentity(dataDir, ds.session.sessionId, {
          tool: 'bytedcli', cloudJwt: 'owner-jwt', turnId, openId: 'ou_boundowner',
        }, 'proven');
        resolve();
      }, 300)));
      const response = await requestExecutionIdentity(ds);
      const body = await response.json();
      expect(response.status).toBe(403);
      expect(JSON.stringify(body)).not.toContain('owner-jwt');
    } finally {
      replacement.kill();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')('refuses a replaced relay episode during an identity request', async () => {
    const { ds, botConfig, dataDir, turnId, attest } = await startProvenPlatformTurn();
    promoteBotOwner(ds, botConfig);
    attest.mockRestore();
    const secret = 'ab'.repeat(32);
    ds.protectedLoopbackProxyAttestation = { secret, workerGeneration: ds.workerGeneration };
    const raw = JSON.stringify({ sessionId: ds.session.sessionId, tool: 'bytedcli' });
    const token = createProtectedLoopbackProxyAttestation(secret, {
      sessionId: ds.session.sessionId,
      serviceId: 'current-execution-identity',
      workerGeneration: ds.workerGeneration,
      turnId: ds.managedTurnOrigin.turnId,
      dispatchAttempt: ds.managedTurnOrigin.dispatchAttempt,
      peer: { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid)! },
      method: 'POST', path: '/api/current-execution-identity',
      headers: { 'content-type': 'application/json' }, body: Buffer.from(raw),
    });
    try {
      void trackTurnIdentityPublication(dataDir, ds.session.sessionId, new Promise<void>(resolve => setTimeout(() => {
        ds.protectedLoopbackProxyAttestation = { secret: 'cd'.repeat(32), workerGeneration: ds.workerGeneration };
        ds.managedTurnOrigin = { ...ds.managedTurnOrigin, capability: 'cb'.repeat(32) };
        writeSessionIdentity(dataDir, ds.session.sessionId, {
          tool: 'bytedcli', cloudJwt: 'owner-jwt', turnId, openId: 'ou_boundowner',
        }, 'proven');
        resolve();
      }, 300)));
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [PROTECTED_LOOPBACK_ATTESTATION_HEADER]: token },
        body: raw,
      });
      const body = await response.json();
      expect(response.status).toBe(403);
      expect(JSON.stringify(body)).not.toContain('owner-jwt');
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== 'linux')('keeps a relay Webhook exchange alive past the request HMAC age limit', async () => {
    const { ds, botConfig, dataDir, attest } = await startProvenPlatformTurn();
    attest.mockRestore();
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const turnId = 'trg_runas_webhook_relay_expiry';
    ds.managedTurnOrigin.turnId = turnId;
    botConfig.triggerUserAuth.gitTokenExchangeUrl = 'https://code.example.test/exchange';
    const secret = 'ab'.repeat(32);
    ds.protectedLoopbackProxyAttestation = { secret, workerGeneration: ds.workerGeneration };
    const credentials = await import('../src/core/webhook-tool-credential.js');
    let started!: () => void;
    const starting = new Promise<void>(resolve => { started = resolve; });
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    vi.spyOn(await import('../src/platform/platform-http.js'), 'postJson').mockImplementation(async () => {
      started();
      await held;
      return { status: 200, json: { code: 0, data: { code_base_token: 'exchange.token.value' } } };
    });
    const raw = JSON.stringify({ sessionId: ds.session.sessionId, tool: 'codebase' });
    const token = createProtectedLoopbackProxyAttestation(secret, {
      sessionId: ds.session.sessionId, serviceId: 'current-execution-identity',
      workerGeneration: ds.workerGeneration, turnId,
      dispatchAttempt: ds.managedTurnOrigin.dispatchAttempt,
      peer: { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid)! },
      method: 'POST', path: '/api/current-execution-identity',
      headers: { 'content-type': 'application/json' }, body: Buffer.from(raw),
    });
    try {
      expect(await credentials.bindWebhookToolCredential(
        'proof', ds.larkAppId, ds.managedTurnOrigin.callerOpenId, 'on_caller', turnId,
        async () => ({ status: 200, json: { jwt: 'header.payload.signature', username: 'caller', expiresAt: now + 3_600_000 } }),
        { machineId: 'test-machine', machineToken: 'test-token', platformUrl: 'https://platform.example.test' },
      )).toBe(true);
      const requested = fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json', [PROTECTED_LOOPBACK_ATTESTATION_HEADER]: token }, body: raw,
      });
      await starting;
      now += 11_000;
      ds.managedTurnOrigin = { ...ds.managedTurnOrigin, capability: 'cb'.repeat(32) };
      resume();
      const response = await requested;
      expect(response.status).toBe(200);
      expect(JSON.stringify(await response.json())).toContain('exchange.token.value');
    } finally {
      resume();
      credentials.clearWebhookToolCredential(turnId);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('waits for a publication still in flight instead of refusing the first call', async () => {
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'identity-in-flight-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    try {
      // The opening turn's replay is still resolving (e.g. a slow platform grant).
      void trackTurnIdentityPublication(dataDir, 's-execution', new Promise<void>(resolve => setTimeout(() => {
        writeSessionIdentity(dataDir, 's-execution', {
          tool: 'bytedcli', cloudJwt: 'jwt-late', turnId: 'trigger-current', openId: 'ou-late',
        }, 'proven');
        resolve();
      }, 300)));
      const response = await fetch(`http://127.0.0.1:${ipc.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli' }),
      });
      expect(response.status).toBe(200);
      expect(JSON.stringify(await response.json())).toContain('jwt-late');
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it.each([
    ['recovers when the bot still takes credentials from the platform', 'platform', true],
    ['does not re-ask once the bot was switched to local credentials mid-turn', 'local', false],
  ] as const)('re-asks the platform on the wrapper\'s next fetch after a transient grant failure: %s', async (_label, liveSource, recovers) => {
    const { publishTurnCliIdentity, __resetTransientRefusalsForTest } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    const atTurnStart = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' });
    // What the bot registry holds when the wrapper fetches (Dashboard edits apply in place).
    const live = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: liveSource });
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty', triggerUserAuth: live,
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-identity-transient-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    const grants: Array<'down' | 'up'> = ['down', 'up'];
    let calls = 0;
    __resetTransientRefusalsForTest();
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice',
      requestGrant: async () => {
        calls++;
        return grants.shift() === 'up'
          ? { ok: true, value: { tool: 'bytedcli', unionId: 'on_alice', expiresAt: Date.now() + 3_600_000,
            variables: { BYTEDCLI_USER_CLOUD_JWT: 'jwt-recovered' } } }
          : { ok: false, reason: 'network', error: '连接超时（5000ms）' };
      },
    });
    const fetchIdentity = async () => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli' }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { env: string }).env;
    };
    try {
      await publishTurnCliIdentity({
        botConfig: { larkAppId: 'cli_execution', larkAppSecret: 's', brand: 'feishu', triggerUserAuth: atTurnStart } as any,
        sessionDataDir: dataDir, sessionId: 's-execution', senderOpenId: 'ou_alice',
        turnId: 'trigger-current', storageModel: 'proven',
      });
      expect(calls).toBe(1);
      const env = await fetchIdentity();
      if (recovers) {
        expect(calls).toBe(2);
        expect(env).toContain("BYTEDCLI_USER_CLOUD_JWT='jwt-recovered'");
      } else {
        expect(calls).toBe(1);
        expect(env).toContain("BOTMUX_IDENTITY_MODE='denied'");
      }
    } finally {
      __setPlatformCredentialDepsForTest(null);
      __resetTransientRefusalsForTest();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['an older platform response without states', undefined],
    ['a pending partition', 'pending'],
    ['a failed mint', 'failed'],
    ['two missing partitions requested in parallel', 'two_partitions'],
    ['an unauthorized partition', 'not_authorized'],
    ['a revoked partition', 'reauth_required'],
    ['a turn advanced during the grant', 'next_turn'],
    ['a different speaker took over during the grant', 'next_speaker'],
    ['the policy switched to local during the grant', 'local_policy'],
    ['the identity was republished during the grant', 'republication'],
    ['the user revoked credentials during the grant', 'revoked'],
  ] as const)('handles a partial regional grant: %s', async (_label, scenario) => {
    const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const ds = session();
    ds.managedTurnOrigin.callerOpenId = 'ou_alice';
    // The model/lineage tests exercise the Linux gate. Stub those checks here
    // so the grant behavior can run on either platform.
    vi.spyOn(workerPool, 'identityModelRefusalReason').mockReturnValue(undefined);
    const attestation = await import('../src/core/current-actor-attestation.js');
    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({
      ok: true, peer: { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid) },
    });
    let twoRegionalCallersReady!: () => void;
    const twoRegionalCallers = new Promise<void>(resolve => { twoRegionalCallersReady = resolve; });
    let provenRequests = 0;
    vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementation(() => {
      if (++provenRequests === 3) twoRegionalCallersReady();
      return {
        ds, turnId: ds.managedTurnOrigin.turnId, generation: ds.workerGeneration,
        dispatchAttempt: ds.managedTurnOrigin.dispatchAttempt, capability: ds.managedTurnOrigin.capability,
        workerPid: process.pid, workerProcStart: '1', processIdentities: [],
      };
    });
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    const botConfig = {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
      triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' }),
    } as any;
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: botConfig } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-identity-partial-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    const jwt = (region: string) => ['e30', Buffer.from(JSON.stringify({
      region, exp: Math.floor(Date.now() / 1000) + 3600,
    })).toString('base64url'), 'signature'].join('.');
    const i18n = jwt('i18n');
    const tx = jwt('tx');
    const i18nbd = jwt('i18nbd');
    let finishGrant!: () => void;
    const releaseGrant = new Promise<void>(resolve => { finishGrant = resolve; });
    let grantStarted!: () => void;
    const started = new Promise<void>(resolve => { grantStarted = resolve; });
    const state = scenario === 'pending' || scenario === 'failed' || scenario === 'not_authorized'
      || scenario === 'reauth_required' ? scenario : undefined;
    let grants = 0;
    const requestGrant = vi.fn(async (req: CredentialGrantRequest): Promise<CredentialGrantResult> => {
      const first = ++grants === 1;
      const region = req.cloudJwtRegions?.[0];
      if (!first) {
        grantStarted();
        await releaseGrant;
      }
      return {
        ok: true as const, value: {
          tool: 'bytedcli' as const, unionId: 'on_alice', expiresAt: Date.now() + 3_600_000,
          cloudJwtRegions: first ? ['i18n', 'tx', 'i18nbd'] : [...(req.cloudJwtRegions ?? [])],
          ...(first && state ? { cloudJwtRegionStates: { i18n: state } } : {}),
          variables: first
            ? { BYTEDCLI_USER_CLOUD_JWT: 'original-default', BYTEDCLI_USER_CLOUD_JWT_TX: tx }
            : {
              BYTEDCLI_USER_CLOUD_JWT: 'other-default',
              ...(region === 'i18nbd' ? { BYTEDCLI_USER_CLOUD_JWT_I18NBD: i18nbd } : { BYTEDCLI_USER_CLOUD_JWT_I18N: i18n }),
            },
        },
      };
    });
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice',
      requestGrant,
    });
    const fetchIdentity = async (region?: string, status = 200) => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli', region }),
      });
      expect(response.status).toBe(status);
      return ((await response.json()) as { env: string }).env;
    };
    try {
      await publishTurnCliIdentity({
        botConfig, sessionDataDir: dataDir, sessionId: 's-execution', senderOpenId: 'ou_alice',
        turnId: 'trigger-current', storageModel: 'proven',
      });
      expect(await fetchIdentity()).not.toContain(i18n);
      expect(requestGrant).toHaveBeenCalledTimes(1);
      if (state === 'not_authorized' || state === 'reauth_required') {
        const env = await fetchIdentity('i18n');
        expect(env).not.toContain(i18n);
        expect(env).toContain(state);
        expect(requestGrant).toHaveBeenCalledTimes(1);
        return;
      }
      if (scenario === 'next_turn' || scenario === 'next_speaker' || scenario === 'local_policy'
        || scenario === 'republication' || scenario === 'revoked') {
        const staleExecution = scenario === 'next_turn' || scenario === 'next_speaker';
        const status = staleExecution ? 403 : scenario === 'revoked' ? 404 : 200;
        const pendingFetch = fetchIdentity('i18n', status);
        await started;
        if (scenario === 'next_turn') ds.managedTurnOrigin.turnId = 'trigger-next';
        if (scenario === 'next_speaker') ds.managedTurnOrigin.callerOpenId = 'ou_bob';
        if (scenario === 'local_policy') {
          botConfig.triggerUserAuth = parseTriggerUserAuthConfig({
            enabled: true, tools: ['bytedcli'], credentialSource: 'local',
          });
        }
        if (scenario === 'republication') {
          writeSessionIdentity(dataDir, 's-execution', {
            tool: 'bytedcli', cloudJwt: 'replacement-default', turnId: 'trigger-current', openId: 'ou_alice',
          }, 'proven');
        }
        if (scenario === 'revoked') {
          const { dropPublishedIdentitiesForOpenId } = await import('../src/core/cli-identity.js');
          expect(dropPublishedIdentitiesForOpenId(dataDir, 'ou_alice')).toBeGreaterThan(0);
        }
        finishGrant();
        const env = await pendingFetch;
        expect(env ?? '').not.toContain(i18n);
        expect(recallProvenIdentityContent(dataDir, 's-execution', 'trigger-current', 'bytedcli') ?? '').not.toContain(i18n);
        if (scenario === 'republication') expect(env).toContain('replacement-default');
        return;
      }
      const otherRegion = scenario === 'two_partitions' ? 'i18nbd' : 'i18n';
      const requests = Promise.all([fetchIdentity('i18n'), fetchIdentity(otherRegion)]);
      await Promise.all([started, twoRegionalCallers]);
      finishGrant();
      const [first, concurrent] = await requests;
      if (scenario === 'two_partitions') {
        expect(concurrent).toContain(i18nbd);
        expect(recallProvenIdentityContent(dataDir, 's-execution', 'trigger-current', 'bytedcli'))
          .toContain(i18n);
        expect(await fetchIdentity('i18n')).toContain(i18nbd);
        expect(requestGrant).toHaveBeenCalledTimes(3);
        return;
      }
      expect(first).toBe(concurrent);
      expect(first).toContain(i18n);
      expect(first).toContain(tx);
      expect(first).toContain('original-default');
      expect(first).not.toContain('other-default');
      expect(requestGrant).toHaveBeenCalledTimes(2);
      expect(requestGrant).toHaveBeenLastCalledWith(expect.objectContaining({
        unionId: 'on_alice', turnId: 'trigger-current', cloudJwtRegions: ['i18n'],
      }), expect.anything());
      expect(await fetchIdentity('i18n')).toBe(first);
      expect(requestGrant).toHaveBeenCalledTimes(2);
    } finally {
      finishGrant();
      __setPlatformCredentialDepsForTest(null);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    'renewed', 'stale', 'malformed', 'unavailable', 'turn advanced', 'worker replaced', 'policy changed', 'split-source policy changed',
    'binding changed', 'snapshot replaced', 'revoked', 'consent missing', 'CN uses default', 'CN has its own JWT', 'default does not claim CN',
  ] as const)('handles default ByteCloud renewal in the proven turn: %s', async scenario => {
    const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const { dropPublishedIdentitiesForOpenId } = await import('../src/core/cli-identity.js');
    const ds = session();
    const turnId = ds.managedTurnOrigin.turnId;
    const senderOpenId = 'ou_alice';
    ds.managedTurnOrigin.callerOpenId = senderOpenId;
    vi.spyOn(workerPool, 'identityModelRefusalReason').mockReturnValue(undefined);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    const attestation = await import('../src/core/current-actor-attestation.js');
    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValue({
      ok: true, peer: { pid: process.pid, procStart: readAttestedProcessStartIdentity(process.pid) },
    });
    const attest = vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementation(() => ({
      ds, turnId: ds.managedTurnOrigin.turnId, generation: ds.workerGeneration,
      dispatchAttempt: ds.managedTurnOrigin.dispatchAttempt, capability: ds.managedTurnOrigin.capability,
      workerPid: process.pid, workerProcStart: '1', processIdentities: [],
    }));
    const botConfig = {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
      triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'],
        credentialSource: scenario === 'split-source policy changed'
          ? { 'lark-user': 'platform', bytecloud: 'platform' } : 'platform' }),
    } as any;
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: botConfig } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-identity-default-renewal-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;

    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const jwt = (region: string, remainingSeconds: number) =>
      `e30.${Buffer.from(JSON.stringify({ region, exp: Math.floor(now / 1_000) + remainingSeconds })).toString('base64url')}.fixture`;
    const original = jwt(scenario === 'default does not claim CN' ? 'i18n' : 'cn', 5);
    const newer = jwt('cn', 3_600);
    const originalRegional = jwt('tx', 600);
    const independentCn = scenario === 'CN has its own JWT' ? jwt('cn', 900) : undefined;
    const requestedRegion = scenario === 'CN uses default' || independentCn || scenario === 'default does not claim CN'
      ? 'cn' : 'default';
    let machineId = 'm-1';
    let releaseGrant!: () => void;
    const grantHeld = new Promise<void>(resolve => { releaseGrant = resolve; });
    let grants = 0;
    const requestGrant = vi.fn(async (req: CredentialGrantRequest): Promise<CredentialGrantResult> => {
      const first = ++grants === 1;
      if (!first) await grantHeld;
      if (grants === 2 && scenario === 'unavailable') return { ok: false, reason: 'network', error: 'fixture unavailable' };
      if (grants === 2 && scenario === 'consent missing') return { ok: false, reason: 'consent_missing', error: 'machine consent missing' };
      const cloudJwt = first || scenario === 'stale' ? original
        : scenario === 'malformed' ? newer.slice(0, newer.lastIndexOf('.')) : newer;
      return { ok: true, value: {
        tool: 'bytedcli', unionId: req.unionId, expiresAt: now + 3_600_000,
        variables: first
          ? {
              BYTEDCLI_USER_CLOUD_JWT: cloudJwt, BYTEDCLI_USER_CODE_JWT: 'original-codebase',
              BYTEDCLI_USER_CLOUD_JWT_TX: originalRegional,
              ...(independentCn ? { BYTEDCLI_USER_CLOUD_JWT_CN: independentCn } : {}),
            }
          : { BYTEDCLI_USER_CLOUD_JWT: cloudJwt, BYTEDCLI_USER_CODE_JWT: 'replacement-codebase' },
      } };
    });
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId }),
      resolveUnionId: async () => 'on_alice',
      requestGrant,
    });
    const fetchIdentity = async (region?: 'default' | 'cn') => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli', region }),
      });
      return { status: response.status, body: await response.json() };
    };
    const published = () => recallProvenIdentityContent(dataDir, 's-execution', turnId, 'bytedcli');
    try {
      await publishTurnCliIdentity({
        botConfig, sessionDataDir: dataDir, sessionId: 's-execution', senderOpenId, turnId, storageModel: 'proven',
      });
      const startingSnapshot = published();
      expect(await fetchIdentity(requestedRegion)).toMatchObject({ status: 200, body: { env: startingSnapshot } });
      expect(requestGrant).toHaveBeenCalledTimes(1);

      now += 10_000;
      // A caller that does not need the default ByteCloud JWT does not wait on its renewal.
      expect(await fetchIdentity()).toMatchObject({ status: 200, body: { env: startingSnapshot } });
      expect(requestGrant).toHaveBeenCalledTimes(1);
      if (independentCn || scenario === 'default does not claim CN') {
        const response = await fetchIdentity('cn');
        expect(response).toMatchObject({ status: 200, body: { env: startingSnapshot } });
        if (independentCn) expect(response.body.env).toContain(`BOTMUX_IDENTITY_CLOUD_JWT_CN='${independentCn}'`);
        else expect(response.body.env).not.toContain('BOTMUX_IDENTITY_CLOUD_JWT_CN');
        expect(requestGrant).toHaveBeenCalledTimes(1);
        return;
      }
      const first = fetchIdentity(requestedRegion);
      await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(2));
      expect(requestGrant).toHaveBeenLastCalledWith(expect.objectContaining({
        unionId: 'on_alice', appId: 'cli_execution', sessionId: 's-execution', turnId,
      }), expect.anything());

      if (scenario === 'renewed' || scenario === 'CN uses default') {
        const proofs = attest.mock.calls.length;
        const concurrent = fetchIdentity('default');
        await vi.waitFor(() => {
          // The concurrent caller must enter the route; extra runtime rechecks
          // are allowed, but it must not start another grant.
          expect(attest.mock.calls.length).toBeGreaterThan(proofs);
          expect(requestGrant).toHaveBeenCalledTimes(2);
        });
        releaseGrant();
        const [firstResponse, concurrentResponse] = await Promise.all([first, concurrent]);
        expect(firstResponse).toEqual(concurrentResponse);
        expect(firstResponse).toMatchObject({ status: 200, body: { identityTurnId: turnId, env: published() } });
        expect(firstResponse.body.env).toContain(`BYTEDCLI_USER_CLOUD_JWT='${newer}'`);
        expect(firstResponse.body.env).toContain(`BOTMUX_IDENTITY_CLOUD_JWT_CN='${newer}'`);
        expect(firstResponse.body.env).toContain(`BOTMUX_IDENTITY_OPEN_ID='${senderOpenId}'`);
        expect(firstResponse.body.env).toContain(originalRegional);
        expect(firstResponse.body.env).toContain('original-codebase');
        expect(firstResponse.body.env).not.toContain('replacement-codebase');
        expect(firstResponse.body.env).not.toContain(original);
        expect(await fetchIdentity(requestedRegion)).toEqual(firstResponse);
        expect(requestGrant).toHaveBeenCalledTimes(2);
        return;
      }

      if (scenario === 'turn advanced') ds.managedTurnOrigin.turnId = 'trigger-next';
      if (scenario === 'worker replaced') ds.workerGeneration++;
      if (scenario === 'policy changed' || scenario === 'split-source policy changed') {
        botConfig.triggerUserAuth = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'],
          credentialSource: scenario === 'split-source policy changed'
            ? { 'lark-user': 'platform', bytecloud: 'local' } : 'local' });
      }
      if (scenario === 'binding changed') machineId = 'm-2';
      if (scenario === 'snapshot replaced') {
        writeSessionIdentity(dataDir, 's-execution', {
          tool: 'bytedcli', cloudJwt: jwt('cn', 900), turnId, openId: senderOpenId,
        }, 'proven');
        expect(published()).not.toBe(startingSnapshot);
      }
      if (scenario === 'revoked') expect(dropPublishedIdentitiesForOpenId(dataDir, senderOpenId)).toBeGreaterThan(0);
      const snapshotBeforeResponse = published();
      releaseGrant();
      const response = await first;
      if (scenario === 'consent missing') {
        expect(response).toMatchObject({ status: 200 });
        expect(response.body.env).toContain('[reason=platform_consent_missing]');
        expect(published()).toBe(snapshotBeforeResponse);
        return;
      }
      expect(response.body.env).toBeUndefined();
      if (scenario === 'stale' || scenario === 'malformed' || scenario === 'unavailable') {
        expect(response).toMatchObject({ status: 503, body: { reason: 'bytecloud_grant_unavailable' } });
        expect(await fetchIdentity('default')).toEqual(response);
        expect(requestGrant).toHaveBeenCalledTimes(2);
      } else {
        expect(scenario === 'revoked' ? [403, 404] : [403]).toContain(response.status);
      }
      expect(published()).toBe(snapshotBeforeResponse);
      if (scenario === 'unavailable') {
        now += 10_001;
        expect(await fetchIdentity('default')).toMatchObject({
          status: 200, body: { identityTurnId: turnId, env: expect.stringContaining(newer) },
        });
        expect(requestGrant).toHaveBeenCalledTimes(3);
      }
    } finally {
      releaseGrant();
      __setPlatformCredentialDepsForTest(null);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each(['concurrent overseas renewal', 'dedicated CN renewal', 'network failure', 'stale response',
    'reauth required', 'worker replaced'] as const)(
    'renews only the expired platform partition in a proven turn: %s', async scenario => {
      const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
      const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
      const { ds, turnId, attest, botConfig, dataDir } = await startProvenPlatformTurn();

      let now = Math.floor(Date.now() / 1_000) * 1_000;
      vi.spyOn(Date, 'now').mockImplementation(() => now);
      const jwt = (region: string, ttlSeconds: number) =>
        `e30.${Buffer.from(JSON.stringify({ region, exp: now / 1_000 + ttlSeconds })).toString('base64url')}.fixture`;
      const region = scenario === 'dedicated CN renewal' ? 'cn' : 'i18n';
      const oldJwt = jwt(region, 600);
      const newJwt = jwt(region, 3_600);
      const oldTx = jwt('tx', scenario === 'concurrent overseas renewal' ? 600 : 3_600);
      const newTx = jwt('tx', 3_600);
      const primaryJwt = jwt('cn', 5_400);
      const stableI18nbd = jwt('i18nbd', 3_600);
      const variable = `BYTEDCLI_USER_CLOUD_JWT_${region.toUpperCase()}`;
      const envLine = (token: string) => `BOTMUX_IDENTITY_CLOUD_JWT_${region.toUpperCase()}='${token}'`;
      let releaseGrant!: () => void;
      const grantHeld = new Promise<void>(resolve => { releaseGrant = resolve; });
      let grants = 0;
      const requestGrant = vi.fn(async (req: CredentialGrantRequest): Promise<CredentialGrantResult> => {
        const attempt = ++grants;
        const requested = req.cloudJwtRegions?.[0];
        if (attempt > 1) await grantHeld;
        if (attempt === 2 && scenario === 'network failure') return { ok: false, reason: 'network', error: 'fixture unavailable' };
        if (attempt > 1 && scenario === 'reauth required') return { ok: true, value: {
          tool: 'bytedcli', unionId: req.unionId, expiresAt: now + 3_600_000,
          cloudJwtRegionStates: { [region]: 'reauth_required' }, variables: { BYTEDCLI_USER_CLOUD_JWT: 'other-default' },
        } };
        return { ok: true, value: {
          tool: 'bytedcli', unionId: req.unionId, expiresAt: now + 3_600_000,
          cloudJwtRegions: attempt === 1 ? ['cn', 'i18n', 'i18nbd', 'tx'] : [...(req.cloudJwtRegions ?? [])],
          variables: attempt === 1
            ? { BYTEDCLI_USER_CLOUD_JWT: primaryJwt, BYTEDCLI_USER_CODE_JWT: 'original-codebase',
                BYTEDCLI_USER_CLOUD_JWT_CN: jwt('cn', 3_600), BYTEDCLI_USER_CLOUD_JWT_I18N: jwt('i18n', 3_600),
                BYTEDCLI_USER_CLOUD_JWT_I18NBD: stableI18nbd, BYTEDCLI_USER_CLOUD_JWT_TX: oldTx, [variable]: oldJwt }
            : { BYTEDCLI_USER_CLOUD_JWT: 'other-default', BYTEDCLI_USER_CODE_JWT: 'other-codebase',
                ...(requested === 'tx' ? { BYTEDCLI_USER_CLOUD_JWT_TX: newTx }
                  : { [variable]: scenario === 'stale response' ? oldJwt : newJwt }) },
        } };
      });
      __setPlatformCredentialDepsForTest({
        readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
        resolveUnionId: async () => 'on_alice', requestGrant,
      });
      const fetchIdentity = async (demand: 'cn' | 'i18n' | 'tx' | 'i18nbd' = region) => {
        const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli', region: demand }),
        });
        return { status: response.status, body: await response.json() };
      };
      const published = () => recallProvenIdentityContent(dataDir, 's-execution', turnId, 'bytedcli');
      const refreshed = { status: 200, body: { identityTurnId: turnId, env: expect.stringContaining(envLine(newJwt)) } };
      try {
        await publishTurnCliIdentity({
          botConfig, sessionDataDir: dataDir, sessionId: 's-execution', senderOpenId: 'ou_alice', turnId, storageModel: 'proven',
        });
        const initial = published();
        expect(initial).toContain(envLine(oldJwt));
        expect(await fetchIdentity()).toMatchObject({ status: 200, body: { env: initial } });
        expect(requestGrant).toHaveBeenCalledTimes(1);
        now += 600_000;
        expect(await fetchIdentity('i18nbd')).toMatchObject({ status: 200, body: { env: initial } });

        const first = fetchIdentity();
        await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(2));
        expect(requestGrant).toHaveBeenLastCalledWith(expect.objectContaining({
          unionId: 'on_alice', appId: 'cli_execution', sessionId: 's-execution', turnId, cloudJwtRegions: [region],
        }), expect.anything());
        if (scenario === 'concurrent overseas renewal') {
          const proofs = attest.mock.calls.length;
          const concurrent = fetchIdentity();
          const tx = fetchIdentity('tx');
          await vi.waitFor(() => {
            // Both callers must enter; runtime rechecks may add attestation
            // calls, while only the independent TX partition adds a grant.
            expect(attest.mock.calls.length).toBeGreaterThanOrEqual(proofs + 2);
            expect(requestGrant).toHaveBeenCalledTimes(3);
          });
          expect(requestGrant).toHaveBeenLastCalledWith(expect.objectContaining({ cloudJwtRegions: ['tx'] }), expect.anything());
          releaseGrant();
          const [firstResult, concurrentResult, txResult] = await Promise.all([first, concurrent, tx]);
          expect(firstResult).toMatchObject(refreshed);
          expect(concurrentResult).toMatchObject(refreshed);
          expect(txResult).toMatchObject({ status: 200, body: { env: expect.stringContaining(newTx) } });
          expect(published()).toContain(envLine(newJwt));
          expect(published()).toContain(newTx);
          expect(published()).not.toContain(oldTx);
          expect(requestGrant).toHaveBeenCalledTimes(3);
        } else {
          if (scenario === 'worker replaced') ds.workerGeneration++;
          releaseGrant();
          const result = await first;
          if (scenario === 'worker replaced' || scenario === 'reauth required') {
            expect(result).toMatchObject({ status: 403, body: {
              reason: scenario === 'worker replaced' ? 'lineage_unproven' : 'bytecloud_region_authorization_required',
            } });
            // The re-authorization refusal carries the generic credentials
            // page; the lineage refusal must not invent one.
            expect(result.body.authorizeUrl).toBe(
              scenario === 'reauth required' ? 'https://platform.example.test/credentials' : undefined,
            );
            expect(result.body.env).toBeUndefined();
            expect(published()).toBe(initial);
            return;
          }
          if (scenario === 'network failure' || scenario === 'stale response') {
            expect(result).toMatchObject({ status: 503, body: { reason: 'bytecloud_grant_unavailable' } });
            expect(result.body.env).toBeUndefined();
            expect(published()).toBe(initial);
            expect(await fetchIdentity()).toEqual(result);
            expect(requestGrant).toHaveBeenCalledTimes(2);
            if (scenario === 'stale response') return;
            now += 60_000;
          } else {
            expect(result).toMatchObject(refreshed);
          }
        }
        expect(await fetchIdentity()).toMatchObject(refreshed);
        expect(published()).not.toContain(oldJwt);
        expect(published()).toContain(`BYTEDCLI_USER_CLOUD_JWT='${primaryJwt}'`);
        expect(published()).toContain(stableI18nbd);
        expect(published()).toContain('original-codebase');
        expect(published()).not.toContain('other-codebase');
        expect(requestGrant).toHaveBeenCalledTimes(scenario === 'dedicated CN renewal' ? 2 : 3);
      } finally {
        releaseGrant();
        __setPlatformCredentialDepsForTest(null);
        rmSync(dataDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['Bits ByteCloud', 'bitscli', 'cloud'],
    ['Bits Codebase', 'bitscli', 'code'],
    ['Bits ByteCloud and Codebase together', 'bitscli', 'both'],
    ['Bits Codebase while ByteCloud expires', 'bitscli', 'code then cloud'],
    ['standalone Codebase', 'codebase', 'code'],
    ['standalone Codebase needing authorization', 'codebase', 'code requiring authorization'],
    ['bytedcli Codebase', 'bytedcli', 'code'],
  ] as const)('renews the expired platform JWT for %s in a proven turn', async (_label, tool, expired) => {
    const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { turnId, botConfig, dataDir } = await startProvenPlatformTurn();

    let now = Math.floor(Date.now() / 1_000) * 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const jwt = (ttlSeconds: number, claims: Record<string, string> = {}) =>
      `e30.${Buffer.from(JSON.stringify({ ...claims, exp: now / 1_000 + ttlSeconds })).toString('base64url')}.fixture`;
    const expireCloud = expired === 'cloud' || expired === 'both';
    const expireCode = expired !== 'cloud';
    const expireCloudWhileWaiting = expired === 'code then cloud';
    const requiresAuthorization = expired === 'code requiring authorization';
    const originalCloud = jwt(expireCloud ? 600 : expireCloudWhileWaiting ? 601 : 3_600, { region: 'cn' });
    const originalCode = jwt(expireCode ? 600 : 3_600);
    const newerCloud = jwt(7_200, { region: 'cn' });
    const newerCode = jwt(7_200);
    const originalTx = jwt(3_600, { region: 'tx' });
    const grant = (request: CredentialGrantRequest, cloud: string, code: string, tx?: string): CredentialGrantResult => ({
      ok: true, value: { tool: 'bytedcli', unionId: request.unionId, expiresAt: now + 3_600_000, variables: {
        BYTEDCLI_USER_CLOUD_JWT: cloud, BYTEDCLI_USER_CODE_JWT: code, ...(tx ? { BYTEDCLI_USER_CLOUD_JWT_TX: tx } : {}),
      } },
    });
    let releaseGrant!: () => void;
    const grantHeld = new Promise<void>(resolve => { releaseGrant = resolve; });
    const requestGrant = vi.fn(async (req: CredentialGrantRequest): Promise<CredentialGrantResult> => {
      if (expireCloudWhileWaiting) await grantHeld;
      if (requiresAuthorization) return { ok: false, reason: 'not_authorized', error: 'fixture requires authorization' };
      return grant(req, newerCloud, newerCode);
    })
      .mockImplementationOnce(async (req: CredentialGrantRequest) => grant(req, originalCloud, originalCode, originalTx));
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice', requestGrant,
    });
    const envFor = (demand: 'bitscli' | 'codebase' | 'bytedcli') => recallProvenIdentityContent(dataDir, 's-execution', turnId, demand);
    const fetchIdentity = async () => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool, ...(tool === 'bytedcli' ? { codebase: true } : {}) }),
      });
      return { status: response.status, body: await response.json() };
    };
    try {
      await publishTurnCliIdentity({
        botConfig, sessionDataDir: dataDir, sessionId: 's-execution', senderOpenId: 'ou_alice', turnId, storageModel: 'proven',
      });
      const selectedKey = expireCloud ? 'AIME_USER_CLOUD_JWT'
        : tool === 'bytedcli' ? 'BYTEDCLI_USER_CODE_JWT' : 'CODEBASE_CLI_USER_JWT';
      const selectedOriginal = expireCloud ? originalCloud : originalCode;
      const selectedNewer = expireCloud ? newerCloud : newerCode;
      expect(await fetchIdentity()).toMatchObject({ status: 200, body: {
        identityTurnId: turnId, env: expect.stringContaining(`${selectedKey}='${selectedOriginal}'`),
      } });
      expect(requestGrant).toHaveBeenCalledTimes(1);
      now += 600_000;

      if (expireCloudWhileWaiting) {
        const pending = fetchIdentity();
        await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(2));
        now += 1_000;
        releaseGrant();
        const result = await pending;
        expect(result).toMatchObject({ status: 503, body: { reason: 'bytecloud_grant_unavailable' } });
        expect(result.body.env).toBeUndefined();
        expect(envFor('codebase')).toContain(`CODEBASE_CLI_USER_JWT='${newerCode}'`);
        const retry = await fetchIdentity();
        expect(retry.status).toBe(200);
        expect(retry.body.env.split('\n')).toEqual(expect.arrayContaining([
          `CLOUD_JWT='${newerCloud}'`, `CODEBASE_CLI_USER_JWT='${newerCode}'`,
        ]));
        expect(requestGrant).toHaveBeenCalledTimes(3);
        return;
      }
      const response = await fetchIdentity();
      if (requiresAuthorization) {
        expect(response).toMatchObject({ status: 403, body: { reason: 'codebase_grant_authorization_required' } });
        expect(response.body.authorizeUrl).toBe('https://platform.example.test/credentials');
        expect(response.body.env).toBeUndefined();
        expect(envFor('codebase')).toContain(`CODEBASE_CLI_USER_JWT='${originalCode}'`);
        expect(await fetchIdentity()).toEqual(response);
        expect(requestGrant).toHaveBeenCalledTimes(2);
        return;
      }
      expect(response).toMatchObject({ status: 200, body: { identityTurnId: turnId, env: envFor(tool) } });
      expect(response.body.env).toContain(`${selectedKey}='${selectedNewer}'`);
      expect(response.body.env).not.toContain(selectedOriginal);
      expect(envFor('bytedcli')).toContain(originalTx);
      expect(envFor('bytedcli')).not.toContain(expireCloud ? originalCloud : newerCloud);
      expect(envFor('bytedcli')).not.toContain(expireCode ? originalCode : newerCode);
      const expectedCloud = expireCloud ? newerCloud : originalCloud;
      const expectedCode = expireCode ? newerCode : originalCode;
      expect(envFor('bytedcli')).toContain(`BYTEDCLI_USER_CLOUD_JWT='${expectedCloud}'`);
      expect(envFor('bytedcli')).toContain(`BYTEDCLI_USER_CODE_JWT='${expectedCode}'`);
      expect(envFor('bitscli')?.split('\n')).toEqual(expect.arrayContaining([
        `AIME_USER_CLOUD_JWT='${expectedCloud}'`, `CLOUD_JWT='${expectedCloud}'`,
        `BYTEDCLI_USER_CLOUD_JWT='${expectedCloud}'`, `CODEBASE_CLI_USER_JWT='${expectedCode}'`,
      ]));
      expect(envFor('codebase')).toContain(`CODEBASE_CLI_USER_JWT='${expectedCode}'`);
      expect(await fetchIdentity()).toEqual(response);
      expect(requestGrant).toHaveBeenCalledTimes(2);
    } finally {
      releaseGrant();
      __setPlatformCredentialDepsForTest(null);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each([
    { label: 'Codebase JWT', credential: 'codebase', hasExp: true, missing: false },
    { label: 'regional JWT', credential: 'i18n', hasExp: true, missing: false },
    { label: 'missing regional JWT', credential: 'i18n', hasExp: true, missing: true },
    { label: 'Codebase JWT without exp', credential: 'codebase', hasExp: false, missing: false },
    { label: 'default JWT without exp', credential: 'default', hasExp: false, missing: false },
  ] as const)('renews the $label when the platform grant expires first', async ({ credential, hasExp, missing }) => {
    const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { turnId, botConfig, dataDir } = await startProvenPlatformTurn();
    let now = Math.floor(Date.now() / 1_000) * 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const jwt = (marker: string, ttlSeconds?: number, region?: string) => `e30.${Buffer.from(JSON.stringify({
      marker, ...(region ? { region } : {}), ...(ttlSeconds === undefined ? {} : { exp: now / 1_000 + ttlSeconds }),
    })).toString('base64url')}.fixture`;
    const oldDefault = jwt('old-default', credential === 'default' && !hasExp ? undefined : 3_600, 'cn');
    const oldCode = jwt('old-code', credential === 'codebase' && !hasExp ? undefined : 3_600);
    const oldRegional = jwt('old-regional', 3_600, 'i18n');
    const newDefault = jwt('new-default', credential === 'default' && !hasExp ? undefined : 7_200, 'cn');
    const newCode = jwt('new-code', credential === 'codebase' && !hasExp ? undefined : 7_200);
    const newRegional = jwt('new-regional', 7_200, 'i18n');
    const requestGrant = vi.fn(async (req: CredentialGrantRequest): Promise<CredentialGrantResult> => ({
      ok: true, value: { tool: 'bytedcli', unionId: req.unionId, expiresAt: now + 3_600_000,
        cloudJwtRegions: ['i18n'], variables: {
          BYTEDCLI_USER_CLOUD_JWT: newDefault, BYTEDCLI_USER_CODE_JWT: newCode,
          BYTEDCLI_USER_CLOUD_JWT_I18N: newRegional,
        } },
    })).mockImplementationOnce(async (req: CredentialGrantRequest): Promise<CredentialGrantResult> => ({
      ok: true, value: { tool: 'bytedcli', unionId: req.unionId, expiresAt: now + 600_000,
        cloudJwtRegions: ['i18n'], variables: {
          BYTEDCLI_USER_CLOUD_JWT: oldDefault, BYTEDCLI_USER_CODE_JWT: oldCode,
          ...(missing ? {} : { BYTEDCLI_USER_CLOUD_JWT_I18N: oldRegional }),
        } },
    }));
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice', requestGrant,
    });
    try {
      await publishTurnCliIdentity({ botConfig, sessionDataDir: dataDir, sessionId: 's-execution',
        senderOpenId: 'ou_alice', turnId, storageModel: 'proven' });
      now += 600_000;
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli',
          ...(credential === 'codebase' ? { codebase: true } : { region: credential }) }),
      });
      expect(response.status).toBe(200);
      const body = await response.json() as { env: string };
      const variable = credential === 'default' ? 'BYTEDCLI_USER_CLOUD_JWT'
        : credential === 'codebase' ? 'BYTEDCLI_USER_CODE_JWT' : 'BOTMUX_IDENTITY_CLOUD_JWT_I18N';
      const oldJwt = credential === 'default' ? oldDefault : credential === 'codebase' ? oldCode : oldRegional;
      const newJwt = credential === 'default' ? newDefault : credential === 'codebase' ? newCode : newRegional;
      expect(body.env).toContain(`${variable}='${newJwt}'`);
      expect(body.env).not.toContain(oldJwt);
      expect(requestGrant).toHaveBeenCalledTimes(2);
      expect(requestGrant.mock.calls[1]?.[0]).toMatchObject({
        cloudJwtRegions: credential === 'i18n' ? ['i18n'] : [],
      });
      if (missing) {
        const cached = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli', region: credential }),
        });
        expect(cached.status).toBe(200);
        expect(requestGrant).toHaveBeenCalledTimes(2);
      }
    } finally {
      __setPlatformCredentialDepsForTest(null);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('does not extend the default grant deadline when only Codebase renews', async () => {
    const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { turnId, botConfig, dataDir } = await startProvenPlatformTurn();
    let now = Math.floor(Date.now() / 1_000) * 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const jwt = (marker: string, region?: string) => `e30.${Buffer.from(JSON.stringify({
      marker, ...(region ? { region } : {}), exp: now / 1_000 + 7_200,
    })).toString('base64url')}.fixture`;
    const oldDefault = jwt('old-default', 'cn');
    const ignoredDefault = jwt('ignored-default', 'cn');
    const newDefault = jwt('new-default', 'cn');
    const oldCode = jwt('old-code');
    const newCode = jwt('new-code');
    let calls = 0;
    const requestGrant = vi.fn(async (req: CredentialGrantRequest): Promise<CredentialGrantResult> => {
      calls++;
      const initial = calls === 1;
      const codebaseOnly = calls === 2;
      return { ok: true, value: { tool: 'bytedcli', unionId: req.unionId,
        expiresAt: initial ? now + 600_000 : now + 3_600_000,
        variables: {
          BYTEDCLI_USER_CLOUD_JWT: initial ? oldDefault : codebaseOnly ? ignoredDefault : newDefault,
          BYTEDCLI_USER_CODE_JWT: initial ? oldCode : newCode,
        } } };
    });
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice', requestGrant,
    });
    const fetchIdentity = async (body: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', ...body }),
      });
      return { status: response.status, body: await response.json() as { env?: string } };
    };
    try {
      await publishTurnCliIdentity({ botConfig, sessionDataDir: dataDir, sessionId: 's-execution',
        senderOpenId: 'ou_alice', turnId, storageModel: 'proven' });
      now += 600_000;
      const codebase = await fetchIdentity({ tool: 'bytedcli', codebase: true });
      expect(codebase.status).toBe(200);
      expect(codebase.body.env).toContain(`BYTEDCLI_USER_CODE_JWT='${newCode}'`);
      const afterCodebase = recallProvenIdentityContent(dataDir, 's-execution', turnId, 'bytedcli');
      expect(afterCodebase).toContain(`BYTEDCLI_USER_CLOUD_JWT='${oldDefault}'`);
      expect(afterCodebase).not.toContain(ignoredDefault);

      const bits = await fetchIdentity({ tool: 'bitscli' });
      expect(bits.status).toBe(200);
      expect(bits.body.env).toContain(`CLOUD_JWT='${newDefault}'`);
      expect(bits.body.env).toContain(`CODEBASE_CLI_USER_JWT='${newCode}'`);
      expect(bits.body.env).not.toContain(oldDefault);
      expect(requestGrant).toHaveBeenCalledTimes(3);
    } finally {
      __setPlatformCredentialDepsForTest(null);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('blocks Bits when the default grant expires during Codebase renewal, even without a JWT exp', async () => {
    const { publishTurnCliIdentity } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { turnId, botConfig, dataDir } = await startProvenPlatformTurn();
    let now = Math.floor(Date.now() / 1_000) * 1_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const jwt = (marker: string, ttlSeconds?: number, region?: string) => `e30.${Buffer.from(JSON.stringify({
      marker, ...(region ? { region } : {}), ...(ttlSeconds === undefined ? {} : { exp: now / 1_000 + ttlSeconds }),
    })).toString('base64url')}.fixture`;
    const oldDefault = jwt('old-default', undefined, 'cn');
    const newDefault = jwt('new-default', undefined, 'cn');
    const oldCode = jwt('old-code', 600);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const requestGrant = vi.fn(async (req: CredentialGrantRequest): Promise<CredentialGrantResult> => {
      calls++;
      if (calls === 1) return { ok: true, value: { tool: 'bytedcli', unionId: req.unionId,
        expiresAt: now + 601_000, variables: {
          BYTEDCLI_USER_CLOUD_JWT: oldDefault, BYTEDCLI_USER_CODE_JWT: oldCode,
        } } };
      if (calls === 2) await held;
      return { ok: true, value: { tool: 'bytedcli', unionId: req.unionId, expiresAt: now + 3_600_000,
        variables: {
          BYTEDCLI_USER_CLOUD_JWT: newDefault, BYTEDCLI_USER_CODE_JWT: jwt('new-code', 7_200),
        } } };
    });
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice', requestGrant,
    });
    const fetchBits = async () => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool: 'bitscli' }),
      });
      return { status: response.status, body: await response.json() as { env?: string } };
    };
    try {
      await publishTurnCliIdentity({ botConfig, sessionDataDir: dataDir, sessionId: 's-execution',
        senderOpenId: 'ou_alice', turnId, storageModel: 'proven' });
      now += 600_000;
      const pending = fetchBits();
      await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(2));
      now += 1_000;
      release();
      const blocked = await pending;
      expect(blocked.status).toBe(503);
      expect(blocked.body.env).toBeUndefined();
      expect(await fetchBits()).toMatchObject({ status: 200, body: {
        env: expect.stringContaining(`CLOUD_JWT='${newDefault}'`),
      } });
      expect(requestGrant).toHaveBeenCalledTimes(3);
    } finally {
      release();
      __setPlatformCredentialDepsForTest(null);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a requester who authorizes mid-turn gets the grant on a later fetch of the same turn (#3312)', async () => {
    const { publishTurnCliIdentity, __resetTransientRefusalsForTest, NOT_AUTHORIZED_RETRY_INTERVAL_MS } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    const policy = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' });
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty', triggerUserAuth: policy,
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-identity-not-authorized-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    let authorized = false;
    let calls = 0;
    __resetTransientRefusalsForTest();
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice',
      requestGrant: async () => {
        calls++;
        return authorized
          ? { ok: true, value: { tool: 'bytedcli', unionId: 'on_alice', expiresAt: Date.now() + 3_600_000,
            variables: { BYTEDCLI_USER_CLOUD_JWT: 'jwt-after-authorizing' } } }
          : { ok: false, reason: 'not_authorized', error: 'credential_not_found', authorizeUrl: 'https://platform.example.test/credentials' };
      },
    });
    const fetchIdentity = async () => {
      const response = await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli' }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { env: string }).env;
    };
    try {
      await publishTurnCliIdentity({
        botConfig: { larkAppId: 'cli_execution', larkAppSecret: 's', brand: 'feishu', triggerUserAuth: policy } as any,
        sessionDataDir: dataDir, sessionId: 's-execution', senderOpenId: 'ou_alice',
        turnId: 'trigger-current', storageModel: 'proven',
      });
      // The turn starts refused, and its next call right away is not a new platform request.
      expect(await fetchIdentity()).toContain("BOTMUX_IDENTITY_MODE='denied'");
      expect(calls).toBe(1);
      // They authorize on the platform; once the spacing has passed, the same turn picks the grant up.
      authorized = true;
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + NOT_AUTHORIZED_RETRY_INTERVAL_MS + 1_000);
      expect(await fetchIdentity()).toContain("BYTEDCLI_USER_CLOUD_JWT='jwt-after-authorizing'");
      expect(calls).toBe(2);
    } finally {
      __setPlatformCredentialDepsForTest(null);
      __resetTransientRefusalsForTest();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('re-reads the live bot policy after the platform answers: a mid-flight switch to local is not written', async () => {
    const { publishTurnCliIdentity, __resetTransientRefusalsForTest } = await import('../src/core/turn-cli-identity.js');
    const { __setPlatformCredentialDepsForTest } = await import('../src/core/platform-credential-source.js');
    const { parseTriggerUserAuthConfig } = await import('../src/services/trigger-user-auth.js');
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    const platformPolicy = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'platform' });
    const localPolicy = parseTriggerUserAuthConfig({ enabled: true, tools: ['bytedcli'], credentialSource: 'local' });
    // The registry returns a NEW config object per call, exactly like
    // bot-registry.ts's `bots.set(appId, { config: cfg, … })` on a Dashboard edit.
    let live: any = platformPolicy;
    const getBot = vi.spyOn(await import('../src/bot-registry.js'), 'getBot');
    getBot.mockImplementation(() => ({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty', triggerUserAuth: live,
    } }) as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-identity-transient-inflight-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    let release!: (v: unknown) => void;
    let calls = 0;
    __resetTransientRefusalsForTest();
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_alice',
      requestGrant: () => {
        calls++;
        if (calls === 1) return Promise.resolve({ ok: false, reason: 'network', error: '连接超时（5000ms）' } as any);
        return new Promise(r => { release = r; }) as any;   // the re-ask, held open
      },
    });
    try {
      await publishTurnCliIdentity({
        botConfig: { larkAppId: 'cli_execution', larkAppSecret: 's', brand: 'feishu', triggerUserAuth: platformPolicy } as any,
        sessionDataDir: dataDir, sessionId: 's-execution', senderOpenId: 'ou_alice',
        turnId: 'trigger-current', storageModel: 'proven',
      });
      expect(calls).toBe(1);
      const pending = fetch(`http://127.0.0.1:${ipc.port}/api/current-execution-identity`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli' }),
      });
      await vi.waitFor(() => expect(calls).toBe(2));
      live = localPolicy;              // operator switches the bot while the re-ask is in flight
      release({ ok: true, value: { tool: 'bytedcli', unionId: 'on_alice', expiresAt: Date.now() + 3_600_000,
        variables: { BYTEDCLI_USER_CLOUD_JWT: 'jwt-should-not-land' } } });
      const response = await pending;
      expect(response.status).toBe(200);
      const env = ((await response.json()) as { env: string }).env;
      expect(env).toContain("BOTMUX_IDENTITY_MODE='denied'");
      expect(env).not.toContain('jwt-should-not-land');
    } finally {
      __setPlatformCredentialDepsForTest(null);
      __resetTransientRefusalsForTest();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('refuses identity content for a session on the single model', async () => {
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    // adoptMode forces single even on Linux
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
    } } as any);
    ds.session.adoptedFrom = 'tmux-session-1';
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const response = await fetch(`http://127.0.0.1:${ipc.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli' }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'current_execution_unverified', reason: 'identity_decision_conflict' });
  });

  it.each([
    ['no identity decision ever reached the daemon', (ds: any) => { delete ds.reportedIdentityModel; }, 'identity_decision_missing'],
    ['the worker reported the single model', (ds: any) => { ds.reportedIdentityModel.model = 'single'; }, 'identity_model_single'],
    ['the caller is not in the live turn', (ds: any) => { ds.localProcessAttestation.cliProcStart = 'stale'; }, 'lineage_unproven'],
    // An unproven caller learns only that it is not proven, never the model.
    ['an unproven caller asks about a session that has no decision', (ds: any) => {
      ds.localProcessAttestation.cliProcStart = 'stale'; delete ds.reportedIdentityModel; }, 'lineage_unproven'],
    ['an unproven caller asks about a single-model session', (ds: any) => {
      ds.localProcessAttestation.cliProcStart = 'stale'; ds.reportedIdentityModel.model = 'single'; }, 'lineage_unproven'],
  ])('names the refused step when %s', async (_label, mutate, reason) => {
    const ds = session(); mutate(ds);
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const response = await fetch(`http://127.0.0.1:${ipc.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-execution', tool: 'bytedcli' }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ schema: 'botmux.current-execution-identity.v1', status: 'blocked',
      error: 'current_execution_unverified', reason });
  });

  it('logs each kind of refusal once a minute per live session, and nothing a caller chose', async () => {
    const { logger } = await import('../src/utils/logger.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const ds = session(); delete ds.reportedIdentityModel;
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const refuse = async (sessionId: string) => (await fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, tool: 'bytedcli' }),
    })).status;
    const refusals = () => warn.mock.calls.map(([line]) => String(line)).filter(line => line.includes('refused bytedcli identity'));
    // Clear of any refusal another case in this file logged (the limiter is daemon-wide state).
    const start = Date.now() + 3_600_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    for (let i = 0; i < 3; i++) expect(await refuse('s-execution')).toBe(403);
    expect(refusals()).toEqual([expect.stringMatching(/for s-execut: identity_decision_missing$/)]);
    // Sessions the daemon does not know share one key, and their ids never reach the log.
    for (let i = 0; i < 5; i++) expect(await refuse(`forged-${i}\nFORGED LOG LINE`)).toBe(403);
    expect(refusals()).toHaveLength(2);
    expect(refusals()[1]).toMatch(/for an unknown session: lineage_unproven/);
    expect(refusals().join('\n')).not.toContain('FORGED');
    // The live session's own limit was not reset by them; it reopens after a minute.
    expect(await refuse('s-execution')).toBe(403);
    expect(refusals()).toHaveLength(2);
    clock.mockReturnValue(start + 61_000);
    expect(await refuse('s-execution')).toBe(403);
    expect(refusals()).toHaveLength(3);
  });

  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')('the wrapper runner tells a proven caller which step refused, and prints no identity', async () => {
    const ds = session(); delete ds.reportedIdentityModel;
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: 'cli_execution', larkToolBinding: true, backendType: 'pty',
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-identity-refusal-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    writeSessionIdentity(dataDir, 's-execution', {
      tool: 'bytedcli', cloudJwt: 'jwt-must-not-leak', turnId: 'trigger-current', openId: 'ou-original',
    }, 'proven');
    const run = () => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawnTsScript('src/cli-identity-runner.ts', [
        '--data-dir', dataDir, '--session-id', 's-execution', '--app-id', 'cli_execution',
        '--ipc-port', String(ipc!.port), '--tool', 'bytedcli',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout!.on('data', data => { stdout += data; }); child.stderr!.on('data', data => { stderr += data; });
      child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr }));
    });
    try {
      const result = await run();
      expect(result.code).toBe(77);
      expect(result.stdout).toBe('');
      const lines = result.stderr.trim().split('\n');
      expect(lines[0]).toBe('botmux: current_execution_unverified [reason=identity_decision_missing]');
      // A cause and a next step follow, naming the tool; never the identity.
      expect(lines).toHaveLength(3);
      expect(lines[1]).toContain('bytedcli');
      expect(result.stderr).not.toContain('jwt-must-not-leak');
      // Once the decision is known, the same caller is served its identity.
      ds.reportedIdentityModel = session().reportedIdentityModel;
      const served = await run();
      expect(served.code, served.stderr).toBe(0);
      expect(served.stdout).toBe(recallProvenIdentityContent(dataDir, 's-execution', 'trigger-current', 'bytedcli'));
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  it.skipIf(process.platform !== 'darwin')('serves the new Darwin turn through the installed wrapper and refuses an old shell', async () => {
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === ds.session.sessionId ? ds : undefined);
    vi.spyOn(await import('../src/bot-registry.js'), 'getBot').mockReturnValue({ config: {
      larkAppId: ds.larkAppId, larkToolBinding: true, backendType: 'pty',
    } } as any);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-darwin-credential-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    const fakeBin = join(dataDir, 'bin');
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, 'bytedcli'), '#!/bin/sh\nprintf "%s\\n" "$BYTEDCLI_USER_CLOUD_JWT"\n', { mode: 0o755 });
    const publish = (turnId: string, user: string, model: 'single' | 'proven') => writeSessionIdentity(dataDir, ds.session.sessionId, {
      tool: 'bytedcli', cloudJwt: `test-jwt-${user}`, turnId, openId: user,
    }, model);
    const wrapper = join(sessionIdentityBinDir(dataDir, ds.session.sessionId), 'bytedcli');
    const invoke = (file: string) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(file, ['userinfo'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '', stderr = '';
      child.stdout.on('data', data => { stdout += data; });
      child.stderr.on('data', data => { stderr += data; });
      child.once('error', reject);
      child.once('close', code => resolve({ code, stdout, stderr }));
    });
    // Keep this real process alive across the new turn. The tool it starts
    // after the transition has a new PID, but descends from this old shell.
    const oldShell = spawn('/bin/sh', ['-c', 'printf "ready\\n"; read -r run; exec "$1" userinfo', 'old-shell', wrapper],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    let oldStdout = '', oldStderr = '';
    oldShell.stderr.on('data', data => { oldStderr += data; });
    const oldExit = once(oldShell, 'close');
    try {
      expect(String((await once(oldShell.stdout, 'data'))[0]).trim()).toBe('ready');
      oldShell.stdout.on('data', data => { oldStdout += data; });
      const oldBirth = readAttestedProcessStartIdentity(oldShell.pid!);
      expect(oldBirth).toBeTruthy();
      publish('om_turn_a', 'ou_alice', 'single');
      expect(existsSync(sessionIdentityPath(dataDir, ds.session.sessionId, 'bytedcli'))).toBe(true);

      const installerPath = join(dataDir, 'install-wrapper.mts');
      writeFileSync(installerPath, `
        import { prepareTriggerUserCliEnv } from ${JSON.stringify(new URL('../src/core/cli-identity.ts', import.meta.url).href)};
        import { resolveIdentityStorageModel } from ${JSON.stringify(new URL('../src/core/lark-tool-binding.ts', import.meta.url).href)};
        const model = resolveIdentityStorageModel({ platform: process.platform, backendType: 'pty',
          binding: true, sandboxEngaged: false, loopbackShared: true });
        prepareTriggerUserCliEnv({ PATH: ${JSON.stringify(`${fakeBin}:/usr/bin:/bin`)} },
          ${JSON.stringify(dataDir)}, ${JSON.stringify(ds.session.sessionId)}, { enabled: true, tools: ['bytedcli'] },
          console.error, model, { appId: ${JSON.stringify(ds.larkAppId)}, ipcPort: ${ipc.port} });
      `);
      const installer = spawnTsScript(installerPath, [], { stdio: ['ignore', 'ignore', 'pipe'] });
      let installLog = '';
      installer.stderr!.on('data', data => { installLog += data; });
      expect((await once(installer, 'close'))[0], installLog).toBe(0);
      expect(existsSync(wrapper), installLog).toBe(true);
      expect(existsSync(sessionIdentityPath(dataDir, ds.session.sessionId, 'bytedcli'))).toBe(false);

      ds.managedTurnOrigin = { ...ds.managedTurnOrigin, turnId: 'om_turn_b', callerOpenId: 'ou_bob',
        preexistingProcessIdentities: [...ds.managedTurnOrigin.preexistingProcessIdentities, `${oldShell.pid}:${oldBirth}`] };
      publish('om_turn_b', 'ou_bob', 'proven');
      const current = await invoke(wrapper);
      expect(current.code, current.stderr).toBe(0);
      expect(current.stdout.trim()).toBe('test-jwt-ou_bob');

      oldShell.stdin.end('run\n');
      expect((await oldExit)[0]).toBe(77);
      expect(oldStderr).toContain('current_execution_unverified');
      expect(oldStdout).toBe('');

      ds.workerGeneration++;
      const stale = await invoke(wrapper);
      expect(stale.code).toBe(77);
      expect(stale.stdout).toBe('');
    } finally {
      if (oldShell.exitCode === null && oldShell.signalCode === null) oldShell.kill();
      await oldExit;
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('does not let a valid host HMAC bypass current process attestation', async () => {
    const secret = 'current-execution-test-secret'; setIpcAuthSecret(secret);
    const ds = session(); ds.localProcessAttestation.cliProcStart = 'stale';
    vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const response = await fetchDaemonIpc(ipc.port, '/api/current-execution', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 's-execution' }),
    }, secret);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ status: 'blocked', error: 'current_execution_unverified' });
  });

  it.skipIf(process.platform !== 'linux')(
    'routes a real spawned CLI through its wrapper ancestor to the mock daemon',
    async () => {
      const ds = session();
      vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
      ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const result = await cliViaAncestor();
      expect(result.code, result.stderr).toBe(0);
      // toEqual over the full key set: a foreign daemon hijacking the route
      // cannot answer with the mock-only turn/generation/session tuple.
      expect(JSON.parse(result.stdout)).toEqual(mockDocument);
    }, 30000,
  );

  it.skipIf(process.platform !== 'linux')(
    'ignores the spawned CLI own environment when a complete ancestor context exists',
    async () => {
      const ds = session();
      vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
      ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const result = await cliViaAncestor({ poisonOwnEnv: true });
      expect(result.code, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(mockDocument);
    }, 30000,
  );

  it.skipIf(process.platform !== 'linux')(
    'rejects the spawned CLI own environment when its ancestor routes another session',
    async () => {
      const ds = session();
      vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
      ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const rejected = await cliViaAncestor({ foreignAncestor: true });
      expect(rejected.code).toBe(2);
      expect(JSON.parse(rejected.stdout)).toEqual({ schema: 'botmux.current-execution.v1',
        status: 'blocked', error: 'current_execution_unverified' });
    }, 30000,
  );

  it.skipIf(process.platform !== 'linux')('derives a machine execution from the real socket peer, ignoring forged tuple fields', async () => {
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const before = JSON.stringify(ds);
    const response = await request({ sessionId: 's-execution', turnId: 'forged', dispatchAttempt: 999, capability: 'forged' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ schema: 'botmux.current-execution.v1', status: 'verified',
      larkAppId: 'cli_execution', sessionId: 's-execution', chatId: 'oc_execution',
      turnId: 'trigger-current', workerGeneration: 7, dispatchAttempt: 3 });
    expect(JSON.stringify(ds)).toBe(before);
    expect((await request({ sessionId: 'another-session' })).status).toBe(403);
    ds.workerGeneration++;
    expect((await request({ sessionId: 's-execution' })).status).toBe(403);
  });

  it.skipIf(process.platform !== 'linux')('returns origin only to a caller that asks for it', async () => {
    const ds = session();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 's-execution' ? ds : undefined);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const plain = await (await request({ sessionId: 's-execution' })).json();
    expect(plain).not.toHaveProperty('origin');
    rememberTriggerTurn('trigger-current', 'webhook');
    const asked = await (await request({ sessionId: 's-execution', fields: ['origin'] })).json();
    expect(asked).toMatchObject({ turnId: 'trigger-current', origin: 'trigger', triggerSource: 'webhook' });
    // A caller cannot pick the answer: forged origin fields in the request are ignored.
    const forged = await (await request({
      sessionId: 's-execution', fields: ['origin'], origin: 'im', scheduleTaskId: 'abcdef12',
    })).json();
    expect(forged).toEqual(asked);
  });

  it('rejects invalid and oversized bodies before using session state', async () => {
    const lookup = vi.spyOn(workerPool, 'findActiveBySessionId');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    for (const body of [null, [], {}, { sessionId: 3 }]) expect((await request(body)).status).toBe(400);
    expect((await request({ sessionId: 'x'.repeat(1200) })).status).toBe(413);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects an unsupported or inapplicable region on the identity route before session work', async () => {
    const lookup = vi.spyOn(workerPool, 'findActiveBySessionId');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const postIdentity = (body: unknown) => fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution-identity`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    for (const body of [
      { sessionId: 's-execution', tool: 'bytedcli', region: 'boe' },
      { sessionId: 's-execution', tool: 'bytedcli', region: 'bogus' },
      { sessionId: 's-execution', tool: 'bytedcli', region: 42 },
      { sessionId: 's-execution', tool: 'lark-cli', region: 'i18n' },
    ]) expect((await postIdentity(body)).status).toBe(400);
    expect(lookup).not.toHaveBeenCalled();
  });
});

it.skipIf(process.platform !== 'linux')('proves execution through a signed relay and rejects a stale turn and forged process', async () => {
 const ds=session();ds.protectedLoopbackProxyAttestation={secret:'ab'.repeat(32),workerGeneration:7};
 vi.spyOn(workerPool,'findActiveBySessionId').mockImplementation(id=>id==='s-execution'?ds:undefined);
 vi.spyOn(await import('../src/bot-registry.js'),'getBot').mockReturnValue({config:{larkAppId:'cli_execution',backendType:'pty'}} as any);
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true});
 const value={sessionId:'s-execution'};const raw=JSON.stringify(value);
 const signed=(pid=process.pid)=>createProtectedLoopbackProxyAttestation('ab'.repeat(32),{sessionId:'s-execution',serviceId:'current-execution',workerGeneration:7,turnId:'trigger-current',dispatchAttempt:3,peer:{pid,procStart:readAttestedProcessStartIdentity(process.pid)!},method:'POST',path:'/api/current-execution',headers:{'content-type':'application/json'},body:Buffer.from(raw)});
 const call=(token:string)=>fetch(`http://127.0.0.1:${ipc!.port}/api/current-execution`,{method:'POST',headers:{'content-type':'application/json',[PROTECTED_LOOPBACK_ATTESTATION_HEADER]:token},body:raw});
 expect((await (await call(signed())).json()).status).toBe('verified');
 expect((await (await call(signed(999999))).json()).status).toBe('blocked');
 const old=signed();ds.managedTurnOrigin.turnId='new-turn';
 expect((await (await call(old)).json()).status).toBe('blocked');
});
it.skipIf(process.platform !== 'linux')('proves only validated local headless execution without inventing a human actor', async () => {
 const ds=session();const id='hl_11111111-1111-4111-8111-111111111111';
 ds.chatId='headless_'+id;ds.session.headless={id,source:'cli',createdAt:new Date().toISOString()};
 vi.spyOn(workerPool,'findActiveBySessionId').mockImplementation(id=>id==='s-execution'?ds:undefined);
 vi.spyOn(await import('../src/bot-registry.js'),'getBot').mockReturnValue({config:{larkAppId:'cli_execution',backendType:'pty'}} as any);
 ipc=await startIpcServer({port:0,host:'127.0.0.1',authRequired:true});
 expect((await (await request({sessionId:'s-execution'})).json()).status).toBe('verified');
 ds.session.headless.source='forged';
 expect((await (await request({sessionId:'s-execution'})).json()).status).toBe('blocked');
});
