// test/dashboard-ipc.test.ts
// Must stay the first import: this file writes bot homes, queues and session
// stores under SESSION_DATA_DIR and CLI state under homedir(), so refuse to run
// outside the test fence instead of touching live botmux data (see the helper).
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { codexRpcEligible } from '../src/codex-rpc-lifecycle.js';
import { larkUserNative } from '../src/services/trigger-user-auth.js';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { validateCodexServiceTier } from '../src/services/codex-service-tier-catalog.js';
import { WEBHOOK_WORKING_DIR_HEADER } from '../src/services/trigger-types.js';

vi.mock('../src/services/codex-service-tier-catalog.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/codex-service-tier-catalog.js')>(),
  validateCodexServiceTier: vi.fn(async () => ({ ok: true })),
  // No live model catalogue: reasoning levels fall back to the static table.
  loadCodexServiceTierCatalog: vi.fn(async () => null),
}));
import type { ChildProcess } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { promises as fsp, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ipcRoute, startIpcServer, setLarkAppId, setIpcAuthSecret, setBotRenamer, setBotAvatarChanger, setBotDescriptionManager, setExactChatGrantHandler, setCrossPrincipalInterruptionDisableHandler, setDurableSessionListHandler, setDurableSessionSendHandler, armCoreOnlyReadinessGate, setCoreOnlyReady, __testOnly_resetCoreOnlyReadiness, __testOnly_resetManagedOriginRuntimeAuthState, __testOnly_setNativeSubagentRuntimeNonceStore, type IpcServerHandle,
  productionWorkflowDraftClarifier,
  __testOnly_agentSwitchBeforePreCloseVerify,
} from '../src/core/dashboard-ipc-server.js';
import { rmwBotEntry } from '../src/services/config-store.js';
import { cliAuthBind, signCliAuth } from '../src/dashboard/auth.js';
import { dashboardEventBus, type DashboardEvent } from '../src/core/dashboard-events.js';
import * as groupsStore from '../src/services/groups-store.js';
import * as runAsModule from '../src/core/run-as.js';
import { invalidateGlobalConfigCache, setGroupOwnerNoticeEnabled } from '../src/global-config.js';
import * as pinStreamingCardModeStore from '../src/services/pin-streaming-card-mode-store.js';
import * as followUpReplyChange from '../src/services/follow-up-reply-change.js';
import * as foldBackgroundUpdatesChange from '../src/services/fold-background-updates-change.js';
import * as streamingCardAutoTitleChange from '../src/services/streaming-card-auto-title-change.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { resolveScheduleModelOverride } from '../src/core/schedule-model-override.js';
import {
  ensureSchedulePreconditionRoot,
  resolveSchedulePrecondition,
  schedulePreconditionPath,
  schedulePreconditionRoot,
  schedulePreconditionTrustedFilesRoot,
} from '../src/services/schedule-precondition-store.js';
import {
  appendScheduleRunLog,
  scheduleRunLogDirectory,
} from '../src/services/schedule-run-log-store.js';

// Per-bot schedule stores: the daemon binds the store to its own bot before
// serving IPC; the schedule endpoints under test assume that binding exists.
scheduleStore.setScheduleScope('cli_ipc_test_bot001');
import * as larkClient from '../src/im/lark/client.js';
import * as oncallStore from '../src/services/oncall-store.js';
import { initSessionGroups, registerSessionGroup } from '../src/services/session-groups-store.js';
import * as sessionStore from '../src/services/session-store.js';
import type { Session } from '../src/types.js';
import { sessionContractStore } from '../src/services/session-contract-store.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import { admitDurableLarkSession, canonicalPrimarySession } from '../src/services/durable-session-primary.js';
import { registerSessionContractPrimary } from '../src/core/session-contract-primary.js';
import * as asyncTriggerStore from '../src/services/async-trigger-store.js';
import * as sandboxStore from '../src/services/sandbox-store.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as scheduler from '../src/core/scheduler.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { scheduleSupportLines } from '../src/core/schedule-followup.js';
import * as botRegistry from '../src/bot-registry.js';
import { sanitizeLocalAddressText } from '../src/im/lark/local-address-policy.js';
import { localAddressContextForBot } from '../src/im/lark/local-address-context.js';
import * as costCalculator from '../src/core/cost-calculator.js';
import { clearMessageListenerRunPreviewStore, markMessageListenerRunPreviewReplied, markMessageListenerRunPreviewCompleted, markMessageListenerRunPreviewRunning } from '../src/services/message-listener-run-preview-store.js';
import { findMessageListenerForChat } from '../src/services/message-listener.js';
import * as persistentBackend from '../src/core/persistent-backend.js';
import { __testOnly_resetBotRegistry, getBot, loadBotConfigs, parseBotConfigsFromText, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { botDefaultsPayload } from '../src/dashboard/bot-payload.js';
import { createTurnResultRuntime, setTurnResultRuntime } from '../src/core/turn-result-runtime.js';
import { TurnResultStore } from '../src/services/turn-result-store.js';
import { setDeploymentOwner } from '../src/services/deployment-identity.js';
import { sessionKey, storedSessionAnchorId } from '../src/core/types.js';
import { writeRoleComposition, writeRoleFile, writeTeamRoleFile } from '../src/core/role-resolver.js';
import {
  _allAskIds,
  _resetForTest as resetAskBrokerForTest,
  listPendingAsks,
  registerAsk,
  setCardDispatcher,
} from '../src/core/ask-broker.js';
import {
  ensureManagedOriginAttestationDirectory,
  managedOriginAttestationProofPath,
  managedOriginCapabilityPath,
  replaceManagedOriginCapabilityFile,
} from '../src/core/managed-origin-capability.js';
import { MANAGED_ORIGIN_PROOF_DOMAIN } from '../src/core/managed-origin-attestation.js';
import {
  NATIVE_SUBAGENT_RUNTIME_IPC_HEADERS,
  NATIVE_SUBAGENT_RUNTIME_RESPONSE_PROOF_TTL_MS,
  nativeSubagentRuntimeCapabilityHeaders,
  nativeSubagentRuntimeHostChallengeHeaders,
  readNativeSubagentRuntimeResponseProof,
  verifyNativeSubagentRuntimeResponse,
} from '../src/core/native-subagent-runtime-ipc-auth.js';
import {
  __testOnly_resetBotTurnMutationGates,
  withBotTurnAdmission,
} from '../src/core/bot-turn-mutation-gate.js';
import { SESSION_WAKE_DEADLINE_HEADER } from '../src/core/session-wake-deadline.js';
import { REPLY_STYLE_REQUEST_MAX_BYTES } from '../src/dashboard/reply-style.js';
import {
  REPLY_LAYOUT_TAG_MAX_CODEPOINTS,
  REPLY_RECIPE_PROMPT_MAX_CODEPOINTS,
} from '../src/im/lark/reply-card-style.js';
import { spawnTsScript } from './helpers/ts-runner.js';

if (!isInsideDir(homedir(), process.env.__TEST_DATA_DIR_FENCE)) {
  throw new Error(`refusing to run: HOME ${homedir()} is not inside the test fence`);
}

// Loopback-HMAC the write-link routes require. Inject a known secret per test
// (setIpcAuthSecret) and sign with it, so the suite doesn't depend on a real
// ~/.botmux/.dashboard-secret existing on the box.
const TEST_IPC_SECRET = 'test-ipc-secret-deadbeef';
function tokenAuthHeaders(secret = TEST_IPC_SECRET, bind?: string): Record<string, string> {
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = randomBytes(8).toString('hex');
  const sig = createHmac('sha256', secret).update(bind ? `${ts}:${nonce}:${bind}` : `${ts}:${nonce}`).digest('base64url');
  return { 'X-Botmux-Cli-Ts': ts, 'X-Botmux-Cli-Nonce': nonce, 'X-Botmux-Cli-Auth': sig };
}

function trustedHostHeaders(
  method: string,
  path: string,
  port: number,
  secret = TEST_IPC_SECRET,
): Record<string, string> {
  const auth = signCliAuth(secret, cliAuthBind(method, path, port));
  return {
    'X-Botmux-Cli-Ts': auth.ts,
    'X-Botmux-Cli-Nonce': auth.nonce,
    'X-Botmux-Cli-Auth': auth.sig,
  };
}

async function requestJson(
  port: number,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<{ status: number; bodyText: string; json: any; headers: Record<string, string | string[] | undefined> }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method: init.method ?? 'GET',
      headers: init.headers,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try { json = JSON.parse(bodyText); } catch { json = null; }
        resolve({
          status: res.statusCode ?? 0,
          bodyText,
          json,
          headers: res.headers,
        });
      });
    });
    req.once('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}

function parseSseFrame(raw: string): { type: string; body: any } | null {
  let type: string | undefined;
  let data: string | undefined;
  for (const line of raw.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) data = line.slice(5).trim();
  }
  if (!type) return null;
  let body: any;
  try { body = data ? JSON.parse(data) : undefined; } catch { body = undefined; }
  return { type, body };
}

/** Connect to an SSE endpoint and resolve with the first event matching the
 *  predicate, or null on timeout. Aborts the stream when done. */
async function readSseEvent(
  url: string,
  predicate: (e: { type: string; body: any }) => boolean,
  timeoutMs = 3000,
): Promise<{ type: string; body: any } | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.body) return null;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return null;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = parseSseFrame(buf.slice(0, idx));
        buf = buf.slice(idx + 2);
        if (frame && predicate(frame)) return frame;
      }
    }
  } catch (e) {
    if (ctrl.signal.aborted) return null;
    throw e;
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

let handle: IpcServerHandle | null = null;
const ORIGINAL_COORDINATION_MODE = process.env.BOTMUX_COORDINATION_MODE;

afterEach(async () => {
  if (handle) await handle.close();
  handle = null;
  // Reset module-level larkAppId between tests so groups endpoints don't
  // leak state across describes.
  setLarkAppId('');
  __testOnly_resetBotRegistry();
  setIpcAuthSecret(null);
  __testOnly_resetManagedOriginRuntimeAuthState();
  resetAskBrokerForTest();
  setExactChatGrantHandler(null);
  setCrossPrincipalInterruptionDisableHandler(null);
  setDurableSessionListHandler(null);
  setDurableSessionSendHandler(null);
  if (ORIGINAL_COORDINATION_MODE === undefined) delete process.env.BOTMUX_COORDINATION_MODE;
  else process.env.BOTMUX_COORDINATION_MODE = ORIGINAL_COORDINATION_MODE;
  setTurnResultRuntime(undefined);
  clearMessageListenerRunPreviewStore();
  // Restart attempts live in a module-level coordinator; never let one test's
  // in-flight attempt make a later restart of the same session id "join".
  workerPool.__testOnly_resetRestartCoordinator();
});

describe('dashboard IPC server', () => {
  it('turn result reads require host HMAC and exact bot, turn and attempt', async () => {
    const appId = 'app_result_ipc';
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', turnResults: { enabled: true } });
    setLarkAppId(appId);
    setIpcAuthSecret(TEST_IPC_SECRET);
    const runtime = createTurnResultRuntime({ store: new TurnResultStore(), enabled: () => true, eligible: () => true, owns: () => true });
    setTurnResultRuntime(runtime);
    const binding = { ref: { botId: appId, sessionId: 'sid_result', turnId: 'om_result' },
      source: { kind: 'im' as const, platform: 'lark', chatId: 'oc_result', messageId: 'om_result' }, workerGeneration: 1 };
    runtime.begin(binding);
    runtime.delivery(binding, { status: 'available', content: 'complete public result', format: 'markdown', source: 'transcript' },
      { channel: 'im', status: 'delivered', messages: [{ messageId: 'om_sent', kind: 'primary' }] });
    runtime.terminal(binding, { status: 'completed' });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    const path = '/api/sessions/sid_result/turns/om_result/result';
    const url = `http://127.0.0.1:${handle.port}${path}`;
    expect((await fetch(url)).status).toBe(401);
    const response = await fetch(url, { headers: trustedHostHeaders('GET', path, handle.port) });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'ready', result: { ref: binding.ref, output: { content: 'complete public result' } } });
    const attempt = await fetch(`${url}?dispatchAttempt=0`, { headers: trustedHostHeaders('GET', path, handle.port) });
    expect(await attempt.json()).toEqual({ status: 'not_found' });
    const invalid = await fetch(`${url}?dispatchAttempt=0&dispatchAttempt=1`, { headers: trustedHostHeaders('GET', path, handle.port) });
    expect(invalid.status).toBe(400);
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture' });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', turnResults: { enabled: true } });
    const revoked = await fetch(url, { headers: trustedHostHeaders('GET', path, handle.port) });
    expect(await revoked.json()).toEqual({ status: 'not_found' });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture' });
    const disabled = await fetch(url, { headers: trustedHostHeaders('GET', path, handle.port) });
    expect(await disabled.json()).toEqual({ status: 'unavailable', reason: 'disabled' });
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', turnResults: { enabled: true } });
    const reenabled = await fetch(url, { headers: trustedHostHeaders('GET', path, handle.port) });
    expect(await reenabled.json()).toEqual({ status: 'not_found' });
    setLarkAppId('app_other');
    const foreign = await fetch(url, { headers: trustedHostHeaders('GET', path, handle.port) });
    expect(await foreign.json()).toEqual({ status: 'not_found' });
    setTurnResultRuntime(undefined);
  });

  it('turn result access is disabled by default and withdrawing enablement discards content', async () => {
    const appId = 'app_result_disabled';
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture' });
    setLarkAppId(appId);
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = '/api/sessions/sid_result/turns/om_result/result';
    const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, { headers: trustedHostHeaders('GET', path, handle.port) });
    expect(await response.json()).toEqual({ status: 'unavailable', reason: 'disabled' });
  });
  it('turn result normalization is explicitly opt-in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'turn-result-config-'));
    const path = join(dir, 'bots.json');
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = path;
      writeFileSync(path, JSON.stringify([
        { larkAppId: 'app_on', larkAppSecret: 'fixture', turnResults: { enabled: true } },
        { larkAppId: 'app_off', larkAppSecret: 'fixture', turnResults: { enabled: false } },
        { larkAppId: 'app_invalid', larkAppSecret: 'fixture', turnResults: { enabled: 'true' } },
      ]));
      const parsed = loadBotConfigs();
      expect(parsed.map(item => item.turnResults)).toEqual([{ enabled: true }, undefined, undefined]);
    } finally {
      if (previous === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('persists an acyclic quota fallback and rejects an impending cycle atomically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-quota-fallback-'));
    const configPath = join(dir, 'bots.json');
    const source = 'cli_quotasource';
    const target = 'cli_quotatarget';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([
        { larkAppId: source, larkAppSecret: 'source-secret' },
        { larkAppId: target, larkAppSecret: 'target-secret' },
      ], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(source);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const saved = await fetch(`${base}/api/bot-quota-fallback`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, targetAppId: target, kinds: ['rate'], message: 'Take over.' }),
      });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({
        ok: true,
        quotaFallbackBot: { enabled: true, targetAppId: target, kinds: ['rate'], message: 'Take over.' },
      });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].quotaFallbackBot.targetAppId).toBe(target);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).quotaFallbackBot)
        .toMatchObject({ targetAppId: target });

      // Put target → source on disk, then remove source's edge so the current
      // generation is valid. Saving source → target would create a two-node
      // cycle and must leave the file byte-for-byte at that valid generation.
      const valid = JSON.parse(readFileSync(configPath, 'utf8'));
      delete valid[0].quotaFallbackBot;
      valid[1].quotaFallbackBot = {
        enabled: true,
        targetAppId: source,
        kinds: ['usage', 'rate'],
        message: 'Back to source.',
      };
      writeFileSync(configPath, JSON.stringify(valid, null, 2));
      const before = readFileSync(configPath, 'utf8');
      const rejected = await fetch(`${base}/api/bot-quota-fallback`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, targetAppId: target, kinds: ['usage'], message: 'Cycle.' }),
      });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({
        ok: false,
        error: 'quota_fallback_cycle',
        cycle: [source, target, source],
      });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists a quota fallback chain, hot-applies it and rejects an invalid chain', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-quota-chain-'));
    const configPath = join(dir, 'bots.json');
    const source = 'cli_quotachain';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([
        { larkAppId: source, larkAppSecret: 'source-secret', cliId: 'claude-code', model: 'claude-opus-5-5' },
      ], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(source);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-quota-fallback-chain`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      const chain = { enabled: true, kinds: ['usage', 'rate'], steps: [{ cliId: 'traex', model: 'GPT-6.1-Sol' }, { cliId: 'traex', model: 'DeepSeek-V4.1-Flash' }] };
      const saved = await put(chain);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({ ok: true, quotaFallbackChain: chain });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].quotaFallbackChain).toEqual(chain);
      expect(getBot(source).config.quotaFallbackChain).toEqual(chain);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).quotaFallbackChain).toEqual(chain);

      const quiet = { ...chain, notice: 'owner-dm' };
      const savedQuiet = await put(quiet);
      expect(await savedQuiet.json()).toEqual({ ok: true, quotaFallbackChain: quiet });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].quotaFallbackChain).toEqual(quiet);
      expect(getBot(source).config.quotaFallbackChain).toEqual(quiet);

      const before = readFileSync(configPath, 'utf8');
      const rejected = await put({ enabled: true, steps: [{ cliId: 'traex' }, { cliId: 'claude-code' }] });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ ok: false, error: 'invalid_quota_fallback_chain' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);

      const typo = await put({ ...chain, notice: 'owner_dm' });
      expect(typo.status).toBe(400);
      const typoBody = await typo.json();
      expect(typoBody).toMatchObject({ ok: false, error: 'invalid_quota_fallback_chain', reason: expect.stringMatching(/notice/) });
      // The rejected write keeps the stored config; the reason must not claim a thread fallback.
      expect(String(typoBody.reason)).not.toMatch(/using thread/);
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(getBot(source).config.quotaFallbackChain).toEqual(quiet);

      const disabled = await put({ enabled: false });
      expect(await disabled.json()).toEqual({ ok: true, quotaFallbackChain: null });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('quotaFallbackChain');
      expect(getBot(source).config.quotaFallbackChain).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes bot-scoped chat feedback and returns an effective trace', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-feedback-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'feedback-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = config.session.dataDir;
    try {
      process.env.BOTS_CONFIG = configPath;
      config.session.dataDir = dir;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', feedback: { enabled: true } }]));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = await fetch(`${base}/api/chat-feedback/chat-a`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ feedback: { enabled: false } }) });
      expect(put.status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].chatFeedbackPolicies['chat-a']).toEqual({ enabled: false });
      const preview = await (await fetch(`${base}/api/feedback-effective?chatId=chat-a`)).json();
      expect(preview).toMatchObject({ ok: true, trace: { reason: 'disabled', effective: null, layers: { chat: { enabled: false } }, sources: { enabled: 'chat' } } });
    } finally {
      if (handle) await handle.close(); handle = null;
      config.session.dataDir = prevDataDir;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('binds to 127.0.0.1 and serves /__health', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/__health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('returns 404 for unknown route', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/nope`);
    expect(res.status).toBe(404);
  });

  it('binds and serves health early but holds authenticated state routes behind readiness', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    let releaseReady!: () => void;
    const ready = new Promise<void>(resolve => { releaseReady = resolve; });
    let mutations = 0;
    const path = '/api/test-startup-readiness-mutation';
    ipcRoute('POST', path, (_req, res) => {
      mutations += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    handle = await startIpcServer({
      port: 0,
      host: '127.0.0.1',
      authRequired: true,
      ready,
    });
    const base = `http://127.0.0.1:${handle.port}`;

    const health = await fetch(`${base}/__health`);
    expect(health.status).toBe(200);
    const pending = fetch(`${base}${path}`, {
      method: 'POST',
      headers: trustedHostHeaders('POST', path, handle.port),
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(mutations).toBe(0);

    releaseReady();
    const response = await pending;
    expect(response.status).toBe(200);
    expect(mutations).toBe(1);
  });

  it('denies sandbox-like loopback reads and mutations but accepts route-bound trusted-host calls', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    let mutations = 0;
    const mutationPath = '/api/test-receiver-ipc-mutation';
    ipcRoute('POST', mutationPath, (_req, res) => {
      mutations += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const base = `http://127.0.0.1:${handle.port}`;

    const leakedRead = await fetch(`${base}/api/sessions`);
    expect(leakedRead.status).toBe(401);
    expect(mutations).toBe(0);

    const forgedMutation = await fetch(`${base}${mutationPath}`, { method: 'POST' });
    expect(forgedMutation.status).toBe(401);
    expect(mutations).toBe(0);

    const trustedRead = await fetch(`${base}/api/sessions`, {
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port),
    });
    expect(trustedRead.status).toBe(200);

    const trustedMutation = await fetch(`${base}${mutationPath}`, {
      method: 'POST',
      headers: trustedHostHeaders('POST', mutationPath, handle.port),
    });
    expect(trustedMutation.status).toBe(200);
    expect(mutations).toBe(1);

    const wrongRoute = await fetch(`${base}${mutationPath}`, {
      method: 'POST',
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port),
    });
    expect(wrongRoute.status).toBe(401);
    expect(mutations).toBe(1);

    const rotatedSecret = 'test-ipc-secret-rotated-deadbeef';
    setIpcAuthSecret(rotatedSecret);
    const staleSecret = await fetch(`${base}/api/sessions`, {
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port),
    });
    expect(staleSecret.status).toBe(401);
    const currentSecret = await fetch(`${base}/api/sessions`, {
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port, rotatedSecret),
    });
    expect(currentSecret.status).toBe(200);
  });
});

describe('POST /api/sessions/:sessionId/native-subagent-runtime', () => {
  const SESSION_ID = 'native-runtime-session';
  const OTHER_SESSION_ID = 'native-runtime-other-session';
  const SESSION_APP = 'native-runtime-owner';
  const OTHER_APP = 'native-runtime-attacker';
  const CAPABILITY = 'ab'.repeat(32);
  const OTHER_CAPABILITY = 'ef'.repeat(32);
  const POLICY_CAPABILITY = '12'.repeat(32);
  const OTHER_POLICY_CAPABILITY = '34'.repeat(32);
  const ORIGIN_CHANNEL = 'cd'.repeat(32);

  function installRuntimeSessions(sessionApp = SESSION_APP) {
    setLarkAppId(sessionApp);
    const session = { sessionId: SESSION_ID, rootMessageId: 'om_native' } as any;
    const active = {
      session, worker: null, workerPort: null, workerToken: null,
      larkAppId: sessionApp, chatId: 'oc_native', chatType: 'group', scope: 'thread',
      spawnedAt: Date.now(), cliVersion: 'test', lastMessageAt: Date.now(),
      hasHistory: true, managedTurnOrigin: {
        capability: CAPABILITY,
        policyCapability: POLICY_CAPABILITY,
        originChannelId: ORIGIN_CHANNEL,
        turnId: 'turn-native',
      },
    } as any;
    const otherActive = {
      ...active,
      session: { sessionId: OTHER_SESSION_ID, rootMessageId: 'om_native_other' },
      larkAppId: sessionApp,
      chatId: 'oc_native_other',
      managedTurnOrigin: {
        capability: OTHER_CAPABILITY,
        policyCapability: OTHER_POLICY_CAPABILITY,
        originChannelId: ORIGIN_CHANNEL,
        turnId: 'turn-native-other',
      },
    } as any;
    workerPool.setActiveSessionsRegistry(new Map([
      [SESSION_ID, active],
      [OTHER_SESSION_ID, otherActive],
    ]));
    return active;
  }

  function installRuntimeSession(policy?: unknown) {
    registerBot({
      larkAppId: SESSION_APP, larkAppSecret: '', cliId: 'traex', apiOnly: true,
      ...(policy === undefined ? {} : { nativeSubagentRuntime: policy as any }),
    });
    registerBot({
      larkAppId: OTHER_APP, larkAppSecret: '', cliId: 'traex', apiOnly: true,
      nativeSubagentRuntime: { model: { mode: 'custom', value: 'attacker-model' } },
    });
    return installRuntimeSessions();
  }

  async function post(
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
    sessionId = SESSION_ID,
    targetAppId = SESSION_APP,
  ) {
    const path = `/api/sessions/${sessionId}/native-subagent-runtime`;
    const requestBody = { ...body };
    const requestHeaders = { ...headers };
    if (requestHeaders['X-Botmux-Cli-Auth']) {
      Object.assign(requestHeaders, nativeSubagentRuntimeHostChallengeHeaders({
        larkAppId: targetAppId,
        bootInstanceId: workerPool.getDaemonBootId(),
      }));
    } else if (typeof requestBody.originCapability === 'string') {
      const capability = requestBody.originCapability;
      delete requestBody.originCapability;
      Object.assign(requestHeaders, nativeSubagentRuntimeCapabilityHeaders({
        capability, method: 'POST', path, port: handle!.port, sessionId,
        larkAppId: targetAppId, bootInstanceId: workerPool.getDaemonBootId(),
        turnId: sessionId === OTHER_SESSION_ID ? 'turn-native-other' : 'turn-native',
      }));
    }
    return new Promise<Response>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: handle!.port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', ...requestHeaders },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), {
          status: res.statusCode ?? 0,
          headers: res.headers as HeadersInit,
        })));
      });
      req.once('error', reject);
      req.end(JSON.stringify(requestBody));
    });
  }

  async function postPolicyCapability(
    capability: string,
    options: {
      sessionId?: string;
      targetAppId?: string;
      bootInstanceId?: string;
    } = {},
  ) {
    const sessionId = options.sessionId ?? SESSION_ID;
    const targetAppId = options.targetAppId ?? SESSION_APP;
    const path = `/api/sessions/${sessionId}/native-subagent-runtime`;
    const headers = nativeSubagentRuntimeCapabilityHeaders({
      capability,
      method: 'POST',
      path,
      port: handle!.port,
      sessionId,
      larkAppId: targetAppId,
      bootInstanceId: options.bootInstanceId ?? workerPool.getDaemonBootId(),
    });
    return new Promise<Response>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: handle!.port,
        path,
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolve(new Response(Buffer.concat(chunks), {
          status: res.statusCode ?? 0,
          headers: res.headers as HeadersInit,
        })));
      });
      req.once('error', reject);
      req.end('{}');
    });
  }

  afterEach(() => workerPool.setActiveSessionsRegistry(new Map()));

  it('returns only the session bot normalized policy to trusted-host HMAC callers', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
    const res = await post(
      { larkAppId: OTHER_APP, botId: OTHER_APP },
      trustedHostHeaders('POST', path, handle.port),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      policy: { model: { mode: 'custom', value: 'session-model' } },
    });
  });

  it('keeps the ordinary native-subagent policy for a continuation turn', async () => {
    const active = installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    active.workerGeneration = 3;
    active.managedTurnOrigin = {
      ...active.managedTurnOrigin, turnId: 'bmx-continuation-exact', dispatchAttempt: 2,
    };
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;

    const res = await post({}, trustedHostHeaders('POST', path, handle.port));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true, policy: { model: { mode: 'custom', value: 'session-model' } },
    });
  });

  it('signs the exact trusted-host response with the request challenge', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
    const challengeHeaders = nativeSubagentRuntimeHostChallengeHeaders({
      larkAppId: SESSION_APP, bootInstanceId: workerPool.getDaemonBootId(),
    });
    const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...trustedHostHeaders('POST', path, handle.port),
        ...challengeHeaders,
      },
      body: '{}',
    });
    const body = await response.text();

    expect(verifyNativeSubagentRuntimeResponse({
      key: TEST_IPC_SECRET, requestNonce: challengeHeaders[NATIVE_SUBAGENT_RUNTIME_IPC_HEADERS.nonce],
      method: 'POST', path, port: handle.port, status: response.status, body, sessionId: SESSION_ID,
      larkAppId: SESSION_APP, bootInstanceId: workerPool.getDaemonBootId(),
      signature: response.headers.get(NATIVE_SUBAGENT_RUNTIME_IPC_HEADERS.responseSignature),
    })).toBe(true);
  });

  it('requires a response challenge even after the outer host HMAC succeeds', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
    const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...trustedHostHeaders('POST', path, handle.port),
      },
      body: '{}',
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: 'response_challenge_required' });
  });

  it('accepts only the exact live capability bound to the URL session and daemon bot', async () => {
    const active = installRuntimeSession({ reasoningEffort: { mode: 'custom', value: 'high' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    const accepted = await postPolicyCapability(POLICY_CAPABILITY);
    expect(accepted.status).toBe(200);
    const acceptedBody = await accepted.text();
    expect(JSON.parse(acceptedBody)).toEqual({
      ok: true,
      policy: { reasoningEffort: { mode: 'custom', value: 'high' } },
    });

    const crossSession = await postPolicyCapability(POLICY_CAPABILITY, { sessionId: OTHER_SESSION_ID });
    expect(crossSession.status).toBe(403);
    expect(await crossSession.json()).toEqual({ ok: false, error: 'origin_unproven' });

    const otherAccepted = await postPolicyCapability(OTHER_POLICY_CAPABILITY, { sessionId: OTHER_SESSION_ID });
    expect(otherAccepted.status).toBe(200);
    expect(await otherAccepted.json()).toEqual({
      ok: true,
      policy: { reasoningEffort: { mode: 'custom', value: 'high' } },
    });

    active.managedTurnOrigin = {
      capability: 'cd'.repeat(32),
      policyCapability: '56'.repeat(32),
      turnId: 'turn-new',
    };
    for (const denied of [
      await postPolicyCapability(POLICY_CAPABILITY),
      await post({}),
    ]) {
      expect(denied.status).toBe(403);
      expect(await denied.json()).toEqual({ ok: false, error: 'origin_unproven' });
    }
  });

  it('rejects replay of the same capability proof without requiring the raw capability', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
    const headers = nativeSubagentRuntimeCapabilityHeaders({
      capability: POLICY_CAPABILITY, method: 'POST', path, port: handle.port,
      sessionId: SESSION_ID,
      larkAppId: SESSION_APP, bootInstanceId: workerPool.getDaemonBootId(),
    });
    const request = () => fetch(`http://127.0.0.1:${handle!.port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}',
    });

    const first = await request();
    expect(first.status).toBe(200);
    const second = await request();
    expect(second.status).toBe(403);
    expect(await second.json()).toEqual({ ok: false, error: 'origin_unproven' });
  });

  it('rejects the legacy raw capability body', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;

    const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ originCapability: CAPABILITY }),
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: 'origin_unproven' });
  });

  it('does not sign a capability response and relies on host-written proof only', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
    const headers = nativeSubagentRuntimeCapabilityHeaders({
      capability: POLICY_CAPABILITY, method: 'POST', path, port: handle.port,
      sessionId: SESSION_ID,
      larkAppId: SESSION_APP, bootInstanceId: workerPool.getDaemonBootId(),
    });
    const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}',
    });
    const body = await response.text();

    expect(response.headers.get(NATIVE_SUBAGENT_RUNTIME_IPC_HEADERS.responseSignature)).toBeNull();
    expect(readNativeSubagentRuntimeResponseProof({
      dataDir: config.session.dataDir, channelId: ORIGIN_CHANNEL,
      nonce: headers[NATIVE_SUBAGENT_RUNTIME_IPC_HEADERS.nonce],
      response: {
        method: 'POST', path, port: handle.port, status: response.status, body,
        sessionId: SESSION_ID, larkAppId: SESSION_APP,
        bootInstanceId: workerPool.getDaemonBootId(),
      },
    })).toBe(true);
  });

  it('accepts a session-lifetime policy capability after turn terminal clears the live send capability', async () => {
    const active = installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    active.managedTurnOrigin = {
      ...active.managedTurnOrigin,
      capability: undefined,
      turnId: undefined,
      dispatchAttempt: undefined,
    };

    const accepted = await postPolicyCapability(POLICY_CAPABILITY);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({
      ok: true,
      policy: { model: { mode: 'custom', value: 'session-model' } },
    });

    const staleSendCapability = await post({ originCapability: CAPABILITY });
    expect(staleSendCapability.status).toBe(403);
    expect(await staleSendCapability.json()).toEqual({ ok: false, error: 'origin_unproven' });
  });

  it('rejects a policy capability when the live daemon tuple no longer matches the request target', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    const response = await postPolicyCapability(POLICY_CAPABILITY, { targetAppId: OTHER_APP });
    expect(response.status).toBe(403);
  });

  it('rejects a rotated-out policy capability after the same session publishes a new authority generation', async () => {
    const active = installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    active.managedTurnOrigin = {
      ...active.managedTurnOrigin,
      capability: undefined,
      turnId: undefined,
      dispatchAttempt: undefined,
      policyCapability: OTHER_POLICY_CAPABILITY,
    };

    const stale = await postPolicyCapability(POLICY_CAPABILITY);
    expect(stale.status).toBe(403);

    const accepted = await postPolicyCapability(OTHER_POLICY_CAPABILITY);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({
      ok: true,
      policy: { model: { mode: 'custom', value: 'session-model' } },
    });
  });

  it('rejects an oversized unauthenticated body before capability lookup', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    const res = await post({ padding: 'x'.repeat(3_000) });

    expect(res.status).toBe(413);
    expect(res.headers.get('connection')).toBe('close');
    expect(await res.json()).toEqual({ ok: false, error: 'body_too_large' });
  });

  it('times out a slow partial unauthenticated body before capability lookup', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const result = await new Promise<{
      status: number;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: handle!.port,
        path: `/api/sessions/${SESSION_ID}/native-subagent-runtime`,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      req.once('error', reject);
      req.write('{"originCapability":"ab');
    });

    expect(result.status).toBe(408);
    expect(result.headers.connection).toBe('close');
    expect(JSON.parse(result.body)).toEqual({ ok: false, error: 'body_timeout' });
  }, 5_000);

  it('caps unauthenticated slow bodies before allocating another policy parser', async () => {
    installRuntimeSession({ model: { mode: 'custom', value: 'session-model' } });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
    const pending = Array.from({ length: 128 }, () => {
      let request!: ReturnType<typeof httpRequest>;
      const response = new Promise<void>((resolve, reject) => {
        request = httpRequest({
          host: '127.0.0.1', port: handle!.port, path, method: 'POST',
          headers: { 'content-type': 'application/json' },
        }, res => {
          res.resume();
          res.once('end', resolve);
        });
        request.once('error', reject);
        request.write('{');
      });
      return { request, response };
    });
    await new Promise(resolve => setTimeout(resolve, 100));

    const overflow = await new Promise<{ status: number; body: string; connection?: string }>((resolve, reject) => {
      const request = httpRequest({
        host: '127.0.0.1', port: handle!.port, path, method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.from(chunk)));
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          connection: typeof res.headers.connection === 'string' ? res.headers.connection : undefined,
        }));
      });
      request.once('error', reject);
      request.write('{');
    });

    expect(overflow).toEqual({
      status: 429,
      body: JSON.stringify({ ok: false, error: 'too_many_native_runtime_requests' }),
      connection: 'close',
    });
    for (const { request } of pending) request.destroy();
    await Promise.allSettled(pending.map(({ response }) => response));
  }, 5_000);

  // These two cases run the real hook by cold-starting src/cli.ts from source. On CI the
  // first cold start alone measured 5.8s in a passing run, so the old 6s hook deadline
  // left no headroom and timed out under any runner load (#2080). The test budget adds
  // its own margin for the setup before the spawn (one case first fills the proof quota
  // with 64 IPC calls), so the hook deadline, which reports the child's stderr, fires first.
  const REAL_HOOK_DEADLINE_MS = 25_000;
  const REAL_HOOK_TEST_TIMEOUT_MS = REAL_HOOK_DEADLINE_MS + 15_000;
  async function waitForRealHookExit(child: ChildProcess, stderr: Buffer[]): Promise<number | null> {
    return await new Promise<number | null>((resolveExit, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`hook did not exit within ${REAL_HOOK_DEADLINE_MS}ms; stderr:\n${Buffer.concat(stderr).toString('utf8')}`));
      }, REAL_HOOK_DEADLINE_MS);
      child.once('exit', code => { clearTimeout(timer); resolveExit(code); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
    });
  }

  it('denies a real hook when nonce-store capacity is full but a proof-backed 429 can still be written', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-native-runtime-capacity-'));
    const previousDataDir = config.session.dataDir;
    const sessionId = `native-runtime-capacity-${randomBytes(8).toString('hex')}`;
    const turnId = 'turn-capacity';
    const dispatchAttempt = 7;
    const active = {
      session: { sessionId, rootMessageId: 'om_capacity' },
      worker: null, workerPort: null, workerToken: null,
      larkAppId: SESSION_APP, chatId: 'oc_capacity', chatType: 'group', scope: 'thread',
      spawnedAt: Date.now(), cliVersion: 'test', lastMessageAt: Date.now(),
      hasHistory: true,
      managedTurnOrigin: {
        capability: CAPABILITY,
        policyCapability: POLICY_CAPABILITY,
        originChannelId: ORIGIN_CHANNEL,
        turnId,
        dispatchAttempt,
      },
    } as any;
    try {
      config.session.dataDir = dataDir;
      __testOnly_setNativeSubagentRuntimeNonceStore({
        has: () => false,
        add: () => false,
        size: () => 1024,
      });
      registerBot({
        larkAppId: SESSION_APP, larkAppSecret: '', cliId: 'traex', apiOnly: true,
        nativeSubagentRuntime: { model: { mode: 'custom', value: 'must-not-bypass' } },
      });
      setLarkAppId(SESSION_APP);
      workerPool.setActiveSessionsRegistry(new Map([[sessionId, active]]));
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      ensureManagedOriginAttestationDirectory(dataDir, sessionId, ORIGIN_CHANNEL);
      replaceManagedOriginCapabilityFile(
        managedOriginCapabilityPath(dataDir, sessionId, ORIGIN_CHANNEL),
        JSON.stringify({
          sessionId, channelId: ORIGIN_CHANNEL, capability: CAPABILITY,
          policyCapability: POLICY_CAPABILITY,
          larkAppId: SESSION_APP, bootInstanceId: workerPool.getDaemonBootId(),
          turnId, dispatchAttempt, ipcPort: handle.port,
        }),
      );
      const child = spawnTsScript(resolve('src/cli.ts'), ['native-subagent-runtime-hook'], {
        cwd: resolve('.'),
        env: {
          ...process.env, HOME: dataDir, SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId, BOTMUX_LARK_APP_ID: SESSION_APP,
          BOTMUX_SEND_RELAY: join(dataDir, 'untrusted-relay'),
          BOTMUX_ORIGIN_CHANNEL_ID: ORIGIN_CHANNEL,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin!.end(JSON.stringify({
        hook_event_name: 'PreToolUse', tool_name: 'spawn_agent',
        tool_input: { task_name: 'child', role: 'worker' },
      }));
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout!.on('data', chunk => stdout.push(Buffer.from(chunk)));
      child.stderr!.on('data', chunk => stderr.push(Buffer.from(chunk)));
      const status = await waitForRealHookExit(child, stderr);

      expect(status).toBe(0);
      expect(JSON.parse(Buffer.concat(stdout).toString('utf8'))).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Native subagent runtime policy is temporarily overloaded; retry spawn_agent',
        },
      });
      expect(Buffer.concat(stderr).toString('utf8')).toContain('policy service overloaded; denying spawn');
    } finally {
      __testOnly_setNativeSubagentRuntimeNonceStore(null);
      config.session.dataDir = previousDataDir;
      workerPool.setActiveSessionsRegistry(new Map());
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, REAL_HOOK_TEST_TIMEOUT_MS);

  it('fails open for a real hook when response-proof quota is exhausted and no new trusted proof can be written', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-native-runtime-proof-quota-'));
    const previousDataDir = config.session.dataDir;
    const sessionId = `native-runtime-proof-quota-${randomBytes(8).toString('hex')}`;
    const turnId = 'turn-proof-quota';
    const dispatchAttempt = 9;
    const active = {
      session: { sessionId, rootMessageId: 'om_proof_quota' },
      worker: null, workerPort: null, workerToken: null,
      larkAppId: SESSION_APP, chatId: 'oc_proof_quota', chatType: 'group', scope: 'thread',
      spawnedAt: Date.now(), cliVersion: 'test', lastMessageAt: Date.now(),
      hasHistory: true,
      managedTurnOrigin: {
        capability: CAPABILITY,
        policyCapability: POLICY_CAPABILITY,
        originChannelId: ORIGIN_CHANNEL,
        turnId,
        dispatchAttempt,
      },
    } as any;
    try {
      config.session.dataDir = dataDir;
      registerBot({
        larkAppId: SESSION_APP, larkAppSecret: '', cliId: 'traex', apiOnly: true,
        nativeSubagentRuntime: { model: { mode: 'custom', value: 'must-fail-open' } },
      });
      setLarkAppId(SESSION_APP);
      workerPool.setActiveSessionsRegistry(new Map([[sessionId, active]]));
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      replaceManagedOriginCapabilityFile(
        managedOriginCapabilityPath(dataDir, sessionId, ORIGIN_CHANNEL),
        JSON.stringify({
          sessionId, channelId: ORIGIN_CHANNEL, capability: CAPABILITY,
          policyCapability: POLICY_CAPABILITY,
          larkAppId: SESSION_APP, bootInstanceId: workerPool.getDaemonBootId(),
          turnId, dispatchAttempt, ipcPort: handle.port,
        }),
      );
      const path = `/api/sessions/${sessionId}/native-subagent-runtime`;
      // Each fill holds a proof slot only until a server timer frees it once the
      // proof TTL has passed. Cold-starting the hook from source can outlast that
      // on a loaded runner (and so can the fills themselves); the hook's request
      // would then get a free slot and a signed 429 (deny) instead of the exhausted
      // quota this case is about. Cancel every timer longer than the proof TTL the
      // moment the fills start it, so the quota stays exhausted however long either
      // phase takes (afterEach resets the quota bookkeeping). Under Bun this also
      // cancels node:http's socket timeout for each finished fill connection.
      const realSetTimeout = globalThis.setTimeout;
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
        callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]
      ) => {
        const timer = realSetTimeout(callback, ms, ...args);
        if ((ms ?? 0) > NATIVE_SUBAGENT_RUNTIME_RESPONSE_PROOF_TTL_MS) clearTimeout(timer);
        return timer;
      }) as typeof setTimeout);
      try {
        for (let i = 0; i < 64; i += 1) {
          const headers = nativeSubagentRuntimeCapabilityHeaders({
            capability: POLICY_CAPABILITY,
            method: 'POST',
            path,
            port: handle.port,
            sessionId,
            larkAppId: SESSION_APP,
            bootInstanceId: workerPool.getDaemonBootId(),
            nonce: `ff${i.toString(16).padStart(62, '0')}`,
          });
          const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: '{}',
          });
          expect(response.status, `proof fill ${i}`).toBe(200);
          await response.arrayBuffer();
        }
      } finally {
        setTimeoutSpy.mockRestore();
      }
      const child = spawnTsScript(resolve('src/cli.ts'), ['native-subagent-runtime-hook'], {
        cwd: resolve('.'),
        env: {
          ...process.env, HOME: dataDir, SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId, BOTMUX_LARK_APP_ID: SESSION_APP,
          BOTMUX_SEND_RELAY: join(dataDir, 'untrusted-relay'),
          BOTMUX_ORIGIN_CHANNEL_ID: ORIGIN_CHANNEL,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin!.end(JSON.stringify({
        hook_event_name: 'PreToolUse', tool_name: 'spawn_agent',
        tool_input: { task_name: 'child', role: 'worker' },
      }));
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      child.stdout!.on('data', chunk => stdout.push(Buffer.from(chunk)));
      child.stderr!.on('data', chunk => stderr.push(Buffer.from(chunk)));
      const status = await waitForRealHookExit(child, stderr);

      expect(status).toBe(0);
      expect(Buffer.concat(stdout).toString('utf8')).toBe('');
      expect(Buffer.concat(stderr).toString('utf8')).toContain('response authentication failed');
    } finally {
      config.session.dataDir = previousDataDir;
      workerPool.setActiveSessionsRegistry(new Map());
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, REAL_HOOK_TEST_TIMEOUT_MS);

  it('serves the authoritative absent or invalid in-memory policy snapshot', async () => {
    installRuntimeSession();
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
    const headers = trustedHostHeaders('POST', path, handle.port);

    const absent = await post({}, headers);
    expect(await absent.json()).toEqual({ ok: true });

    registerBot({
      larkAppId: SESSION_APP, larkAppSecret: '', cliId: 'traex', apiOnly: true,
      nativeSubagentRuntime: { reasoningEffort: { mode: 'custom', value: 'impossible' } },
    } as any);
    const malformed = await post({}, trustedHostHeaders('POST', path, handle.port));
    expect(malformed.status).toBe(200);
    expect(await malformed.json()).toEqual({ ok: true, invalidPolicy: true });
  });

  it('distinguishes invalid persisted policy after config loading drops the malformed value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-native-runtime-'));
    const configPath = join(dir, 'bots.json');
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: SESSION_APP,
        larkAppSecret: '',
        cliId: 'traex',
        apiOnly: true,
        nativeSubagentRuntime: { reasoningEffort: { mode: 'custom', value: 'secret-invalid-value' } },
      }]));
      loadBotConfigs().forEach(config => registerBot(config));
      installRuntimeSessions();
      expect(getBot(SESSION_APP).config.nativeSubagentRuntime).toBeUndefined();

      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
      const malformed = await post({}, trustedHostHeaders('POST', path, handle.port));

      expect(malformed.status).toBe(200);
      expect(await malformed.json()).toEqual({ ok: true, invalidPolicy: true });

      getBot(SESSION_APP).config.nativeSubagentRuntime = {
        model: { mode: 'custom', value: 'stale-secret-model' },
      };
      const staleLive = await post({}, trustedHostHeaders('POST', path, handle.port));
      expect(await staleLive.json()).toEqual({ ok: true, invalidPolicy: true });
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps serving the loaded in-memory snapshot when bots.json changes or disappears', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-native-runtime-'));
    const configPath = join(dir, 'bots.json');
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: SESSION_APP,
        larkAppSecret: '',
        cliId: 'traex',
        apiOnly: true,
        nativeSubagentRuntime: { model: { mode: 'custom', value: 'stale-secret-model' } },
      }]));
      loadBotConfigs().forEach(config => registerBot(config));
      installRuntimeSessions();
      rmSync(configPath);

      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
      for (const breakConfig of [
        () => rmSync(configPath, { force: true }),
        () => writeFileSync(configPath, '{bad json'),
        () => writeFileSync(configPath, JSON.stringify([{
          larkAppId: OTHER_APP, larkAppSecret: '', cliId: 'traex', apiOnly: true,
        }])),
      ]) {
        breakConfig();
        const response = await post({}, trustedHostHeaders('POST', path, handle.port));
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          ok: true,
          policy: { model: { mode: 'custom', value: 'stale-secret-model' } },
        });
      }
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses live policy when registry provenance is explicitly synthetic', async () => {
    const syntheticApp = 'local_native_runtime';
    const previous = {
      coreOnly: process.env.BOTMUX_CORE_ONLY,
      apiOnlyBot: process.env.BOTMUX_API_ONLY_BOT,
      coreCli: process.env.BOTMUX_CORE_CLI,
      botsConfig: process.env.BOTS_CONFIG,
    };
    try {
      process.env.BOTMUX_CORE_ONLY = '1';
      process.env.BOTMUX_API_ONLY_BOT = syntheticApp;
      process.env.BOTMUX_CORE_CLI = 'traex';
      delete process.env.BOTS_CONFIG;
      const [syntheticConfig] = loadBotConfigs();
      syntheticConfig.nativeSubagentRuntime = { model: { mode: 'custom', value: 'synthetic-model' } };
      registerBot(syntheticConfig);
      installRuntimeSessions(syntheticApp);

      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = `/api/sessions/${SESSION_ID}/native-subagent-runtime`;
      const response = await post(
        {}, trustedHostHeaders('POST', path, handle.port), SESSION_ID, syntheticApp,
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        policy: { model: { mode: 'custom', value: 'synthetic-model' } },
      });
    } finally {
      if (previous.coreOnly === undefined) delete process.env.BOTMUX_CORE_ONLY;
      else process.env.BOTMUX_CORE_ONLY = previous.coreOnly;
      if (previous.apiOnlyBot === undefined) delete process.env.BOTMUX_API_ONLY_BOT;
      else process.env.BOTMUX_API_ONLY_BOT = previous.apiOnlyBot;
      if (previous.coreCli === undefined) delete process.env.BOTMUX_CORE_CLI;
      else process.env.BOTMUX_CORE_CLI = previous.coreCli;
      if (previous.botsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous.botsConfig;
    }
  });
});

// The verifier's REAL on-disk secret read (ipcAuthSecret → loadDashboardSecret)
// — every other test injects the key via setIpcAuthSecret and never exercises
// this branch. This is a per-request verifier on ~96 daemon IPC routes; a
// symlinked / loose-perms `.dashboard-secret` planted after boot must not be
// followed and trusted as the HMAC key (it fails closed → 401), and a genuine
// 0600 secret must still authenticate. We point HOME at a temp dir so
// dashboardSecretPath() resolves there; loadDashboardSecret re-reads per call.
describe('IPC auth reads the on-disk dashboard secret through the secure primitive', () => {
  const REAL_SECRET = 'real-ondisk-ipc-secret-cafebabe';
  let home: string;
  let botmuxDir: string;
  let secretPath: string;
  let prevHome: string | undefined;

  beforeEach(() => {
    // Force the disk path (no injected override) for this whole describe.
    setIpcAuthSecret(null);
    home = mkdtempSync(join(tmpdir(), 'bmx-ipc-home-'));
    botmuxDir = join(home, '.botmux');
    mkdirSync(botmuxDir, { recursive: true, mode: 0o700 });
    secretPath = join(botmuxDir, '.dashboard-secret');
    prevHome = process.env.HOME;
    process.env.HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    // Loosen back to a removable shape before rm (a 0700 dir is fine here).
    try { rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  it('authenticates a valid trusted-host signature against a real 0600 secret', async () => {
    writeFileSync(secretPath, REAL_SECRET, { mode: 0o600 });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const base = `http://127.0.0.1:${handle.port}`;

    const authed = await fetch(`${base}/api/sessions`, {
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port, REAL_SECRET),
    });
    expect(authed.status).toBe(200);

    const wrongKey = await fetch(`${base}/api/sessions`, {
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port, 'not-the-secret'),
    });
    expect(wrongKey.status).toBe(401);
  });

  it('fails closed (401) when the secret leaf is a symlink, without following it', async () => {
    if (process.platform === 'win32') return;
    // A local attacker who can write ~/.botmux plants a symlink to content they
    // know; the secure reader must refuse it rather than sign with that value.
    const planted = join(home, 'attacker-known');
    writeFileSync(planted, REAL_SECRET, { mode: 0o600 });
    symlinkSync(planted, secretPath);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const base = `http://127.0.0.1:${handle.port}`;

    // Even signing with the exact planted content is rejected: the leaf is a
    // symlink, so its value is never loaded as the HMAC key.
    const forged = await fetch(`${base}/api/sessions`, {
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port, REAL_SECRET),
    });
    expect(forged.status).toBe(401);
    // The symlink target is untouched.
    expect(readFileSync(planted, 'utf8')).toBe(REAL_SECRET);
  });

  it('fails closed (401) when the secret file has loose (0644) permissions', async () => {
    if (process.platform === 'win32') return;
    writeFileSync(secretPath, REAL_SECRET, { mode: 0o644 });
    chmodSync(secretPath, 0o644);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const base = `http://127.0.0.1:${handle.port}`;

    const res = await fetch(`${base}/api/sessions`, {
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port, REAL_SECRET),
    });
    expect(res.status).toBe(401);
  });

  it('fails closed (401) when the secret is absent', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const base = `http://127.0.0.1:${handle.port}`;

    const res = await fetch(`${base}/api/sessions`, {
      headers: trustedHostHeaders('GET', '/api/sessions', handle.port, REAL_SECRET),
    });
    expect(res.status).toBe(401);
  });
});

describe('Desktop ask IPC', () => {
  it('keeps pending asks behind the trusted-host boundary', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${handle.port}`;

    const pending = await fetch(`${base}/api/asks/pending`);
    expect(pending.status).toBe(403);
    expect(await pending.json()).toEqual({ ok: false, error: 'trusted_host_required' });

    const answer = await fetch(`${base}/api/asks/answer`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ askId: 'unknown', selections: [['yes']] }),
    });
    expect(answer.status).toBe(403);
    expect(await answer.json()).toEqual({ ok: false, error: 'trusted_host_required' });
  });

  it('lists and answers only the selected daemon ask with validated selections', async () => {
    setCardDispatcher({ send: async () => ({ messageId: 'om_dashboard_ask' }) });
    const result = registerAsk({
      larkAppId: 'app-one',
      chatId: 'oc-chat',
      rootMessageId: 'om-root',
      sessionId: 'session-one',
      questions: [{
        prompt: '继续吗？',
        options: [
          { key: 'yes', label: '继续' },
          { key: 'no', label: '停止' },
        ],
        multiSelect: false,
      }],
      timeoutMs: 30_000,
    });
    const [askId] = _allAskIds();
    expect(askId).toBeTruthy();

    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({
      port: 0,
      host: '127.0.0.1',
      authRequired: true,
    });
    const base = `http://127.0.0.1:${handle.port}`;

    const pendingPath = '/api/asks/pending';
    const pending = await fetch(`${base}${pendingPath}`, {
      headers: trustedHostHeaders('GET', pendingPath, handle.port),
    });
    expect(pending.status).toBe(200);
    expect(await pending.json()).toMatchObject({
      asks: [{
        askId,
        sessionId: 'session-one',
        larkAppId: 'app-one',
      }],
    });

    const answerPath = '/api/asks/answer';
    const invalid = await fetch(`${base}${answerPath}`, {
      method: 'POST',
      headers: {
        ...trustedHostHeaders('POST', answerPath, handle.port),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ askId, selections: [[]] }),
    });
    expect(invalid.status).toBe(409);
    expect(await invalid.json()).toEqual({ ok: false, error: 'stale' });

    const accepted = await fetch(`${base}${answerPath}`, {
      method: 'POST',
      headers: {
        ...trustedHostHeaders('POST', answerPath, handle.port),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ askId, selections: [['yes']], by: 'desktop' }),
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ ok: true, outcome: 'accepted' });
    await expect(result).resolves.toMatchObject({
      kind: 'answered',
      answers: [['yes']],
      by: 'desktop',
    });

    const duplicate = await fetch(`${base}${answerPath}`, {
      method: 'POST',
      headers: {
        ...trustedHostHeaders('POST', answerPath, handle.port),
        'content-type': 'application/json',
      },
      body: JSON.stringify({ askId, selections: [['yes']] }),
    });
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({ ok: false, error: 'already_settled' });
  });

  it('hides patch-bearing review asks from the desktop pending surface', async () => {
    setCardDispatcher({ send: async () => ({ messageId: 'om_dashboard_ask' }) });
    const baseQuestion = {
      larkAppId: 'app-one',
      chatId: 'oc-chat',
      rootMessageId: 'om-root',
      sessionId: 'session-one',
      timeoutMs: 30_000,
    };
    void registerAsk({
      ...baseQuestion,
      questions: [{ prompt: '普通确认？', options: [{ key: 'yes', label: '继续' }], multiSelect: false }],
    });
    void registerAsk({
      ...baseQuestion,
      questions: [{
        prompt: '采纳配置变更？',
        options: [{ key: 'yes', label: '采纳' }],
        multiSelect: false,
        diff: '--- a/config.json\n+++ b/config.json\n@@ -1 +1 @@\n-a\n+b\n',
      }],
    });
    // Let both async dispatches settle their bookkeeping.
    await new Promise(resolve => setTimeout(resolve, 0));
    const [normalId, diffId] = _allAskIds();
    expect(normalId).toBeTruthy();
    expect(diffId).toBeTruthy();
    expect(listPendingAsks()).toHaveLength(2);

    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const base = `http://127.0.0.1:${handle.port}`;
    const pendingPath = '/api/asks/pending';
    const pending = await fetch(`${base}${pendingPath}`, {
      headers: trustedHostHeaders('GET', pendingPath, handle.port),
    });
    expect(pending.status).toBe(200);
    const body = await pending.json() as { asks: Array<{ askId: string }> };
    expect(body.asks.map(ask => ask.askId)).toEqual([normalId]);
    expect(body.asks.some(ask => ask.askId === diffId)).toBe(false);
  });
});

describe('POST /api/session-origin/attest', () => {
  const CHANNEL = '77'.repeat(32);
  const CAPABILITY = 'ab'.repeat(32);
  const POLICY_CAPABILITY = '12'.repeat(32);
  const TURN_ID = 'turn-managed-origin';
  const DISPATCH_ATTEMPT = 3;

  function installManagedOriginFixture(options: {
    worker?: Record<string, unknown> | null;
    origin?: Record<string, unknown> | null;
    ledger?: unknown[];
  } = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-origin-attest-'));
    const previousDataDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const sessionId = `origin-attest-${randomBytes(8).toString('hex')}`;
    const defaultWorker = {
      pid: process.pid,
      connected: true,
      killed: false,
      exitCode: null,
      signalCode: null,
      send: vi.fn(),
    };
    const defaultOrigin = {
      capability: CAPABILITY,
      policyCapability: POLICY_CAPABILITY,
      originChannelId: CHANNEL,
      turnId: TURN_ID,
      dispatchAttempt: DISPATCH_ATTEMPT,
      callerOpenId: 'ou_managed_origin_owner',
    };
    const worker = options.worker === null
      ? null
      : { ...defaultWorker, ...(options.worker ?? {}) };
    const managedTurnOrigin = options.origin === null
      ? undefined
      : { ...defaultOrigin, ...(options.origin ?? {}) };
    const session = {
      sessionId,
      cliId: 'codex-app',
      codexAppDispatchLedger: options.ledger ?? [{
        dispatchId: 'dispatch-managed-origin',
        turnId: TURN_ID,
        dispatchAttempt: DISPATCH_ATTEMPT,
        state: 'prepared',
        content: 'prompt',
        deliverySink: 'lark',
      }],
    };
    const active = {
      session,
      worker,
      managedTurnOrigin,
      initConfig: { cliId: 'codex-app' },
      larkAppId: 'app-managed-origin',
    } as any;
    config.session.dataDir = dataDir;
    workerPool.setActiveSessionsRegistry(new Map([[sessionId, active]]));

    return {
      active,
      dataDir,
      sessionId,
      proofPath: (nonce: string, channelId = CHANNEL) =>
        managedOriginAttestationProofPath(dataDir, sessionId, channelId, nonce),
      cleanup: () => {
        workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
        config.session.dataDir = previousDataDir;
        rmSync(dataDir, { recursive: true, force: true });
      },
    };
  }

  async function postAttestation(
    port: number,
    body: Record<string, unknown>,
  ): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/api/session-origin/attest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('writes an exact nonce/channel/turn/ledger proof only for the live worker capability', async () => {
    const fixture = installManagedOriginFixture();
    const nonce = 'cd'.repeat(32);
    const issuedAfter = Date.now();
    try {
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const res = await postAttestation(handle.port, {
        sessionId: fixture.sessionId,
        channelId: CHANNEL,
        originCapability: CAPABILITY,
        nonce,
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      const path = fixture.proofPath(nonce);
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const proof = JSON.parse(readFileSync(path, 'utf8'));
      expect(proof).toMatchObject({
        domain: MANAGED_ORIGIN_PROOF_DOMAIN,
        version: 1,
        nonce,
        channelId: CHANNEL,
        sessionId: fixture.sessionId,
        turnId: TURN_ID,
        callerOpenId: 'ou_managed_origin_owner',
        larkAppId: 'app-managed-origin',
        dispatchAttempt: DISPATCH_ATTEMPT,
        requiresCodexAppLedger: true,
      });
      expect(proof.issuedAtMs).toBeGreaterThanOrEqual(issuedAfter);
      expect(proof.issuedAtMs).toBeLessThanOrEqual(Date.now());
    } finally {
      fixture.cleanup();
    }
  });

  it('carries only the caller session location, and drops a row that does not fit', async () => {
    const fixture = installManagedOriginFixture();
    try {
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const attest = async () => {
        const nonce = randomBytes(32).toString('hex');
        const response = await postAttestation(handle!.port, {
          sessionId: fixture.sessionId, channelId: CHANNEL, originCapability: CAPABILITY, nonce,
        });
        expect(response.status).toBe(200);
        return JSON.parse(readFileSync(fixture.proofPath(nonce), 'utf8'));
      };
      // The fixture row has no chat location (a legacy/synthetic shape).
      expect(await attest()).not.toHaveProperty('session');
      Object.assign(fixture.active.session, {
        status: 'active', chatId: 'oc_chat', rootMessageId: 'om_first', scope: 'chat', chatType: 'group',
        workingDir: '/srv/work', ownerOpenId: 'ou_starter', ownerUnionId: 'on_starter',
        assistantOwnerOpenId: 'ou_assistant_owner', lastMessage: 'someone else said this',
        replyTargets: { [TURN_ID]: { rootMessageId: 'om_this_turn_topic' } },
      });
      expect((await attest()).session).toEqual({
        status: 'active', chatId: 'oc_chat', rootMessageId: 'om_first', turnRootMessageId: 'om_this_turn_topic',
        workingDir: '/srv/work', chatType: 'group', scope: 'chat',
        ownerOpenId: 'ou_starter', ownerUnionId: 'on_starter',
      });
    } finally { fixture.cleanup(); }
  });

  it('attests ownerless schedule permission from the live bot, ignoring requested identity', async () => {
    const fixture = installManagedOriginFixture();
    try {
      registerBot({ larkAppId: 'app-managed-origin', larkAppSecret: 'test-secret', allowedUsers: ['on_allowed'] });
      const bot = getBot('app-managed-origin');
      bot.resolvedAllowedUsers = ['ou_managed_origin_owner'];
      writeFileSync(join(fixture.dataDir, 'allowed-users-cache-app-managed-origin.json'), JSON.stringify({
        map: { on_allowed: 'ou_managed_origin_owner' },
      }));
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      for (const revoked of [false, true]) {
        if (revoked) bot.resolvedAllowedUsers = [];
        const nonce = randomBytes(32).toString('hex');
        const response = await postAttestation(handle.port, {
          sessionId: fixture.sessionId, channelId: CHANNEL, originCapability: CAPABILITY, nonce,
          callerOpenId: 'ou_forged', larkAppId: 'cli_other',
          scheduleCreator: { ok: true, ownerUnionId: 'on_forged' },
        });
        expect(response.status).toBe(200);
        const proof = JSON.parse(readFileSync(fixture.proofPath(nonce), 'utf8'));
        expect(proof.scheduleCreator).toEqual(revoked
          ? { ok: false, error: 'caller_not_allowed' }
          : { ok: true, ownerUnionId: 'on_allowed' });
        expect(fixture.active.session.ownerOpenId).toBeUndefined();
      }
    } finally { fixture.cleanup(); }
  });

  it('attests only the owning bot mention permission and reflects same-turn revocation', async () => {
    const fixture = installManagedOriginFixture();
    try {
      registerBot({ larkAppId: 'app-managed-origin', larkAppSecret: 'test-secret', allowArbitraryMention: true });
      const bot = getBot('app-managed-origin');
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      for (const allowed of [true, false, undefined]) {
        bot.config.allowArbitraryMention = allowed;
        const nonce = randomBytes(32).toString('hex');
        const response = await postAttestation(handle.port, {
          sessionId: fixture.sessionId, channelId: CHANNEL, originCapability: CAPABILITY, nonce,
          allowArbitraryMention: true, larkAppId: 'cli_other',
        });
        expect(response.status).toBe(200);
        const proof = JSON.parse(readFileSync(fixture.proofPath(nonce), 'utf8'));
        expect(proof.allowArbitraryMention).toBe(allowed === true);
        expect(proof.larkAppId).toBe('app-managed-origin');
      }
    } finally { fixture.cleanup(); }
  });

  it('attests the owning bot live transport and reflects an apiOnly flip', async () => {
    const fixture = installManagedOriginFixture();
    try {
      registerBot({ larkAppId: 'app-managed-origin', larkAppSecret: 'test-secret' });
      const bot = getBot('app-managed-origin');
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      for (const apiOnly of [false, true]) {
        bot.config.apiOnly = apiOnly;
        const nonce = randomBytes(32).toString('hex');
        const response = await postAttestation(handle.port, {
          sessionId: fixture.sessionId, channelId: CHANNEL, originCapability: CAPABILITY, nonce,
        });
        expect(response.status).toBe(200);
        const proof = JSON.parse(readFileSync(fixture.proofPath(nonce), 'utf8'));
        expect(proof.larkTransportEnabled).toBe(!apiOnly);
        expect(proof.larkAppId).toBe('app-managed-origin');
      }
    } finally { fixture.cleanup(); }
  });

  it('separates same-app open-id operation from union-id creator ownership', async () => {
    const fixture = installManagedOriginFixture();
    try {
      registerBot({ larkAppId: 'app-managed-origin', larkAppSecret: 'test-secret',
        allowedUsers: ['ou_managed_origin_owner'] });
      const bot = getBot('app-managed-origin');
      bot.resolvedAllowedUsers = ['ou_managed_origin_owner'];
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      for (const revoked of [false, true]) {
        if (revoked) bot.resolvedAllowedUsers = [];
        const nonce = randomBytes(32).toString('hex');
        const response = await postAttestation(handle.port, {
          sessionId: fixture.sessionId, channelId: CHANNEL, originCapability: CAPABILITY, nonce,
          callerOpenId: 'ou_forged', larkAppId: 'cli_other', scheduleOperator: { ok: true },
        });
        expect(response.status).toBe(200);
        const proof = JSON.parse(readFileSync(fixture.proofPath(nonce), 'utf8'));
        expect(proof.scheduleOperator).toEqual(revoked
          ? { ok: false, error: 'caller_not_allowed' } : { ok: true });
        expect(proof.scheduleCreator).toEqual({ ok: false,
          error: revoked ? 'caller_not_allowed' : 'caller_union_id_unresolved' });
        expect(proof.callerOpenId).toBe('ou_managed_origin_owner');
        expect(proof.larkAppId).toBe('app-managed-origin');
      }
    } finally { fixture.cleanup(); }
  });

  it('scopes a callerless cross-chat human verdict to bots invite and re-reads the live allowlist', async () => {
    const turnId = 'om_cross_chat_managed';
    const crossChatOrigin = {
      sourceChatId: 'oc_source', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
    };
    const fixture = installManagedOriginFixture({
      origin: { turnId, callerOpenId: undefined },
      ledger: [{
        dispatchId: 'dispatch-cross-chat', turnId, dispatchAttempt: DISPATCH_ATTEMPT,
        state: 'prepared', content: 'prompt', deliverySink: 'lark',
      }],
    });
    try {
      Object.assign(fixture.active.session, {
        status: 'active', chatId: 'oc_source', rootMessageId: 'om_source_root', scope: 'chat', chatType: 'group',
        replyTargets: { [turnId]: {
          updatedAt: '2026-12-10T00:00:00.000Z', senderOpenId: 'ou_cross_chat_owner',
          participants: [{ openId: 'ou_cross_chat_owner', isBot: false }], crossChatOrigin,
        } },
        turnReplyContexts: { [turnId]: {
          target: { mode: 'plain', chatId: 'oc_source' }, crossChatOrigin,
        } },
      });
      registerBot({ larkAppId: 'app-managed-origin', larkAppSecret: 'test-secret',
        allowedUsers: ['ou_cross_chat_owner'] });
      const bot = getBot('app-managed-origin');
      bot.resolvedAllowedUsers = ['ou_cross_chat_owner'];
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const attest = async () => {
        const nonce = randomBytes(32).toString('hex');
        const response = await postAttestation(handle!.port, {
          sessionId: fixture.sessionId, channelId: CHANNEL, originCapability: CAPABILITY, nonce,
          // Request-body identity is deliberately ignored.
          callerOpenId: 'ou_forged', botsInviteCrossChat: { operator: { ok: true } },
        });
        expect(response.status).toBe(200);
        return JSON.parse(readFileSync(fixture.proofPath(nonce), 'utf8'));
      };

      const allowed = await attest();
      expect(allowed).not.toHaveProperty('callerOpenId');
      expect(allowed.scheduleOperator).toEqual({ ok: false, error: 'caller_not_allowed' });
      expect(allowed.botsInviteCrossChat).toEqual({
        callerOpenId: 'ou_cross_chat_owner', crossChatOrigin, operator: { ok: true },
      });

      bot.resolvedAllowedUsers = [];
      expect((await attest()).botsInviteCrossChat.operator).toEqual({ ok: false, error: 'caller_not_allowed' });

      fixture.active.session.replyTargets[turnId].participants = [{ openId: 'ou_cross_chat_owner', isBot: true }];
      expect(await attest()).not.toHaveProperty('botsInviteCrossChat');

      // A cross-chat envelope can overtake an already-running callerless
      // scheduled execution while preserving that execution's identity. The
      // human who opened the new envelope must not authorize the old subject.
      fixture.active.session.replyTargets[turnId].participants = [{ openId: 'ou_cross_chat_owner', isBot: false }];
      bot.resolvedAllowedUsers = ['ou_cross_chat_owner'];
      fixture.active.managedTurnOrigin.identityTurnId = 'schedule:deadbeef:12345678-1234-1234-1234-123456789abc';
      const overtaken = await attest();
      expect(overtaken.turnId).toBe(turnId);
      expect(overtaken).not.toHaveProperty('callerOpenId');
      expect(overtaken).not.toHaveProperty('botsInviteCrossChat');
    } finally { fixture.cleanup(); }
  });

  it('rejects missing, disconnected, or dead exact workers without writing a proof', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const cases = [
      { name: 'missing', worker: null },
      { name: 'disconnected', worker: { connected: false } },
      { name: 'dead', worker: { pid: undefined } },
    ] as const;
    for (const candidate of cases) {
      const fixture = installManagedOriginFixture({ worker: candidate.worker });
      const nonce = randomBytes(32).toString('hex');
      try {
        const res = await postAttestation(handle.port, {
          sessionId: fixture.sessionId,
          channelId: CHANNEL,
          originCapability: CAPABILITY,
          nonce,
        });
        expect(res.status, candidate.name).toBe(403);
        expect(await res.json(), candidate.name).toEqual({ ok: false, error: 'origin_unproven' });
        expect(existsSync(fixture.proofPath(nonce)), candidate.name).toBe(false);
      } finally {
        fixture.cleanup();
      }
    }
  });

  it('rejects a wrong rotating capability without writing a proof', async () => {
    const fixture = installManagedOriginFixture();
    const nonce = 'de'.repeat(32);
    try {
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const res = await postAttestation(handle.port, {
        sessionId: fixture.sessionId,
        channelId: CHANNEL,
        originCapability: 'ef'.repeat(32),
        nonce,
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'origin_unproven' });
      expect(existsSync(fixture.proofPath(nonce))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('rejects a missing or malformed live authority channel without writing a proof', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const cases = [
      { name: 'missing', originChannelId: undefined },
      { name: 'malformed', originChannelId: 'not-a-channel' },
    ] as const;
    for (const candidate of cases) {
      const fixture = installManagedOriginFixture({
        origin: { originChannelId: candidate.originChannelId },
      });
      const nonce = randomBytes(32).toString('hex');
      try {
        const res = await postAttestation(handle.port, {
          sessionId: fixture.sessionId,
          channelId: CHANNEL,
          originCapability: CAPABILITY,
          nonce,
        });
        expect(res.status, candidate.name).toBe(403);
        expect(await res.json(), candidate.name).toEqual({
          ok: false,
          error: 'origin_channel_unproven',
        });
        expect(existsSync(fixture.proofPath(nonce)), candidate.name).toBe(false);
      } finally {
        fixture.cleanup();
      }
    }
  });

  it('rejects a missing, malformed, or non-matching claimed channel without writing a proof', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const cases = [
      { name: 'missing', channelId: undefined, status: 400, error: 'bad_attestation_request' },
      { name: 'malformed', channelId: 'not-a-channel', status: 400, error: 'bad_attestation_request' },
      { name: 'non-matching', channelId: '88'.repeat(32), status: 403, error: 'origin_channel_unproven' },
    ] as const;
    for (const candidate of cases) {
      const fixture = installManagedOriginFixture();
      const nonce = randomBytes(32).toString('hex');
      try {
        const res = await postAttestation(handle.port, {
          sessionId: fixture.sessionId,
          ...(candidate.channelId === undefined ? {} : { channelId: candidate.channelId }),
          originCapability: CAPABILITY,
          nonce,
        });
        expect(res.status, candidate.name).toBe(candidate.status);
        expect(await res.json(), candidate.name).toEqual({
          ok: false,
          error: candidate.error,
        });
        expect(existsSync(fixture.proofPath(nonce)), candidate.name).toBe(false);
      } finally {
        fixture.cleanup();
      }
    }
  });

  it('rejects missing or non-exact Codex App ledger ownership without writing a proof', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const cases = [
      { name: 'missing', ledger: [] },
      {
        name: 'wrong-turn',
        ledger: [{
          dispatchId: 'dispatch-wrong-turn',
          turnId: 'turn-other',
          dispatchAttempt: DISPATCH_ATTEMPT,
          state: 'prepared',
          content: 'prompt',
          deliverySink: 'lark',
        }],
      },
      {
        name: 'wrong-attempt',
        ledger: [{
          dispatchId: 'dispatch-wrong-attempt',
          turnId: TURN_ID,
          dispatchAttempt: DISPATCH_ATTEMPT + 1,
          state: 'prepared',
          content: 'prompt',
          deliverySink: 'lark',
        }],
      },
    ];
    for (const candidate of cases) {
      const fixture = installManagedOriginFixture({ ledger: candidate.ledger });
      const nonce = randomBytes(32).toString('hex');
      try {
        const res = await postAttestation(handle.port, {
          sessionId: fixture.sessionId,
          channelId: CHANNEL,
          originCapability: CAPABILITY,
          nonce,
        });
        expect(res.status, candidate.name).toBe(409);
        expect(await res.json(), candidate.name).toEqual({
          ok: false,
          error: 'origin_not_sendable',
        });
        expect(existsSync(fixture.proofPath(nonce)), candidate.name).toBe(false);
      } finally {
        fixture.cleanup();
      }
    }
  });

  it('reports shared proof-capacity exhaustion as an explicit 429', async () => {
    const fixture = installManagedOriginFixture();
    try {
      registerBot({
        larkAppId: 'app-managed-origin', larkAppSecret: '', cliId: 'traex', apiOnly: true,
        nativeSubagentRuntime: { model: { mode: 'custom', value: 'must-not-bypass' } },
      });
      setLarkAppId('app-managed-origin');
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      for (let i = 0; i < 64; i += 1) {
        const response = await postAttestation(handle.port, {
          sessionId: fixture.sessionId,
          channelId: CHANNEL,
          originCapability: CAPABILITY,
          nonce: (i + 1).toString(16).padStart(64, '0'),
        });
        expect(response.status, `attestation fill ${i}`).toBe(200);
        await response.arrayBuffer();
      }
      const path = `/api/sessions/${fixture.sessionId}/native-subagent-runtime`;
      const headers = nativeSubagentRuntimeCapabilityHeaders({
        capability: POLICY_CAPABILITY, method: 'POST', path, port: handle.port,
        sessionId: fixture.sessionId, larkAppId: 'app-managed-origin',
        bootInstanceId: workerPool.getDaemonBootId(), nonce: 'fe'.repeat(32),
      });
      const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}',
      });

      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ ok: false, error: 'too_many_attestations' });
    } finally {
      fixture.cleanup();
    }
  });

  it('rejects an oversized unauthenticated body before capability lookup and writes no proof', async () => {
    const fixture = installManagedOriginFixture();
    const nonce = 'f0'.repeat(32);
    try {
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const res = await postAttestation(handle.port, {
        sessionId: fixture.sessionId,
        channelId: CHANNEL,
        originCapability: CAPABILITY,
        nonce,
        padding: 'x'.repeat(3_000),
      });

      expect(res.status).toBe(413);
      expect(res.headers.get('connection')).toBe('close');
      expect(await res.json()).toEqual({ ok: false, error: 'body_too_large' });
      expect(existsSync(fixture.proofPath(nonce))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  });

  it('times out a slow partial unauthenticated body and writes no proof', async () => {
    const fixture = installManagedOriginFixture();
    const nonce = 'f1'.repeat(32);
    try {
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const result = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
        const req = httpRequest({
          host: '127.0.0.1',
          port: handle!.port,
          path: '/api/session-origin/attest',
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        }, res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(Buffer.from(chunk)));
          res.on('end', () => resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }));
        });
        req.once('error', reject);
        // Send a complete JSON value but deliberately omit the terminating
        // chunk, exercising the pre-auth slow-body deadline.
        req.write(JSON.stringify({
          sessionId: fixture.sessionId,
          channelId: CHANNEL,
          originCapability: CAPABILITY,
          nonce,
        }));
      });

      expect(result.status).toBe(408);
      expect(result.headers.connection).toBe('close');
      expect(JSON.parse(result.body)).toEqual({ ok: false, error: 'body_timeout' });
      expect(existsSync(fixture.proofPath(nonce))).toBe(false);
    } finally {
      fixture.cleanup();
    }
  }, 5_000);
});

describe('GET /api/bot-default-oncall — oncall chat counts', () => {
  it('reports live bindings (oncallChats) apart from the autobound tombstone list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-oncall-counts-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-oncall-counts-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = process.env.SESSION_DATA_DIR;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.SESSION_DATA_DIR = dir;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        // oc_live is still bound; the other two were unbound / released and only
        // remain in the "auto-bind already used" list.
        oncallChats: [{ chatId: 'oc_live', workingDir: dir }],
        allowedChatGroups: ['oc_grp'],
        defaultOncallAutoboundChats: ['oc_live', 'oc_unbound', 'oc_released'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      initSessionGroups(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const body = await (await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`)).json();
      expect(body).toMatchObject({
        autoboundChatCount: 3,
        oncallChatCount: 1,
        // Shared-bot advice inputs: oc_live / oc_grp are ordinary groups here.
        oncallSharedChatCount: 1,
        allowedChatGroupsCount: 1,
        allowedUsersCount: 0,
        effectiveSandboxMode: 'off',
      });

      // Once both ids are p2pMode='group' session groups, the counts feeding
      // the advice drop to zero (their oncall binding only pins a workingDir).
      registerSessionGroup('oc_live', { ownerOpenId: 'ou_owner', lastSessionId: 's1' });
      registerSessionGroup('oc_grp', { ownerOpenId: 'ou_owner', lastSessionId: 's2' });
      const body2 = await (await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`)).json();
      expect(body2).toMatchObject({ oncallChatCount: 1, oncallSharedChatCount: 0, allowedChatGroupsCount: 0 });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts live input held behind native rename in pendingTurnCount without changing residency', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-rename-backlog-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-rename-backlog-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const worker = { killed: false, connected: true } as any;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.SESSION_DATA_DIR = dir;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'traex',
      }]));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      const ds = {
        session: {
          sessionId: 'rename-hold', rootMessageId: 'om_root', chatId: 'oc_chat',
          title: 'A/B、C', status: 'active', createdAt: new Date().toISOString(), cliId: 'traex',
        },
        worker, workerPort: null, workerToken: null, larkAppId: appId,
        chatId: 'oc_chat', chatType: 'group', scope: 'thread', spawnedAt: Date.now(),
        lastMessageAt: Date.now(), hasHistory: true, lastScreenStatus: 'idle',
      } as any;
      workerPool.setActiveSessionsRegistry(new Map([['rename-hold', ds]]));
      workerPool.recordWorkerCliInputBacklog(worker, { pending: true });
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const read = async () => (await (await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`)).json());
      expect(await read()).toMatchObject({ pendingTurnCount: 1, residentSessionCount: 1 });

      workerPool.recordWorkerCliInputBacklog(worker, { pending: false });
      expect(await read()).toMatchObject({ pendingTurnCount: 0, residentSessionCount: 1 });
    } finally {
      workerPool.recordWorkerCliInputBacklog(worker, { pending: false });
      workerPool.setActiveSessionsRegistry(previousRegistry);
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks the advice inputs localSandboxApplies=false for a riff backend even with BOTMUX_SANDBOX on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-riff-advice-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-riff-advice-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevEnv = process.env.BOTMUX_SANDBOX;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.SESSION_DATA_DIR = dir;
      // The remote exemption wraps the whole resolution, including the env leg.
      process.env.BOTMUX_SANDBOX = 'oncall';
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'riff', backendType: 'riff',
        oncallChats: [{ chatId: 'oc_live', workingDir: dir }],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const body = await (await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`)).json();
      expect(body).toMatchObject({ localSandboxApplies: false, effectiveSandboxMode: 'off' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      if (prevEnv === undefined) delete process.env.BOTMUX_SANDBOX;
      else process.env.BOTMUX_SANDBOX = prevEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pairs a remote CLI id with its backend when backendType is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-riff-paired-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-riff-paired-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = process.env.SESSION_DATA_DIR;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.SESSION_DATA_DIR = dir;
      // cliId riff with NO backendType line (the natural config).
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'riff',
        oncallChats: [{ chatId: 'oc_live', workingDir: dir }],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const body = await (await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`)).json();
      expect(body).toMatchObject({ localSandboxApplies: false, effectiveSandboxMode: 'off' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks a herdr backend local but sandbox-incapable at the IPC route', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-herdr-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-herdr-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = process.env.SESSION_DATA_DIR;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.SESSION_DATA_DIR = dir;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code', backendType: 'herdr',
        oncallChats: [{ chatId: 'oc_live', workingDir: dir }],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const body = await (await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`)).json();
      expect(body).toMatchObject({ localSandboxApplies: true, sandboxCapable: false });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks a provably-remote mojo session non-local at the IPC route', async () => {    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-mojo-remote-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-mojo-remote-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = process.env.SESSION_DATA_DIR;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.SESSION_DATA_DIR = dir;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'mojo', backendType: 'mojo',
        mojo: { cloud: true, localDaemon: false },
        oncallChats: [{ chatId: 'oc_live', workingDir: dir }],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const body = await (await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`)).json();
      expect(body).toMatchObject({ localSandboxApplies: false, effectiveSandboxMode: 'off' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still resolves readIsolation to oncall in the typo-env fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-readiso-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-readiso-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevEnv = process.env.BOTMUX_SANDBOX;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.SESSION_DATA_DIR = dir;
      process.env.BOTMUX_SANDBOX = 'oncll';
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex', readIsolation: true,
        oncallChats: [{ chatId: 'oc_live', workingDir: dir }],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const body = await (await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`)).json();
      expect(body).toMatchObject({ localSandboxApplies: true, effectiveSandboxMode: 'oncall' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      if (prevEnv === undefined) delete process.env.BOTMUX_SANDBOX;
      else process.env.BOTMUX_SANDBOX = prevEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not die when BOTMUX_SANDBOX has a typo, falling back to the config-only mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-bad-env-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-bad-env-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevEnv = process.env.BOTMUX_SANDBOX;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.SESSION_DATA_DIR = dir;
      process.env.BOTMUX_SANDBOX = 'oncll';
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
        oncallChats: [{ chatId: 'oc_live', workingDir: dir }],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ effectiveSandboxMode: 'off', localSandboxApplies: true });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      if (prevEnv === undefined) delete process.env.BOTMUX_SANDBOX;
      else process.env.BOTMUX_SANDBOX = prevEnv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/bot-default-oncall — schedule host paths', () => {
  it('reports the validated Bot default and trusted file root without persisting either as extra bot config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-cwd-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-schedule-cwd-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = config.session.dataDir;
    try {
      process.env.BOTS_CONFIG = configPath;
      config.session.dataDir = join(dir, 'daemon-data');
      mkdirSync(join(dir, 'session-default'));
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        defaultWorkingDir: join(dir, 'session-default'),
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const response = await fetch(`${base}/api/bot-default-oncall`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        scheduleWorkingDir: join(dir, 'session-default'),
        schedulePreconditionFileRoot: join(
          config.session.dataDir,
          'schedule-preconditions',
          'trusted-files',
        ),
        defaultWorkingDir: join(dir, 'session-default'),
      });
      const persisted = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(persisted).not.toHaveProperty('scheduleWorkingDir');
      expect(persisted).not.toHaveProperty('schedulePreconditionFileRoot');
    } finally {
      if (handle) await handle.close();
      handle = null;
      config.session.dataDir = prevDataDir;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('native Lark slash-command routes — optional scope degradation', () => {
  async function withBot(
    run: (base: string, request: ReturnType<typeof vi.fn>) => Promise<void>,
    extraConfig: Record<string, unknown> = {},
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-native-slash-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-native-slash-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex', ...extraConfig }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      const request = vi.fn();
      if (extraConfig.apiOnly !== true) (botRegistry.getBotClient(appId) as any).request = request;
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      await run(`http://127.0.0.1:${handle.port}`, request);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('answers 200 + available:false (not an error) when the read scope is missing', async () => {
    await withBot(async (base, request) => {
      request.mockRejectedValue({ response: { status: 400, data: { code: 99991672, msg: 'Access denied' } } });
      const res = await fetch(`${base}/api/bot-slash-commands`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        ok: true,
        available: false,
        reason: 'missing_scope',
        missingScopes: ['application:app_slash_command:read'],
      });
      expect(body.permissionUrls.read).toContain('application%3Aapp_slash_command%3Aread');
      // The schema-derived catalog is still returned, read-only.
      expect(body.commands.length).toBeGreaterThan(0);
      expect(body.commands.every((c: any) => c.status === 'unknown' && c.source === 'botmux')).toBe(true);

      const sync = await fetch(`${base}/api/bot-slash-commands/sync`, { method: 'POST' });
      expect(sync.status).toBe(200);
      expect(await sync.json()).toMatchObject({ ok: false, available: false, reason: 'missing_scope' });
    });
  });

  it('reports not_enabled when the OpenAPI is absent for this tenant', async () => {
    await withBot(async (base, request) => {
      request.mockRejectedValue({ response: { status: 404, data: '404 page not found' } });
      const res = await fetch(`${base}/api/bot-slash-commands`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, available: false, reason: 'not_enabled', missingScopes: [] });
    });
  });

  it('surfaces a write-scope denial on sync-one as missing_scope, and rejects commands outside the catalog', async () => {
    await withBot(async (base, request) => {
      request.mockImplementation(async (payload: { method: string }) => (
        payload.method === 'GET'
          ? { code: 0, msg: 'success', data: { items: [] } }
          : Promise.reject({ response: { status: 400, data: { code: 99991672, msg: 'Access denied' } } })
      ));
      const res = await fetch(`${base}/api/bot-slash-commands/sync-one`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: '/help' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: false,
        available: true,
        error: 'missing_scope',
        missingScopes: ['application:app_slash_command:write'],
      });

      const outside = await fetch(`${base}/api/bot-slash-commands/sync-one`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: '/compact' }),
      });
      expect(outside.status).toBe(400);
      expect(await outside.json()).toMatchObject({ ok: false, error: 'slash_command_not_in_catalog' });
    });
  });

  it('core-only (apiOnly) bot: read-only core_only state, never resolves a Lark client, writes refused', async () => {
    await withBot(async base => {
      const clientSpy = vi.spyOn(botRegistry, 'getBotClient');
      const res = await fetch(`${base}/api/bot-slash-commands`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, available: false, reason: 'core_only', missingScopes: [] });
      expect(body.permissionUrls).toBeUndefined();
      expect(body.commands.length).toBeGreaterThan(0);
      expect(body.commands.every((c: any) => c.status === 'unknown')).toBe(true);

      for (const [path, init] of [
        ['/api/bot-slash-commands/sync', { method: 'POST' }],
        ['/api/bot-slash-commands/sync-one', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: '/help' }) }],
        ['/api/bot-slash-commands/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: '/help' }) }],
      ] as const) {
        const write = await fetch(`${base}${path}`, init as RequestInit);
        expect(write.status).toBe(200);
        expect(await write.json()).toMatchObject({ ok: false, available: false, reason: 'core_only' });
      }
      expect(clientSpy).not.toHaveBeenCalled();
      clientSpy.mockRestore();
    }, { apiOnly: true });
  });

  it('degrades on the v7 "lacks permission" envelope (99991640) for both query and write', async () => {
    await withBot(async (base, request) => {
      request.mockResolvedValue({ code: 99991640, msg: 'lacks permission' });
      const res = await fetch(`${base}/api/bot-slash-commands`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, available: false, reason: 'missing_scope' });

      request.mockImplementation(async (payload: { method: string }) => (
        payload.method === 'GET'
          ? { code: 0, msg: 'success', data: { items: [] } }
          : { code: 99991640, msg: 'lacks permission' }
      ));
      const write = await fetch(`${base}/api/bot-slash-commands/sync-one`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: '/help' }),
      });
      expect(write.status).toBe(200);
      expect(await write.json()).toMatchObject({
        ok: false,
        error: 'missing_scope',
        missingScopes: ['application:app_slash_command:write'],
      });
    });
  });

  it('maps bare HTTP 403/404 write rejections to missing_scope / not_enabled', async () => {
    await withBot(async (base, request) => {
      for (const [status, reason] of [[403, 'missing_scope'], [404, 'not_enabled']] as const) {
        request.mockImplementation(async (payload: { method: string }) => {
          if (payload.method === 'GET') return { code: 0, msg: 'success', data: { items: [] } };
          throw Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: 'nope' } });
        });
        const res = await fetch(`${base}/api/bot-slash-commands/sync-one`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ command: '/help' }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body).toMatchObject({ ok: false, error: reason, reason });
        expect(body.report.outcomes[0]).toMatchObject({ ok: false, httpStatus: status });
        expect(body.report.outcomes[0].uncertain).toBeUndefined();
      }
    });
  });

  it('keeps a confirmed write ok and exposes refreshError separately when the post-write refresh fails', async () => {
    await withBot(async (base, request) => {
      let wrote = false;
      request.mockImplementation(async (payload: { method: string }) => {
        if (payload.method === 'GET') {
          if (wrote) throw new Error('refresh ETIMEDOUT');
          return { code: 0, msg: 'success', data: { items: [] } };
        }
        wrote = true;
        return { code: 0, msg: 'success' };
      });
      const res = await fetch(`${base}/api/bot-slash-commands/sync-one`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: '/help' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, available: true, report: { created: 1, failed: 0 } });
      expect(body.refreshError).toContain('refresh ETIMEDOUT');
      expect(body.error).toBeUndefined();
    });
  });

  it('a thrown write mid-batch returns the accumulated report (not a read-failure 502)', async () => {
    await withBot(async (base, request) => {
      let posts = 0;
      request.mockImplementation(async (payload: { method: string }) => {
        if (payload.method === 'GET') return { code: 0, msg: 'success', data: { items: [] } };
        posts += 1;
        if (posts === 2) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        return { code: 0, msg: 'success' };
      });
      const res = await fetch(`${base}/api/bot-slash-commands/sync`, { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(false);
      expect(body.available).toBe(true);
      expect(body.report.failed).toBe(1);
      expect(body.report.created).toBe(posts - 1);
      expect(posts).toBeGreaterThan(2);
      expect(body.report.outcomes.filter((o: any) => o.uncertain)).toHaveLength(1);
    });
  });
});

describe('PUT /api/bot-card-prefs — Codex App clean history', () => {
  it('is default-off and persists explicit on/off changes immediately', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-codex-clean-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-codex-clean-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex-app',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.codexAppCleanInput).toBe(false);

      const on = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codexAppCleanInput: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, codexAppCleanInput: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].codexAppCleanInput).toBe(true);

      const off = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codexAppCleanInput: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, codexAppCleanInput: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].codexAppCleanInput).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — mid-turn replies (followUpReply)', () => {
  it('is default-off, persists only the explicit on value, and reads back through the bot payload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-follow-up-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-follow-up-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).followUpReply).toBe(false);
      const on = await put({ followUpReply: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, followUpReply: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].followUpReply).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).followUpReply).toBe(true);

      const off = await put({ followUpReply: false });
      expect(await off.json()).toMatchObject({ ok: true, followUpReply: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('followUpReply');
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pushes each change to this bot\'s running workers, which gate their replies on it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-follow-up-push-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-follow-up-push-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const worker = () => {
      const sent: unknown[] = [];
      return { sent, killed: false, send: (msg: unknown) => { sent.push(msg); return true; } };
    };
    const own = worker();
    const ownKilled = { ...worker(), killed: true };
    const otherBot = worker();
    const unregisterFollowUpReply = followUpReplyChange.registerFollowUpReplyChangeHandler((app, enabled) => {
      followUpReplyChange.broadcastFollowUpReplyToWorkers(workerPool.getActiveSessionsRegistry()?.values() ?? [], app, enabled);
    });
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      workerPool.setActiveSessionsRegistry(new Map<string, any>([
        ['s-own', { larkAppId: appId, worker: own }],
        ['s-own-killed', { larkAppId: appId, worker: ownKilled }],
        ['s-other', { larkAppId: 'some-other-app', worker: otherBot }],
      ]));
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const put = (body: unknown) => fetch(`http://127.0.0.1:${handle!.port}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      expect((await put({ followUpReply: true })).status).toBe(200);
      expect((await put({ followUpReply: false })).status).toBe(200);
      expect((await put({ goalStatusCard: true })).status).toBe(200);
      expect(own.sent).toEqual([
        { type: 'set_follow_up_reply', enabled: true },
        { type: 'set_follow_up_reply', enabled: false },
      ]);
      expect(ownKilled.sent).toEqual([]);
      expect(otherBot.sent).toEqual([]);
    } finally {
      unregisterFollowUpReply();
      workerPool.setActiveSessionsRegistry(undefined);
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — fold background updates (foldBackgroundUpdates)', () => {
  it('is default-on, persists only false, rejects non-booleans with 400, and broadcasts live updates to matching workers', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-fold-bg-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-fold-bg-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const worker = () => {
      const sent: unknown[] = [];
      return { sent, killed: false, connected: true, send: (msg: unknown) => { sent.push(msg); return true; } };
    };
    const own = worker();
    const ownKilled = { ...worker(), killed: true };
    const otherBot = worker();
    const unregister = foldBackgroundUpdatesChange.registerFoldBackgroundUpdatesChangeHandler((app, enabled) => {
      foldBackgroundUpdatesChange.broadcastFoldBackgroundUpdatesToWorkers(
        workerPool.getActiveSessionsRegistry()?.values() ?? [],
        app,
        enabled,
      );
    });
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      workerPool.setActiveSessionsRegistry(new Map<string, any>([
        ['s-own', { larkAppId: appId, worker: own, session: { sessionId: 's-own', status: 'active' } }],
        ['s-own-killed', { larkAppId: appId, worker: ownKilled, session: { sessionId: 's-own-killed', status: 'active' } }],
        ['s-other', { larkAppId: 'some-other-app', worker: otherBot, session: { sessionId: 's-other', status: 'active' } }],
      ]));
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).foldBackgroundUpdates).toBe(true);

      const bad = await put({ foldBackgroundUpdates: 'yes' });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ ok: false, error: 'invalid_fold_background_updates' });

      const off = await put({ foldBackgroundUpdates: false });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, foldBackgroundUpdates: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].foldBackgroundUpdates).toBe(false);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).foldBackgroundUpdates).toBe(false);

      const on = await put({ foldBackgroundUpdates: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, foldBackgroundUpdates: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('foldBackgroundUpdates');

      // Unrelated preference toggle must not broadcast set_fold_background_updates.
      expect((await put({ goalStatusCard: true })).status).toBe(200);

      expect(own.sent).toEqual([
        { type: 'set_fold_background_updates', enabled: false },
        { type: 'set_fold_background_updates', enabled: true },
      ]);
      expect(ownKilled.sent).toEqual([]);
      expect(otherBot.sent).toEqual([]);
    } finally {
      unregister();
      workerPool.setActiveSessionsRegistry(undefined);
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — streaming card auto title (streamingCardAutoTitle)', () => {
  it('is default-off, persists only true, and rejects non-booleans with 400', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-auto-title-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-auto-title-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const own = { larkAppId: appId, cliAutoTitleControl: { trigger: vi.fn() }, session: { sessionId: 's-title-own' } };
    const other = { larkAppId: 'some-other-app', cliAutoTitleControl: { trigger: vi.fn() }, session: { sessionId: 's-title-other' } };
    const repaint = vi.fn();
    const unregister = streamingCardAutoTitleChange.registerStreamingCardAutoTitleChangeHandler(app => {
      streamingCardAutoTitleChange.broadcastStreamingCardAutoTitleChange(
        workerPool.getActiveSessionsRegistry()?.values() ?? [], app, repaint,
      );
    });
    workerPool.setActiveSessionsRegistry(new Map<string, any>([
      ['s-title-own', own], ['s-title-own-alias', own], ['s-title-other', other],
    ]));
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'antigravity' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).streamingCardAutoTitle).toBe(false);

      const bad = await put({ streamingCardAutoTitle: 'yes' });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ ok: false, error: 'invalid_streaming_card_auto_title' });

      const on = await put({ streamingCardAutoTitle: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, streamingCardAutoTitle: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].streamingCardAutoTitle).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).streamingCardAutoTitle).toBe(true);

      const off = await put({ streamingCardAutoTitle: false });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, streamingCardAutoTitle: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('streamingCardAutoTitle');

      // ON starts a read and OFF invalidates it; both directions repaint the
      // same active session once despite duplicate registry aliases.
      expect(own.cliAutoTitleControl.trigger).toHaveBeenCalledTimes(2);
      expect(other.cliAutoTitleControl.trigger).not.toHaveBeenCalled();
      expect(repaint.mock.calls).toEqual([[own], [own]]);
      expect((await put({ goalStatusCard: true })).status).toBe(200);
      expect(own.cliAutoTitleControl.trigger).toHaveBeenCalledTimes(2);
      expect(repaint).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
      workerPool.setActiveSessionsRegistry(previousRegistry);
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — closed card privacy', () => {
  it('rejects malformed values atomically, persists both choices and returns them after card-off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-closed-privacy-'));
    const path = join(dir, 'bots.json');
    const appId = 'test-closed-privacy-app';
    const previous = process.env.BOTS_CONFIG;
    const fields = ['hideClosedCardWorkingDir', 'hideClosedCardResumeCommand'] as const;
    let releaseWrite = () => {};
    try {
      process.env.BOTS_CONFIG = path;
      writeFileSync(path, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'fixture', cliId: 'codex' }]));
      loadBotConfigs().forEach(registerBot);
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const read = () => JSON.parse(readFileSync(path, 'utf8'))[0];
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ hideClosedCardWorkingDir: false, hideClosedCardResumeCommand: false });
      for (const field of fields) {
        const before = read();
        const bad = await put({ hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true, [field]: 'true' });
        expect(bad.status).toBe(400);
        expect(read()).toEqual(before);
      }
      let entered!: () => void;
      const reached = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { releaseWrite = resolve; });
      const rename = fsp.rename;
      const renameSpy = vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
        if (String(to) === path) { entered(); await held; }
        return rename(from, to);
      });
      const saving = put({ hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true });
      await reached;
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ cardVisibilityWritePending: true });
      releaseWrite();
      const saved = await saving;
      renameSpy.mockRestore();
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true });
      expect(read()).toMatchObject({ hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true });
      expect(read()).not.toHaveProperty('cardVisibilityWritePending');
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ cardVisibilityWritePending: false });
      expect((await put({ disableStreamingCard: true })).status).toBe(200);
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ disableStreamingCard: true, hideClosedCardWorkingDir: true, hideClosedCardResumeCommand: true });
      expect((await put({ hideClosedCardWorkingDir: false })).status).toBe(200);
      expect(read()).not.toHaveProperty('hideClosedCardWorkingDir');
      expect(read().hideClosedCardResumeCommand).toBe(true);
    } finally {
      releaseWrite();
      await handle?.close();
      handle = null;
      if (previous === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — goal status card', () => {
  it('is default-off and persists only the explicit on value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-goal-card-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-goal-card-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).goalStatusCard).toBe(false);
      const on = await put({ goalStatusCard: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, goalStatusCard: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].goalStatusCard).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).goalStatusCard).toBe(true);

      const off = await put({ goalStatusCard: false });
      expect(await off.json()).toMatchObject({ ok: true, goalStatusCard: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('goalStatusCard');
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — folded layout', () => {
  it('defaults to folded, persists classic layout and rejects malformed values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-folded-layout-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-folded-layout-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).streamingCardFoldedLayout).toBe(true);
      const off = await put({ streamingCardFoldedLayout: false });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, streamingCardFoldedLayout: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].streamingCardFoldedLayout).toBe(false);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).streamingCardFoldedLayout).toBe(false);
      const disk = readFileSync(configPath, 'utf-8');
      const invalid = await put({ streamingCardFoldedLayout: 'false', privateCard: true });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: 'invalid_streaming_card_folded_layout' });
      expect(readFileSync(configPath, 'utf-8')).toBe(disk);
      const on = await put({ streamingCardFoldedLayout: true });
      expect(await on.json()).toMatchObject({ ok: true, streamingCardFoldedLayout: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('streamingCardFoldedLayout');
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.each(['claudeEffortApplyNow', 'claudeAdvisorButton'] as const)('PUT /api/bot-card-prefs — %s', (key) => {
  it('is off by default, persists only on, and reaches the live bot', async () => {
    const dir = mkdtempSync(join(tmpdir(), `dashboard-ipc-${key}-`));
    const configPath = join(dir, 'bots.json');
    const appId = `test-${key}-app`;
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const shown = async () => (await (await fetch(`${base}/api/bot-default-oncall`)).json())[key];

      expect(await shown()).toBe(false);
      const on = await put({ [key]: true });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, [key]: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0][key]).toBe(true);
      expect(getBot(appId).config[key]).toBe(true);
      expect(await shown()).toBe(true);

      const off = await put({ [key]: false });
      expect(await off.json()).toMatchObject({ ok: true, [key]: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty(key);
      expect(getBot(appId).config[key]).toBeUndefined();
      expect(await shown()).toBe(false);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — Codex browser bridge', () => {
  it('persists the default-off toggle and rejects incompatible sandbox config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-codex-browser-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-codex-browser-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex-app',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.codexBrowser).toBe(false);

      const on = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codexBrowser: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, codexBrowser: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].codexBrowser).toBe(true);

      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ codexBrowserAutoApproveOrigins: false });
      const approvalOn = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codexBrowserAutoApproveOrigins: true }),
      });
      expect(approvalOn.status).toBe(200);
      expect(await approvalOn.json()).toMatchObject({ codexBrowserAutoApproveOrigins: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].codexBrowser)
        .toMatchObject({ enabled: true, autoApproveOrigins: true });
      expect(getBot(appId).config.codexBrowser?.autoApproveOrigins).toBe(true);
      const malformed = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codexBrowserAutoApproveOrigins: 'true' }),
      });
      expect(malformed.status).toBe(400);

      const off = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codexBrowser: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, codexBrowser: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].codexBrowser).toBeUndefined();

      const disabledBridge = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codexBrowserAutoApproveOrigins: true }),
      });
      expect(disabledBridge.status).toBe(409);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].codexBrowser).toBeUndefined();

      getBot(appId).config.sandbox = true;
      const conflict = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ codexBrowser: true }),
      });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ ok: false, error: 'codex_browser_config_conflict' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects reverse sandbox/read-isolation conflicts and clears browser config when switching Agent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-codex-browser-reverse-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-codex-browser-reverse-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex-app',
        codexBrowser: { enabled: true, family: 'edge', pluginRoot: '/tmp/codex-browser-plugin' },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const sandbox = await fetch(`${base}/api/bot-sandbox`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      expect(sandbox.status).toBe(409);
      expect(await sandbox.json()).toMatchObject({ error: 'codex_browser_config_conflict' });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('sandbox');

      const readIsolation = await sandboxStore.persistBotReadIsolation(appId, true);
      expect(readIsolation).toEqual({ ok: false, reason: 'codex_browser_config_conflict' });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('readIsolation');

      const switchAgent = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'claude-code', model: '' }),
      });
      expect(switchAgent.status).toBe(200);
      expect(await switchAgent.json()).toMatchObject({ codexBrowserCleared: true });
      const persisted = JSON.parse(readFileSync(configPath, 'utf8'))[0];
      expect(persisted.cliId).toBe('claude-code');
      expect(persisted).not.toHaveProperty('codexBrowser');
      expect(getBot(appId).config.codexBrowser).toBeUndefined();
      expect(() => loadBotConfigs()).not.toThrow();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — autoStartExcludedChats', () => {
  it('validates IDs, normalizes duplicates, exposes saved values and supports clearing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-exclusions-'));
    const prev = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = join(dir, 'bots.json');
      writeFileSync(process.env.BOTS_CONFIG, JSON.stringify([{ larkAppId: 'app_exclusions', larkAppSecret: 'secret', cliId: 'claude-code' }]));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId('app_exclusions');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const save = (ids: unknown) => fetch(`${base}/api/bot-card-prefs`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ autoStartExcludedChats: ids }) });
      expect((await save([' oc_one ', 'oc_one', 'oc_two'])).status).toBe(200);
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ autoStartExcludedChats: ['oc_one', 'oc_two'] });
      for (const invalid of ['oc_one', [42], ['om_message'], ['oc_']]) expect((await save(invalid)).status).toBe(400);
      expect(getBot('app_exclusions').config.autoStartExcludedChats).toEqual(['oc_one', 'oc_two']);
      expect((await save([])).status).toBe(200);
      expect(getBot('app_exclusions').config.autoStartExcludedChats).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — topicStartConfirm', () => {
  it('round-trips the default-off switch and ignores non-boolean writes fail-closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-topic-start-confirm-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-topic-start-confirm-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code',
      }]));
      loadBotConfigs().forEach((config: any) => registerBot(config));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (value: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ topicStartConfirm: value }),
      });

      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ topicStartConfirm: false });
      const on = await put(true);
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, topicStartConfirm: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].topicStartConfirm).toBe(true);
      expect(getBot(appId).config.topicStartConfirm).toBe(true);

      const off = await put(false);
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, topicStartConfirm: false });
      expect('topicStartConfirm' in JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toBe(false);
      expect(getBot(appId).config.topicStartConfirm).toBeUndefined();

      const invalid = await put('yes');
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
      expect('topicStartConfirm' in JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toBe(false);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — autoInviteOwnerOnGroupAdd', () => {
  it('is default-on, persists explicit false, and rejects non-boolean values fail-closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-invite-owner-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-invite-owner-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.autoInviteOwnerOnGroupAdd).toBe(true);

      const off = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoInviteOwnerOnGroupAdd: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, autoInviteOwnerOnGroupAdd: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].autoInviteOwnerOnGroupAdd).toBe(false);
      expect(getBot(appId).config.autoInviteOwnerOnGroupAdd).toBe(false);

      const on = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoInviteOwnerOnGroupAdd: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, autoInviteOwnerOnGroupAdd: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].autoInviteOwnerOnGroupAdd).toBeUndefined();

      // Whitelist is fail-closed: a non-boolean value is dropped silently, while
      // a valid sibling field in the same body still persists.
      const mixed = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoInviteOwnerOnGroupAdd: 'yes', autoStartOnNewTopic: true }),
      });
      expect(mixed.status).toBe(200);
      const mixedJson = await mixed.json();
      const mixedEntry = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(Object.prototype.hasOwnProperty.call(mixedEntry, 'autoInviteOwnerOnGroupAdd')).toBe(false);
      expect(mixedEntry.autoStartOnNewTopic).toBe(true);
      expect(mixedJson.autoInviteOwnerOnGroupAdd).toBe(true);

      // Restore the sibling field (default false → key cleared); must not touch
      // the invite-owner default.
      const restore = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoStartOnNewTopic: false }),
      });
      expect(restore.status).toBe(200);

      // A body containing only the invalid non-boolean value has no valid fields.
      const invalidOnly = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoInviteOwnerOnGroupAdd: 1 }),
      });
      expect(invalidOnly.status).toBe(400);
      expect(await invalidOnly.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
      expect(Object.prototype.hasOwnProperty.call(
        JSON.parse(readFileSync(configPath, 'utf-8'))[0],
        'autoInviteOwnerOnGroupAdd',
      )).toBe(false);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — legacy CoT preferences', () => {
  it('accepts legacy toggle requests and prefers an explicit canonical toggle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-reply-modes-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-reply-modes-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
      }]));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-card-prefs`;
      for (const [patch, enabled] of [
        [{ thinkingCard: false }, false],
        [{ privateCard: true }, false],
        [{ thinkingCard: false, cotEnabled: true }, true],
      ] as const) {
        const result = await fetch(url, {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
        });
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ ok: true, cotEnabled: enabled });
        expect(loadBotConfigs()[0].cotEnabled !== false).toBe(enabled);
      }
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — two reply modes', () => {
  it('accepts default and unified modes and rejects the retired final-only option', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-reply-modes-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-reply-modes-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
      }]));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-card-prefs`;
      for (const mode of ['unified', 'legacy']) {
        const result = await fetch(url, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ replyCardMode: mode }),
        });
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ ok: true, replyCardMode: mode });
        expect(getBot(appId).config.replyCardMode).toBe(mode === 'legacy' ? undefined : mode);
      }
      const retired = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replyCardMode: 'final-only' }),
      });
      expect(retired.status).toBe(400);
      expect(await retired.json()).toMatchObject({ error: 'invalid_reply_card_mode' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].replyCardMode).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — streaming card buttons', () => {
  it('persists known button ids canonically, clears them, and rejects unknown ids', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-streaming-buttons-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-streaming-buttons-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.hiddenStreamingCardButtons).toEqual([]);

      const set = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hiddenStreamingCardButtons: ['close', 'terminal', 'close'] }),
      });
      expect(set.status).toBe(200);
      expect(await set.json()).toMatchObject({
        ok: true,
        hiddenStreamingCardButtons: ['terminal', 'close'],
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].hiddenStreamingCardButtons)
        .toEqual(['terminal', 'close']);

      const clear = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hiddenStreamingCardButtons: [] }),
      });
      expect(clear.status).toBe(200);
      expect(await clear.json()).toMatchObject({ ok: true, hiddenStreamingCardButtons: [] });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].hiddenStreamingCardButtons).toBeUndefined();

      const bogus = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hiddenStreamingCardButtons: ['terminal', 'unknown'] }),
      });
      expect(bogus.status).toBe(400);
      expect(await bogus.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-reply-delivery — 最终回复投递方式', () => {
  async function withBot(
    cliId: string,
    run: (base: string, configPath: string, appId: string) => Promise<void>,
    extraConfig: Record<string, unknown> = {},
  ): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-reply-delivery-'));
    const configPath = join(dir, 'bots.json');
    const appId = `test-reply-delivery-${cliId}`;
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId, ...extraConfig }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      await run(`http://127.0.0.1:${handle.port}`, configPath, appId);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const put = (base: string, replyDelivery: unknown) => fetch(`${base}/api/bot-reply-delivery`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ replyDelivery }),
  });
  const persisted = (configPath: string) => JSON.parse(readFileSync(configPath, 'utf-8'))[0];

  it('topic unavailable policy defaults to legacy and persists both choices with immediate readback', async () => {
    await withBot('codex', async (base, configPath, appId) => {
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ topicUnavailablePolicy: 'legacy' });
      const setPolicy = (value: unknown) => fetch(`${base}/api/bot-topic-unavailable-policy`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topicUnavailablePolicy: value }),
      });
      for (const policy of ['stop', 'legacy']) {
        const response = await setPolicy(policy);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true, topicUnavailablePolicy: policy });
        expect(persisted(configPath).topicUnavailablePolicy).toBe(policy);
        expect(getBot(appId).config.topicUnavailablePolicy).toBe(policy);
        expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ topicUnavailablePolicy: policy });
      }
      for (const invalid of ['unknown', undefined, null, 0, {}, []]) {
        expect((await setPolicy(invalid)).status).toBe(400);
      }
      for (const body of ['null', '[]', '3', '{']) {
        const invalid = await fetch(`${base}/api/bot-topic-unavailable-policy`, {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body,
        });
        expect(invalid.status).toBe(400);
      }
      expect(persisted(configPath).topicUnavailablePolicy).toBe('legacy');
    });
  });

  it('claude-code: GET 生效值缺省 send（按需显式开启），PUT transcript / send 都落盘，PUT 空串 unset 回缺省', async () => {
    await withBot('claude-code', async (base, configPath, appId) => {
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: true });
      expect('replyDelivery' in persisted(configPath)).toBe(false);

      // transcript：opt-in，显式落盘。
      const on = await put(base, 'transcript');
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, replyDelivery: 'transcript', replyDeliveryDefault: 'send' });
      expect(persisted(configPath).replyDelivery).toBe('transcript');
      expect(getBot(appId).config.replyDelivery).toBe('transcript');
      const afterOn = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(afterOn).toMatchObject({ replyDelivery: 'transcript', replyDeliveryDefault: 'send', replyDeliverySupported: true });

      // send：显式退回也落盘（与缺省同值，但意图是钉住，不靠缺省兜）。
      const off = await put(base, 'send');
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, replyDelivery: 'send', replyDeliveryDefault: 'send' });
      expect(persisted(configPath).replyDelivery).toBe('send');
      expect(getBot(appId).config.replyDelivery).toBe('send');

      // '' / 未知值删 key，回缺省 send。
      const cleared = await put(base, '');
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ ok: true, replyDelivery: 'send', replyDeliveryDefault: 'send' });
      expect('replyDelivery' in persisted(configPath)).toBe(false);
      expect(getBot(appId).config.replyDelivery).toBeUndefined();
    });
  });

  it('cursor: GET 缺省 send/supported，PUT transcript 落盘（#932 起普通 spawn 也有转写采集）', async () => {
    await withBot('cursor', async (base, configPath, appId) => {
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: true });
      expect('replyDelivery' in persisted(configPath)).toBe(false);

      const on = await put(base, 'transcript');
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, replyDelivery: 'transcript', replyDeliveryDefault: 'send' });
      expect(persisted(configPath).replyDelivery).toBe('transcript');
      expect(getBot(appId).config.replyDelivery).toBe('transcript');

      const off = await put(base, 'send');
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, replyDelivery: 'send' });
      expect(persisted(configPath).replyDelivery).toBe('send');
    });
  });

  it('hermes + oncall: state.db 无宿主挂载，GET 生效值与缺省均为 send、开关 unsupported', async () => {
    await withBot('hermes', async (base, configPath) => {
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: false });
      expect('replyDelivery' in persisted(configPath)).toBe(false);
    }, { sandbox: 'oncall' });
  });

  it.each(['opencode', 'opencode2'])('%s + oncall + custom XDG_DATA_HOME：GET 回 send/unsupported，PUT transcript 不落盘', async cliId => {
    await withBot(cliId, async (base, configPath) => {
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: false });
      const rejected = await put(base, 'transcript');
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ ok: false, error: 'reply_delivery_unsupported' });
      expect('replyDelivery' in persisted(configPath)).toBe(false);
    }, { sandbox: 'oncall', env: { XDG_DATA_HOME: '/custom/data' } });
  });

  it('antigravity（无转写采集）: GET 缺省 send、开关 unsupported', async () => {
    await withBot('antigravity', async (base, configPath) => {
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: false });
      expect('replyDelivery' in persisted(configPath)).toBe(false);
    });
  });

  it('doubao: GET 缺省 transcript/supported（共享常驻 service 进程下 send 归属不可靠），PUT send 显式落盘可退回', async () => {
    await withBot('doubao', async (base, configPath, appId) => {
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({ replyDelivery: 'transcript', replyDeliveryDefault: 'transcript', replyDeliverySupported: true });
      expect('replyDelivery' in persisted(configPath)).toBe(false);

      const off = await put(base, 'send');
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, replyDelivery: 'send', replyDeliveryDefault: 'transcript' });
      expect(persisted(configPath).replyDelivery).toBe('send');
      expect(getBot(appId).config.replyDelivery).toBe('send');

      // '' 清 key，回到 doubao 的缺省 transcript（而不是通用缺省 send）。
      const cleared = await put(base, '');
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ ok: true, replyDelivery: 'transcript', replyDeliveryDefault: 'transcript' });
      expect('replyDelivery' in persisted(configPath)).toBe(false);
    });
  });

  it('doubao + scratch: GET 生效值回落 send、缺省值仍 transcript、开关 unsupported，PUT transcript 4xx（#2828 静默边）', async () => {
    await withBot('doubao', async (base) => {
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'transcript', replyDeliverySupported: false });

      const rejected = await put(base, 'transcript');
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ ok: false, error: 'reply_delivery_unsupported' });

      // 显式 send 在 scratch 下仍可写（doubao scratch 回旧行为，不静默）。
      const send = await put(base, 'send');
      expect(send.status).toBe(200);
      expect(await send.json()).toMatchObject({ ok: true, replyDelivery: 'send', replyDeliveryDefault: 'transcript' });
    }, { sandbox: 'scratch' });
  });

  it('antigravity: 只有零注入转写，PUT transcript 4xx reply_delivery_unsupported 且不落盘，PUT send 落盘', async () => {
    await withBot('antigravity', async (base, configPath, appId) => {
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({ replyDelivery: 'send', replyDeliveryDefault: 'send', replyDeliverySupported: false });

      const rejected = await put(base, 'transcript');
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ ok: false, error: 'reply_delivery_unsupported' });
      expect('replyDelivery' in persisted(configPath)).toBe(false);
      expect(getBot(appId).config.replyDelivery).toBeUndefined();

      // send 在不支持的 CLI 上仍可写，同样显式落盘。
      const send = await put(base, 'send');
      expect(send.status).toBe(200);
      expect(await send.json()).toMatchObject({ ok: true, replyDelivery: 'send', replyDeliveryDefault: 'send' });
      expect(persisted(configPath).replyDelivery).toBe('send');
    });
  });

  it('bad JSON body → 400 bad_json', async () => {
    await withBot('claude-code', async (base) => {
      const res = await fetch(`${base}/api/bot-reply-delivery`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{not json',
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: 'bad_json' });
    });
  });
});

describe('PUT /api/bot-card-prefs — 入群执行命令', () => {
  it('persists toggle + command, rejects an unparsable command', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-join-cmd-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-join-cmd-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    let handle: Awaited<ReturnType<typeof startIpcServer>> | null = null;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      const ok = await put({ groupJoinCommand: 'bash /opt/on-join.sh', groupJoinCommandEnabled: true });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ ok: true, groupJoinCommandEnabled: true, groupJoinCommand: 'bash /opt/on-join.sh' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ groupJoinCommandEnabled: true, groupJoinCommand: 'bash /opt/on-join.sh' });

      const get = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(get).toMatchObject({ groupJoinCommandEnabled: true, groupJoinCommand: 'bash /opt/on-join.sh' });

      const bad = await put({ groupJoinCommand: 'bash "unterminated' });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ ok: false, error: 'invalid_group_join_command' });
      expect(getBot(appId).config.groupJoinCommand).toBe('bash /opt/on-join.sh');
    } finally {
      if (handle) await handle.close();
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — 入群 seed 文案与内置默认一致时不落盘', () => {
  // 编辑态软预填把「当前生效的内置默认」直接填进输入框，所以一次顺手的保存会把
  // bot 从「跟随动态默认」钉死成「锁定这一版文案」（升级不再跟上、切 locale 仍发
  // 旧语言那句），而 UI 上两种状态几乎无法区分。归一化必须发生在写盘之前。
  it('归一化：等于内置默认 → 存空（跟随默认）；真自定义 → 原样落盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-join-seed-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-join-seed-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      // 服务端自报当前 locale 下的内置默认，避免把文案字面量写死在断言里
      // （改文案 / 换 locale 都不该让这条用例失真）。
      const oncall = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      const builtin: string = oncall.autoStartOnGroupJoinSeedDefault;
      expect(typeof builtin).toBe('string');
      expect(builtin.length).toBeGreaterThan(0);

      const putSeed = async (autoStartOnGroupJoinSeed: string) => {
        const r = await fetch(`${base}/api/bot-card-prefs`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoStartOnGroupJoinSeed }),
        });
        expect(r.status).toBe(200);
        return r.json();
      };
      const persisted = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0].autoStartOnGroupJoinSeed;

      // 1) 软预填原样回存（内容 === 内置默认）→ 视作未自定义，键不落盘。
      expect(await putSeed(builtin)).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: '' });
      expect(persisted()).toBeUndefined();
      expect(getBot(appId).config.autoStartOnGroupJoinSeed).toBeUndefined();

      // 2) 真正的自定义文案照常落盘（归一化不能误伤这一侧）。
      const custom = `${builtin} —— 值班中`;
      expect(await putSeed(custom)).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: custom });
      expect(persisted()).toBe(custom);
      expect(getBot(appId).config.autoStartOnGroupJoinSeed).toBe(custom);

      // 3) 已自定义后再存一次软预填值 → 清回跟随默认（与「恢复默认」同义）。
      expect(await putSeed(builtin)).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: '' });
      expect(persisted()).toBeUndefined();

      // 4) 仅首尾空白之差也算「等于默认」，否则一个不可见空格就把 bot 钉死。
      await putSeed(custom);
      expect(persisted()).toBe(custom);
      expect(await putSeed(`  ${builtin}  `)).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: '' });
      expect(persisted()).toBeUndefined();

      // 5) GET 之后 bot locale 被改掉（/config lang 立即生效、不发 bots.changed，
      //    本页不会重拉），页面里的软预填仍是旧语言那句。此时保存必须仍判为
      //    「未自定义」——否则 accidental pin 只是从「任何时候」收窄成 locale
      //    时序窗口，而窗口内钉死的还是一句用户没打算自定义的旧语言文案。
      const { localeForBot, t } = await import('../src/i18n/index.js');
      const before = localeForBot(appId);
      getBot(appId).config.lang = before === 'en' ? 'zh' : 'en';
      try {
        const switched = t('daemon.auto_start_join_seed', undefined, localeForBot(appId));
        expect(switched).not.toBe(builtin); // 前提：两种 locale 的默认确实不同
        const r = await fetch(`${base}/api/bot-card-prefs`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          // 前端提交的是页面当时预填的旧语言默认 + 它自报的 seedDefault
          body: JSON.stringify({
            autoStartOnGroupJoinSeed: builtin,
            autoStartOnGroupJoinSeedDefault: builtin,
          }),
        });
        expect(r.status).toBe(200);
        expect(await r.json()).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: '' });
        expect(persisted()).toBeUndefined();

        // 同一时序下，真正的自定义文案仍须原样落盘（修法不能顺手放行一切）。
        const stillCustom = `${builtin} —— 切 locale 后仍是自定义`;
        const r2 = await fetch(`${base}/api/bot-card-prefs`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            autoStartOnGroupJoinSeed: stillCustom,
            autoStartOnGroupJoinSeedDefault: builtin,
          }),
        });
        expect(r2.status).toBe(200);
        expect(persisted()).toBe(stillCustom);
        await putSeed(switched); // 清回跟随默认，避免污染后续断言
        expect(persisted()).toBeUndefined();
      } finally {
        getBot(appId).config.lang = before;
      }

      // 6) 旧客户端兼容：请求体完全不带 seedDefault（旧前端 / 脚本 / curl）时，
      //    退回「与服务端当刻默认比较」，行为与引入该字段之前一致。
      const legacyPut = async (v: string) => {
        const r = await fetch(`${base}/api/bot-card-prefs`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoStartOnGroupJoinSeed: v }),
        });
        expect(r.status).toBe(200);
        return r.json();
      };
      expect(await legacyPut(builtin)).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: '' });
      expect(persisted()).toBeUndefined();
      expect(await legacyPut(custom)).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: custom });
      expect(persisted()).toBe(custom);
      // 旧客户端清空（空串）仍是「恢复默认」，不因新分支改变语义。
      expect(await legacyPut('')).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: '' });
      expect(persisted()).toBeUndefined();

      // 7) seedDefault 是非字符串（脏输入）时不得抛错，按缺失处理。
      //    seed 必须【不等于】服务端默认，否则 `||` 左侧先为真就短路，右侧那次
      //    presentedDefault.trim() 根本不求值，这一格就测不到脏输入（实测过：
      //    用 builtin 当 seed 时，去掉 typeof 守卫仍然全绿）。
      const dirty = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoStartOnGroupJoinSeed: custom, autoStartOnGroupJoinSeedDefault: 42 }),
      });
      expect(dirty.status).toBe(200);
      expect(await dirty.json()).toMatchObject({ ok: true, autoStartOnGroupJoinSeed: custom });
      expect(persisted()).toBe(custom);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — pin streaming card', () => {
  it('is default-off, preserves unrelated partial patches, and rejects non-boolean writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-pin-streaming-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-pin-streaming-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.pinStreamingCard).toBe(false);

      const on = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinStreamingCard: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, pinStreamingCard: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].pinStreamingCard).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).pinStreamingCard).toBe(true);

      const unrelated = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ silentTurnReactions: true }),
      });
      expect(unrelated.status).toBe(200);
      expect(await unrelated.json()).toMatchObject({
        ok: true,
        silentTurnReactions: true,
        pinStreamingCard: true,
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].pinStreamingCard).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).pinStreamingCard).toBe(true);

      const off = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinStreamingCard: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, pinStreamingCard: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].pinStreamingCard).toBeUndefined();
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).pinStreamingCard).toBe(false);

      const bogus = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinStreamingCard: 'true' }),
      });
      expect(bogus.status).toBe(400);
      expect(await bogus.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns promptly even when hot reconciliation throws or remains pending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-pin-streaming-async-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-pin-streaming-async-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const change = await import('../src/services/pin-streaming-card-change.js');
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const disposeThrow = change.registerPinStreamingCardChangeHandler(() => {
        throw new Error('reconcile failed after write');
      });
      const throwRes = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinStreamingCard: true }),
      });
      disposeThrow();
      expect(throwRes.status).toBe(200);
      expect(await throwRes.json()).toMatchObject({ ok: true, pinStreamingCard: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].pinStreamingCard).toBe(true);

      let release!: () => void;
      const disposePending = change.registerPinStreamingCardChangeHandler(() => {
        void new Promise<void>((resolve) => { release = resolve; });
      });
      const pendingRes = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pinStreamingCard: false }),
      });
      disposePending();
      expect(pendingRes.status).toBe(200);
      expect(await pendingRes.json()).toMatchObject({ ok: true, pinStreamingCard: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].pinStreamingCard).toBeUndefined();
      release();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — summary memory', () => {
  it('surfaces the persisted memory toggle and path in the Bot Defaults refresh payload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-summary-memory-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-summary-memory-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({
        summaryMemory: false,
        summaryMemoryPath: 'summary.md',
      });

      const on = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          summaryMemory: true,
          summaryMemoryPath: 'docs/summary.md',
        }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({
        ok: true,
        summaryMemory: true,
        summaryMemoryPath: 'docs/summary.md',
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({
        summaryMemory: true,
        summaryMemoryPath: 'docs/summary.md',
      });

      const refreshed = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(refreshed).toMatchObject({
        summaryMemory: true,
        summaryMemoryPath: 'docs/summary.md',
      });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — senderTag (<sender> 注入开关)', () => {
  it('defaults ON, persists only an explicit false, and clears the key when turned back on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-sender-tag-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-sender-tag-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      // Absent key ⇒ ON, so an untouched bot keeps injecting the tag.
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ senderTag: true });

      const off = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ senderTag: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, senderTag: false });
      // Only the non-default state is written to disk.
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ senderTag: false });
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ senderTag: false });

      const on = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ senderTag: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, senderTag: true });
      // Back to default ⇒ the key is REMOVED rather than stored as true, so
      // bots.json stays free of redundant defaults.
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].senderTag).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — hideLocalAddresses (飞书回复隐藏开发机地址)', () => {
  it('defaults off, persists only an explicit true and applies it to the next reply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-local-address-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-local-address-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const evidence = '日志在 /opt/app/logs/error.log';
    const put = (base: string, value: unknown) => fetch(`${base}/api/bot-card-prefs`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hideLocalAddresses: value }),
    });
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ hideLocalAddresses: false });
      expect(sanitizeLocalAddressText(evidence, localAddressContextForBot(appId))).toBe(evidence);

      const on = await put(base, true);
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, hideLocalAddresses: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ hideLocalAddresses: true });
      expect(sanitizeLocalAddressText(evidence, localAddressContextForBot(appId))).not.toContain('/opt/app/logs');

      // A non-boolean is not coerced into a value.
      expect((await put(base, 'yes')).status).toBe(400);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ hideLocalAddresses: true });

      const off = await put(base, false);
      expect(await off.json()).toMatchObject({ ok: true, hideLocalAddresses: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('hideLocalAddresses');
      expect(sanitizeLocalAddressText(evidence, localAddressContextForBot(appId))).toBe(evidence);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — senderTagHideEmail (<sender> 注入开关)', () => {
  it('defaults off and persists hiding independently of the master switch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-sender-tag-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-sender-tag-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }, { larkAppId: 'email-other-app', larkAppSecret: 'secret', cliId: 'codex' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ senderTagHideEmail: false });

      const enabled = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ senderTagHideEmail: true }),
      });
      expect(enabled.status).toBe(200);
      expect(await enabled.json()).toMatchObject({ ok: true, senderTagHideEmail: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ senderTagHideEmail: true });
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ senderTagHideEmail: true });

      expect(getBot(appId).config.senderTagHideEmail).toBe(true);
      expect(loadBotConfigs()[0].senderTagHideEmail).toBe(true);
      expect(getBot('email-other-app').config.senderTagHideEmail).toBeUndefined();
      expect(loadBotConfigs()[1].senderTagHideEmail).toBeUndefined();
      for (const senderTag of [false, true]) {
        const response = await fetch(`${base}/api/bot-card-prefs`, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ senderTag }),
        });
        expect(await response.json()).toMatchObject({ senderTag, senderTagHideEmail: true });
      }

      const disabled = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ senderTagHideEmail: false }),
      });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toMatchObject({ ok: true, senderTagHideEmail: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].senderTagHideEmail).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-grant-prefs — scheduleCreateByTalkers (对话用户自建定时任务)', () => {
  it('surfaces it in the Bot Defaults payload, persists explicit on/off and drops non-booleans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-talker-schedules-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-talker-schedules-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).scheduleCreateByTalkers).toBe(false);

      const on = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scheduleCreateByTalkers: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, scheduleCreateByTalkers: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].scheduleCreateByTalkers).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).scheduleCreateByTalkers).toBe(true);
      // The schedule routes read the live registry, so the write must land there too.
      expect(getBot(appId).config.scheduleCreateByTalkers).toBe(true);

      const off = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scheduleCreateByTalkers: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, scheduleCreateByTalkers: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].scheduleCreateByTalkers).toBeUndefined();
      expect(getBot(appId).config.scheduleCreateByTalkers).toBeUndefined();

      const bogus = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scheduleCreateByTalkers: 'yes' }),
      });
      expect(bogus.status).toBe(400);
      expect(await bogus.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-grant-prefs — workflowAutoApproveHumanGates (定时工作流自动审批)', () => {
  it('surfaces it in the Bot Defaults payload, persists explicit on/off and drops non-booleans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-scheduled-workflow-gates-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-scheduled-workflow-gates-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).workflowAutoApproveHumanGates).toBe(false);

      const on = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflowAutoApproveHumanGates: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, workflowAutoApproveHumanGates: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].workflowAutoApproveHumanGates).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).workflowAutoApproveHumanGates).toBe(true);
      // The schedule routes read the live registry, so the write must land there too.
      expect(getBot(appId).config.workflowAutoApproveHumanGates).toBe(true);

      const off = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflowAutoApproveHumanGates: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, workflowAutoApproveHumanGates: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].workflowAutoApproveHumanGates).toBeUndefined();
      expect(getBot(appId).config.workflowAutoApproveHumanGates).toBeUndefined();

      const bogus = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workflowAutoApproveHumanGates: 'yes' }),
      });
      expect(bogus.status).toBe(400);
      expect(await bogus.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-grant-prefs — autoApprovePermissionRequests (Claude 终端权限自动允许)', () => {
  it('surfaces it in Bot Defaults payload, persists sparse on/off to bots.json and rejects non-booleans', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-auto-approve-perm-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-auto-approve-perm-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
        workingDir: '/tmp/keep-me',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).autoApprovePermissionRequests).toBe(false);

      const on = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoApprovePermissionRequests: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, autoApprovePermissionRequests: true });
      const diskOn = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(diskOn.autoApprovePermissionRequests).toBe(true);
      expect(diskOn.workingDir).toBe('/tmp/keep-me');
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).autoApprovePermissionRequests).toBe(true);
      expect(getBot(appId).config.autoApprovePermissionRequests).toBe(true);

      const off = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoApprovePermissionRequests: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, autoApprovePermissionRequests: false });
      const diskOff = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(diskOff.autoApprovePermissionRequests).toBeUndefined();
      expect(diskOff.workingDir).toBe('/tmp/keep-me');
      expect(getBot(appId).config.autoApprovePermissionRequests).toBeUndefined();

      const bogus = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autoApprovePermissionRequests: 'true' }),
      });
      expect(bogus.status).toBe(400);
      expect(await bogus.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists autoApprovePermissionRequests=true when trusted Desktop POST /api/asks/answer chooses allow_always', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-desktop-allow-always-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-desktop-allow-always-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const askBroker = await import('../src/core/ask-broker.js');
    const claudeHook = (await import('../src/core/ask-hook/claude-code.js')).default;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const base = `http://127.0.0.1:${handle.port}`;

      askBroker._resetForTest();
      let sentAskId = '';
      askBroker.setCardDispatcher({
        async send(ask) {
          sentAskId = ask.askId;
          return { messageId: 'om_desktop_perm' };
        },
      });
      const parsed = claudeHook.parsePermissionRequest!({
        hook_event_name: 'PermissionRequest',
        permission_mode: 'bypassPermissions',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf "$tmp_dir"' },
      })!;
      const wait = askBroker.registerAsk({
        larkAppId: appId,
        chatId: 'oc_chat',
        rootMessageId: 'om_root',
        sessionId: 'sess_desktop_perm',
        originKind: 'hook',
        questions: parsed.questions,
        timeoutMs: 60_000,
      });
      await Promise.resolve();
      await Promise.resolve();

      const desktopAns = await fetch(`${base}/api/asks/answer`, {
        method: 'POST',
        headers: {
          ...trustedHostHeaders('POST', '/api/asks/answer', handle.port),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ askId: sentAskId, selections: [['allow_always']], by: 'desktop' }),
      });
      expect(desktopAns.status).toBe(200);
      expect(await wait).toMatchObject({ kind: 'answered', answers: [['allow_always']] });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].autoApprovePermissionRequests).toBe(true);
      expect(getBot(appId).config.autoApprovePermissionRequests).toBe(true);
    } finally {
      askBroker._resetForTest();
      setIpcAuthSecret(undefined);
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-grant-prefs — p2pOpen (私聊对话全开)', () => {
  it('surfaces it in the Bot Defaults payload and persists explicit on/off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-p2p-open-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-p2p-open-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.p2pOpen).toBe(false);

      const on = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ p2pOpen: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, p2pOpen: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].p2pOpen).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).p2pOpen).toBe(true);

      const off = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ p2pOpen: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, p2pOpen: false });
      // Off = key deleted (缺省即关闭)，bots.json 保持干净。
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].p2pOpen).toBeUndefined();

      // Non-boolean must not reach the store: it is dropped, so a body carrying
      // only a bogus p2pOpen is rejected as "no valid fields" (no silent write).
      const bogus = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ p2pOpen: 'yes' }),
      });
      expect(bogus.status).toBe(400);
      expect(await bogus.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].p2pOpen).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-grant-prefs — trustSameOwnerBots (信任同一 owner 的同机 Bot)', () => {
  it('is on in the Bot Defaults payload by default, persists an explicit off and drops the key when back on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-same-owner-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-same-owner-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).trustSameOwnerBots).toBe(true);

      const off = await put({ trustSameOwnerBots: false });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, trustSameOwnerBots: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].trustSameOwnerBots).toBe(false);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).trustSameOwnerBots).toBe(false);

      const on = await put({ trustSameOwnerBots: true });
      expect(await on.json()).toMatchObject({ ok: true, trustSameOwnerBots: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].trustSameOwnerBots).toBeUndefined();

      const bogus = await put({ trustSameOwnerBots: 'off' });
      expect(bogus.status).toBe(400);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].trustSameOwnerBots).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-grant-prefs — grantDelegateBots (委托授权外部 bot 名单)', () => {
  it('is empty in the Bot Defaults payload by default, persists a normalized list and drops the key on clear', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-delegate-bots-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-delegate-bots-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (body: unknown) => fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).grantDelegateBots).toEqual([]);

      const set = await put({ grantDelegateBots: [' ou_platform_bot ', '', 'cli_platform', 'ou_platform_bot'] });
      expect(set.status).toBe(200);
      expect(await set.json()).toMatchObject({ ok: true, grantDelegateBots: ['ou_platform_bot', 'cli_platform'] });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].grantDelegateBots).toEqual(['ou_platform_bot', 'cli_platform']);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).grantDelegateBots).toEqual(['ou_platform_bot', 'cli_platform']);

      // null 与 [] 都是清空；空名单不写盘。
      const cleared = await put({ grantDelegateBots: null });
      expect(await cleared.json()).toMatchObject({ ok: true, grantDelegateBots: [] });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].grantDelegateBots).toBeUndefined();

      // 非字符串数组整体拒绝（没有其它可用字段时 400），盘上不留痕。
      const bogus = await put({ grantDelegateBots: 'ou_platform_bot' });
      expect(bogus.status).toBe(400);
      const bogusItems = await put({ grantDelegateBots: ['ou_ok', 42] });
      expect(bogusItems.status).toBe(400);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].grantDelegateBots).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-grant-prefs — grantRequestToOwnerDm (申请卡转投 owner 私聊)', () => {
  it('surfaces it in the Bot Defaults payload and persists explicit on/off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-owner-dm-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-owner-dm-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        allowedUsers: ['ou_owner'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.grantRequestToOwnerDm).toBe(false);

      const on = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grantRequestToOwnerDm: true }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({ ok: true, grantRequestToOwnerDm: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].grantRequestToOwnerDm).toBe(true);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).grantRequestToOwnerDm).toBe(true);

      const off = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grantRequestToOwnerDm: false }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, grantRequestToOwnerDm: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].grantRequestToOwnerDm).toBeUndefined();

      expect(initial.p2pDeniedReply).toBeNull();
      for (const [sent, stored] of [['请到群里找我', '请到群里找我'], [null, null]] as const) {
        const saved = await fetch(`${base}/api/bot-grant-prefs`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ p2pDeniedReply: sent }),
        });
        expect(await saved.json()).toMatchObject({ ok: true, p2pDeniedReply: stored });
        expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).p2pDeniedReply).toBe(stored);
      }

      const bogus = await fetch(`${base}/api/bot-grant-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grantRequestToOwnerDm: 'on' }),
      });
      expect(bogus.status).toBe(400);
      expect(await bogus.json()).toMatchObject({ ok: false, error: 'no_valid_fields' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].grantRequestToOwnerDm).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT/GET /api/message-listeners/:chatId — disabled draft persistence (Bug2: 二刷消失)', () => {
  it('persists a disabled listener that still has a prompt, and GET returns it after reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-listener-draft-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-listener-draft-app';
    const chatId = 'oc_draft_chat';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      // Save with the toggle OFF but a real prompt typed in — the exact action
      // that used to silently drop everything.
      const put = await fetch(`${base}/api/message-listeners/${chatId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false, name: '告警监听草稿', prompt: '分析命中的告警消息' }),
      });
      expect(put.status).toBe(200);
      const putBody = await put.json();
      expect(putBody).toMatchObject({ ok: true });
      expect(putBody.listener).toMatchObject({ enabled: false, prompt: '分析命中的告警消息', name: '告警监听草稿' });

      // It must survive on disk (this is what the reload reads back).
      const persisted = JSON.parse(readFileSync(configPath, 'utf-8'))[0].messageListeners?.[chatId];
      expect(persisted).toBeTruthy();
      expect(persisted.enabled).toBe(false);
      expect(persisted.prompt).toBe('分析命中的告警消息');

      // GET (the "二刷" / reload) returns the draft, not null.
      const get = await (await fetch(`${base}/api/message-listeners/${chatId}`)).json();
      expect(get.listener).toMatchObject({ enabled: false, prompt: '分析命中的告警消息', name: '告警监听草稿' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears the entry when a disabled update carries a blank prompt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-listener-clear-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-listener-clear-app';
    const chatId = 'oc_clear_chat';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude',
        messageListeners: {
          [chatId]: { enabled: true, prompt: '旧配置', messagePolicy: { scope: 'top_level' }, replyPolicy: { mode: 'thread', sessionMode: 'per_message' } },
        },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const put = await fetch(`${base}/api/message-listeners/${chatId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false, prompt: '   ' }),
      });
      expect(put.status).toBe(200);
      expect(await put.json()).toMatchObject({ ok: true, listener: null });
      // Entry removed from disk, and (being the only one) messageListeners dropped.
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].messageListeners).toBeUndefined();
      const get = await (await fetch(`${base}/api/message-listeners/${chatId}`)).json();
      expect(get.listener).toBeNull();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/group-message-listeners/:chatId — the answer is what the group now runs', () => {
  const appId = 'test-group-listener-app';
  const chatId = 'oc_group_listener_chat';
  const ownRule = { mode: 'custom', listener: { enabled: true, prompt: '本群规则' } };

  async function withDaemon(entry: Record<string, unknown>, run: (base: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-group-listener-'));
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = join(dir, 'bots.json');
      writeFileSync(process.env.BOTS_CONFIG, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude', ...entry }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      await run(`http://127.0.0.1:${handle.port}`);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const put = (base: string, body: unknown) => fetch(`${base}/api/group-message-listeners/${chatId}`, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  it('rejects preflight configuration for non-Codex bots and global listener rules', async () => {
    const listener = {
      enabled: true, prompt: 'Handle the report',
      senderPolicy: { mode: 'all_except_excluded' },
      preflight: { enabled: true, prompt: 'Accept actionable reports' },
    };
    await withDaemon({}, async base => {
      const group = await put(base, { mode: 'custom', listener });
      expect(group.status).toBe(400);
      expect(await group.json()).toMatchObject({ error: 'preflight_codex_required' });
      const global = await fetch(`${base}/api/global-message-listener`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(listener),
      });
      expect(global.status).toBe(400);
      expect(await global.json()).toMatchObject({ error: 'preflight_group_only' });
      expect(findMessageListenerForChat(getBot(appId), chatId)).toBeUndefined();
    });
  });

  it('keeps a custom rule saved switched off with no prompt, so the group stays off the global rule', async () => {
    await withDaemon({
      globalMessageListener: { enabled: true, prompt: '全局规则' },
      groupMessageListenerOverrides: { [chatId]: ownRule },
    }, async base => {
      const res = await put(base, { mode: 'custom', listener: { enabled: false, prompt: '', contentPolicy: { includeKeywords: ['告警'] } } });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, mode: 'custom', listener: { enabled: false, prompt: '', contentPolicy: { includeKeywords: ['告警'] } } });
      expect(await (await fetch(`${base}/api/group-message-listeners/${chatId}`)).json()).toMatchObject({ mode: 'custom', listener: { enabled: false, prompt: '' } });
      expect(findMessageListenerForChat(getBot(appId), chatId)).toBeUndefined();
      expect(findMessageListenerForChat(getBot(appId), 'oc_inheriting_chat')?.prompt).toBe('全局规则');

      // A restart reads the same paused rule back from bots.json.
      __testOnly_resetBotRegistry();
      loadBotConfigs().forEach((c: any) => registerBot(c));
      expect(getBot(appId).config.groupMessageListenerOverrides?.[chatId]).toMatchObject({ mode: 'custom', listener: { enabled: false, prompt: '' } });
      expect(findMessageListenerForChat(getBot(appId), chatId)).toBeUndefined();
    });
  });

  it('counts a paused custom rule as configured on GET /api/groups, apart from the active flag', async () => {
    await withDaemon({
      groupMessageListenerOverrides: { [chatId]: { mode: 'custom', listener: { enabled: false, prompt: '暂停的规则' } } },
    }, async base => {
      const spy = vi.spyOn(groupsStore, 'listChats').mockResolvedValue([
        { chatId, name: 'paused' },
        { chatId: 'oc_group_listener_plain', name: 'plain' },
      ]);
      try {
        const body = await (await fetch(`${base}/api/groups`)).json();
        expect(body.chats.map((chat: any) => [chat.chatId, chat.hasMessageListener, chat.hasMessageListenerConfig])).toEqual([
          [chatId, false, true],
          ['oc_group_listener_plain', false, false],
        ]);
      } finally { spy.mockRestore(); }
    });
  });

  it.each([
    ['custom, on', { mode: 'custom', listener: { enabled: true, prompt: '新规则' } }],
    ['custom, off with a prompt', { mode: 'custom', listener: { enabled: false, prompt: '新规则' } }],
    ['custom, off with no prompt', { mode: 'custom', listener: { enabled: false, prompt: '' } }],
    ['disabled', { mode: 'disabled' }],
    ['inherit', { mode: 'inherit' }],
  ])('answers "%s" with what a re-read returns', async (_name, body) => {
    await withDaemon({ groupMessageListenerOverrides: { [chatId]: ownRule } }, async base => {
      const answer = await (await put(base, body)).json();
      const reread = await (await fetch(`${base}/api/group-message-listeners/${chatId}`)).json();
      expect(answer).toMatchObject({ ok: true, mode: reread.mode });
      if (reread.mode === 'custom') expect(answer.listener).toEqual(reread.listener);
    });
  });

  // What a group-page save leaves in bots.json: the rule plus its legacy shadow,
  // which a restart loads into memory for the poller and the no-override fallback.
  const savedFromGroupPage = { groupMessageListenerOverrides: { [chatId]: ownRule }, messageListeners: { [chatId]: ownRule.listener } };

  it('leaves the legacy DELETE route clearing the rule, for the running daemon too', async () => {
    await withDaemon(savedFromGroupPage, async base => {
      expect((await fetch(`${base}/api/message-listeners/${chatId}`, { method: 'DELETE' })).status).toBe(200);
      expect(await (await fetch(`${base}/api/group-message-listeners/${chatId}`)).json()).toMatchObject({ mode: 'inherit', listener: null });
      expect(findMessageListenerForChat(getBot(appId), chatId)).toBeUndefined();
    });
  });

  it('pauses the rule for the running daemon too, so a later legacy clear cannot bring it back', async () => {
    await withDaemon(savedFromGroupPage, async base => {
      expect((await put(base, { mode: 'custom', listener: { enabled: false, prompt: '' } })).status).toBe(200);
      // The poller reads this row; a stale enabled copy keeps the paused group polled.
      expect(getBot(appId).config.messageListeners?.[chatId]).toMatchObject({ enabled: false, prompt: '' });
      expect((await fetch(`${base}/api/message-listeners/${chatId}`, { method: 'DELETE' })).status).toBe(200);
      expect(findMessageListenerForChat(getBot(appId), chatId)).toBeUndefined();
    });
  });
});

describe('PUT /api/bot-card-prefs — reply-card usage display mode', () => {
  it('defaults to streaming and persists explicit footer/off changes immediately', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-usage-display-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-usage-display-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.usageDisplay).toBe('streaming');
      expect(initial).toMatchObject({ usageSupported: true, usageQuotaSupported: false });
      const priorRegistry = workerPool.getActiveSessionsRegistry();
      const row = (id: string, larkAppId: string, backendType: string, status: string, cliId?: string) => ({
        larkAppId, session: { sessionId: id, status, cliId, backendType },
      });
      const disallowed = new Map<string, any>([
        ['other-app', row('other-app', 'cli_other', 'pty', 'active', 'claude-code')],
        ['remote', row('remote', appId, 'remote-runner', 'active', 'claude-code')],
        ['closed', row('closed', appId, 'pty', 'closed', 'claude-code')],
      ]);
      try {
        workerPool.setActiveSessionsRegistry(disallowed);
        expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
          .toMatchObject({ usageQuotaSupported: false });
        workerPool.setActiveSessionsRegistry(new Map([...disallowed, ['local', row('local', appId, 'pty', 'active', 'claude-code')]]));
        expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
          .toMatchObject({ usageSupported: true, usageQuotaSupported: true });

        // /cli stores a pre-launch selection here while session.cliId is still unset.
        const pendingSelection = row('pending-selection', appId, 'pty', 'active');
        workerPool.setActiveSessionsRegistry(new Map([['pending-selection', {
          ...pendingSelection,
          session: {
            ...pendingSelection.session,
            cliLaunchSnapshot: { state: 'pending', cliId: 'claude-code' },
          },
        }]]));
        expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
          .toMatchObject({ usageSupported: true, usageQuotaSupported: true });

        const bot = getBot(appId);
        const priorConfig = bot.config;
        try {
          workerPool.setActiveSessionsRegistry(new Map());
          for (const cliId of ['claude-code', 'antigravity'] as const) {
            bot.config = { ...priorConfig, cliId };
            expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
              .toMatchObject({ usageSupported: true, usageQuotaSupported: true });
          }
        } finally {
          bot.config = priorConfig;
        }
      } finally {
        workerPool.setActiveSessionsRegistry(priorRegistry);
      }

      const footer = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ usageDisplay: 'footer' }),
      });
      expect(footer.status).toBe(200);
      expect(await footer.json()).toMatchObject({ ok: true, usageDisplay: 'footer' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].usageDisplay).toBe('footer');
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ usageDisplay: 'footer' });

      // Back to the default 'streaming' → key dropped, GET reflects the default.
      const streaming = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ usageDisplay: 'streaming' }),
      });
      expect(streaming.status).toBe(200);
      expect(await streaming.json()).toMatchObject({ ok: true, usageDisplay: 'streaming' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].usageDisplay).toBeUndefined();
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ usageDisplay: 'streaming' });

      // 'off' persists verbatim.
      const off = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ usageDisplay: 'off' }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, usageDisplay: 'off' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].usageDisplay).toBe('off');

      // showUsageQuota defaults to true, persists explicit false, drops key on true, rejects non-boolean.
      expect(initial.showUsageQuota).toBe(true);
      const quotaOff = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ showUsageQuota: false }),
      });
      expect(quotaOff.status).toBe(200);
      expect(await quotaOff.json()).toMatchObject({ ok: true, showUsageQuota: false });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].showUsageQuota).toBe(false);
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ showUsageQuota: false });

      const quotaBad = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ showUsageQuota: 'off' }),
      });
      expect(quotaBad.status).toBe(400);
      expect(await quotaBad.json()).toMatchObject({ ok: false, error: 'invalid_show_usage_quota' });

      const quotaOn = await fetch(`${base}/api/bot-card-prefs`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ showUsageQuota: true }),
      });
      expect(quotaOn.status).toBe(200);
      expect(await quotaOn.json()).toMatchObject({ ok: true, showUsageQuota: true });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].showUsageQuota).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('lark-cli binding setting survives dashboard refresh', () => {
  it.each([undefined, true, false])('reads the saved setting after toggling (initial=%s)', async initial => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-lark-binding-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'cli_binding_refresh';
    const previousConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'codex',
        ...(initial === undefined ? {} : { larkToolBinding: initial }),
      }]));
      loadBotConfigs().forEach((entry: any) => registerBot(entry));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const readDefaults = async () => {
        const response = await fetch(`${base}/api/bot-default-oncall`);
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await readDefaults()).toHaveProperty('larkToolBinding', initial !== false);

      for (const enabled of [false, true]) {
        const saved = await fetch(`${base}/api/bot-lark-tool-binding`, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });
        expect(saved.status).toBe(200);
        expect(await saved.json()).toMatchObject({ ok: true, larkToolBinding: enabled });
        expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].larkToolBinding !== false).toBe(enabled);
        expect(getBot(appId).config.larkToolBinding !== false).toBe(enabled);
        const refreshed = await readDefaults();
        expect(refreshed).toHaveProperty('larkToolBinding', enabled);
        expect(botDefaultsPayload({ larkAppId: appId }, refreshed).larkToolBinding).toBe(enabled);
      }
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (previousConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT + GET /api/bot-auto-avoid-approval — 卡审批自动避开开关刷新回显', () => {
  it.each([undefined, false, true] as const)('persists and echoes autoAvoidApproval (initial=%s)', async initial => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-auto-avoid-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'cli_auto_avoid_refresh';
    const previousConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code',
        ...(initial === undefined ? {} : { autoAvoidApproval: initial }),
      }]));
      loadBotConfigs().forEach((entry: any) => registerBot(entry));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const readDefaults = async () => {
        const response = await fetch(`${base}/api/bot-default-oncall`);
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await readDefaults()).toHaveProperty('autoAvoidApproval', initial !== false);

      for (const enabled of [false, true]) {
        const saved = await fetch(`${base}/api/bot-auto-avoid-approval`, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });
        expect(saved.status).toBe(200);
        expect(await saved.json()).toMatchObject({ ok: true, autoAvoidApproval: enabled });
        const persisted = JSON.parse(readFileSync(configPath, 'utf8'))[0];
        if (enabled) expect(persisted.autoAvoidApproval).toBeUndefined();
        else expect(persisted.autoAvoidApproval).toBe(false);
        expect(getBot(appId).config.autoAvoidApproval !== false).toBe(enabled);
        const refreshed = await readDefaults();
        expect(refreshed).toHaveProperty('autoAvoidApproval', enabled);
        expect(botDefaultsPayload({ larkAppId: appId }, refreshed).autoAvoidApproval).toBe(enabled);
      }
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (previousConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT + GET /api/bot-session-key-proof — 会话密钥证明默认关，开关即时回显', () => {
  it.each([undefined, false, true] as const)('persists and echoes sessionKeyProof (initial=%s)', async initial => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-session-key-proof-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'cli_session_key_proof';
    const previousConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'claude-code',
        ...(initial === undefined ? {} : { sessionKeyProof: initial }),
      }]));
      loadBotConfigs().forEach((entry: any) => registerBot(entry));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const readDefaults = async () => {
        const response = await fetch(`${base}/api/bot-default-oncall`);
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(!!botDefaultsPayload({ larkAppId: appId }, await readDefaults()).sessionKeyProof).toBe(initial === true);

      for (const enabled of [true, false]) {
        const saved = await fetch(`${base}/api/bot-session-key-proof`, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });
        expect(saved.status).toBe(200);
        expect(await saved.json()).toMatchObject({ ok: true, sessionKeyProof: enabled });
        const persisted = JSON.parse(readFileSync(configPath, 'utf8'))[0];
        expect(persisted.sessionKeyProof === true).toBe(enabled);
        expect(getBot(appId).config.sessionKeyProof === true).toBe(enabled);
        const refreshed = await readDefaults();
        expect(!!botDefaultsPayload({ larkAppId: appId }, refreshed).sessionKeyProof).toBe(enabled);
      }
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (previousConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previousConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT + GET /api/bot-trigger-user-auth — 开关刷新回显', () => {
  it('turning it on echoes the normalized policy back through GET /api/bot-default-oncall', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-trigger-user-auth-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-trigger-user-auth-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'must-not-leak',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      // Unset → null. The dashboard toggle renders that as off; an omitted key
      // would be indistinguishable from "the daemon forgot", which is the bug.
      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toHaveProperty('triggerUserAuth');
      expect(initial.triggerUserAuth).toBeNull();

      const on = await fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
        }),
      });
      expect(on.status).toBe(200);
      expect(await on.json()).toMatchObject({
        ok: true,
        triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
      });
      // Persisted as a real OBJECT, not a JSON string. A string here is silently
      // catastrophic: `config.triggerUserAuth?.enabled` is undefined so the
      // credential boundary never actually engages, and the next daemon restart
      // refuses to load bots.json at all ("must be an object").
      const persisted = JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth;
      expect(typeof persisted).toBe('object');
      expect(persisted).toMatchObject({ enabled: true, tools: ['lark-cli'] });
      // The in-memory hot update has to be an object too — this is what every
      // spawn path reads via `getBot(...).config.triggerUserAuth?.enabled`.
      expect(getBot(appId).config.triggerUserAuth).toMatchObject({ enabled: true });
      // And the written file must still load: a config a restart cannot parse
      // would take the whole daemon down, not just this one bot's toggle.
      expect(() => loadBotConfigs()).not.toThrow();

      // The regression: a page refresh reloads from this aggregate, so the whole
      // policy (not just `enabled`) has to survive the round trip.
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).triggerUserAuth)
        .toMatchObject({ enabled: true, tools: ['lark-cli'] });

      // Omitted `tools` normalizes to every tool — the echo must show the
      // effective value, not the sparse body the dashboard sent.
      const allTools = await fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ triggerUserAuth: { enabled: true } }),
      });
      expect(allTools.status).toBe(200);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).triggerUserAuth)
        .toMatchObject({ enabled: true, tools: ['lark-cli', 'bytedcli'] });

      // null clears → key dropped from disk, GET back to null (off).
      const off = await fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ triggerUserAuth: null }),
      });
      expect(off.status).toBe(200);
      expect(await off.json()).toMatchObject({ ok: true, triggerUserAuth: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth).toBeUndefined();
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).triggerUserAuth).toBeNull();

      // The secret must never ride along in the aggregate the browser reads.
      const payload = await (await fetch(`${base}/api/bot-default-oncall`)).text();
      expect(payload).not.toContain('must-not-leak');
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps stored capabilities when an older Dashboard tab saves without them', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-trigger-user-auth-capabilities-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-trigger-user-auth-capabilities-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
        triggerUserAuth: { enabled: true, capabilities: ['bytecloud'] },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (triggerUserAuth: object) => fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ triggerUserAuth }),
      });
      const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth;

      expect((await put({ enabled: true, credentialSource: 'local' })).status).toBe(200);
      expect(stored()).toMatchObject({ capabilities: ['bytecloud'], credentialSource: 'local' });
      expect(getBot(appId).config.triggerUserAuth?.tools).toEqual(['bytedcli']);

      const credentialSource = { default: 'platform', 'lark-user': 'local' };
      const split = await put({ enabled: true, credentialSource });
      expect(split.status).toBe(200);
      expect(await split.json()).toMatchObject({ triggerUserAuth: { credentialSource } });
      expect(stored().credentialSource).toEqual(credentialSource);
      expect(await (await fetch(`${base}/api/bot-trigger-user-auth-status`)).json()).toMatchObject({
        policy: { credentialSource },
        credentialSource: 'platform',
        credentialSources: { 'lark-user': 'local', bytecloud: 'platform' },
      });

      expect((await put({ enabled: true, capabilities: ['lark-user', 'meego'] })).status).toBe(200);
      expect(stored()).toMatchObject({ capabilities: ['lark-user', 'meego'], credentialSource });
      expect(getBot(appId).config.triggerUserAuth?.tools).toEqual(['lark-cli', 'bytedcli']);
      // `tools` is derived from `capabilities`, so it is not stored next to them.
      expect(stored()).not.toHaveProperty('tools');

      expect((await put({ enabled: true, credentialSource: { meego: 'platform' } })).status).toBe(400);
      // An invalid capability is refused and leaves the stored policy alone.
      expect((await put({ enabled: true, capabilities: ['bits'] })).status).toBe(400);
      expect(stored()).toMatchObject({ capabilities: ['lark-user', 'meego'], credentialSource });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('saving a legacy tools-only config unchanged in its capabilities keeps it legacy; changing them writes the list', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-trigger-user-auth-legacy-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-trigger-user-auth-legacy-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
        triggerUserAuth: { enabled: true, tools: ['bytedcli'] },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (triggerUserAuth: object) => fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ triggerUserAuth }),
      });
      const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth;
      // What the page sends for an unrelated save: the derived capabilities of the legacy config.
      expect((await put({ enabled: true, capabilities: ['bytecloud', 'meego'], delegateOnMention: false })).status).toBe(200);
      expect(stored()).toMatchObject({ tools: ['bytedcli'], delegateOnMention: false });
      expect(stored()).not.toHaveProperty('capabilities');
      expect(larkUserNative(getBot(appId).config.triggerUserAuth)).toBe(false);
      // A real change of the capabilities is an explicit choice.
      expect((await put({ enabled: true, capabilities: ['bytecloud'] })).status).toBe(200);
      expect(stored()).toMatchObject({ capabilities: ['bytecloud'] });
      expect(larkUserNative(getBot(appId).config.triggerUserAuth)).toBe(true);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a save drops the legacy fallback value of the config it replaces', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-trigger-user-auth-fallback-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-trigger-user-auth-fallback-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
        triggerUserAuth: { enabled: true, tools: ['bytedcli'], fallback: 'none' },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      expect((await fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ triggerUserAuth: { enabled: true, capabilities: ['bytecloud', 'meego'] } }),
      })).status).toBe(200);
      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth;
      expect(stored).not.toHaveProperty('fallback');
      expect(stored).not.toHaveProperty('legacyFallback');
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores delegateOnMention only when the Dashboard turns it off, and drops it again when turned back on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-trigger-user-auth-delegate-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-trigger-user-auth-delegate-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
        triggerUserAuth: { enabled: true, tools: ['bytedcli'], gitHost: 'code.example.com' },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (delegateOnMention: boolean) => fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ triggerUserAuth: { enabled: true, tools: ['bytedcli'], delegateOnMention } }),
      });
      const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth;

      expect((await put(false)).status).toBe(200);
      expect(stored()).toMatchObject({ delegateOnMention: false, gitHost: 'code.example.com' });
      expect(getBot(appId).config.triggerUserAuth?.delegateOnMention).toBe(false);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).triggerUserAuth)
        .toMatchObject({ delegateOnMention: false });

      // An older Dashboard bundle saves without the key: the stored `false`
      // must survive, never fall back to the default (on).
      expect((await fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ triggerUserAuth: { enabled: true, tools: ['bytedcli'] } }),
      })).status).toBe(200);
      expect(stored()).toMatchObject({ delegateOnMention: false });

      // On is the default: the key leaves bots.json instead of storing `true`,
      // and a merge with the stored `false` cannot keep it off.
      expect((await put(true)).status).toBe(200);
      expect(stored()).not.toHaveProperty('delegateOnMention');
      expect(stored()).toMatchObject({ gitHost: 'code.example.com' });
      expect(getBot(appId).config.triggerUserAuth).not.toHaveProperty('delegateOnMention');
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stores allowTalkPrincipal only when turned on and preserves it across older saves', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-trigger-user-auth-talk-principal-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-trigger-user-auth-talk-principal-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
        triggerUserAuth: { enabled: true, tools: ['bytedcli'], gitHost: 'code.example.com' },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const put = (triggerUserAuth: unknown) => fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ triggerUserAuth }),
      });
      const stored = () => JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth;

      expect((await put({ enabled: true, tools: ['bytedcli'], allowTalkPrincipal: true })).status).toBe(200);
      expect(stored()).toMatchObject({ allowTalkPrincipal: true, gitHost: 'code.example.com' });
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).triggerUserAuth)
        .toMatchObject({ allowTalkPrincipal: true });

      // An older Dashboard bundle omits the field; the server merge must keep it.
      expect((await put({ enabled: true, tools: ['bytedcli'] })).status).toBe(200);
      expect(stored()).toMatchObject({ allowTalkPrincipal: true });

      // Turning it off sends false; the parser stores only explicit true.
      expect((await put({ enabled: true, tools: ['bytedcli'], allowTalkPrincipal: false })).status).toBe(200);
      expect(stored()).not.toHaveProperty('allowTalkPrincipal');
      expect(stored()).toMatchObject({ gitHost: 'code.example.com' });

      await put({ enabled: true, tools: ['bytedcli'], allowTalkPrincipal: true });
      const invalid = await put({ enabled: true, tools: ['bytedcli'], allowTalkPrincipal: 'yes' });
      expect(invalid.status).toBe(400);
      expect(stored()).toMatchObject({ allowTalkPrincipal: true });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves the UI-less gitHost / gitTokenExchangeUrl across a tools-only save', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-trigger-user-auth-git-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-trigger-user-auth-git-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        triggerUserAuth: {
          enabled: true,
          tools: ['lark-cli', 'bytedcli'],
          gitHost: 'code.example.com',
          gitTokenExchangeUrl: 'https://exchange.example.com/token',
        },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      // The dashboard has no editor for the two git fields, so it PUTs only the
      // three it renders. Dropping the rest would silently disable per-turn git
      // auth for someone who merely unchecked a tool.
      const put = await fetch(`${base}/api/bot-trigger-user-auth`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
        }),
      });
      expect(put.status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth).toMatchObject({
        enabled: true,
        tools: ['lark-cli'],
        gitHost: 'code.example.com',
        gitTokenExchangeUrl: 'https://exchange.example.com/token',
      });
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).triggerUserAuth)
        .toMatchObject({ tools: ['lark-cli'], gitHost: 'code.example.com' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an invalid policy, leaving config untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-trigger-user-auth-bad-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-trigger-user-auth-bad-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      // The dashboard door must validate exactly like `/botconfig set` does.
      // Accepting these would persist a policy the registry parser later refuses,
      // i.e. a toggle that bricks the daemon on its next restart.
      for (const bad of [
        { enabled: true, capabilities: ['bits'] },      // unknown capability
        { enabled: true, tools: ['lark-cli', 'nope'] }, // typo'd tool name
        { enabled: 'yes' },                             // wrong type
        { enabled: true, gitHost: 'https://x/y' },      // not a bare hostname
        'enabled',                                      // not an object at all
      ]) {
        const res = await fetch(`${base}/api/bot-trigger-user-auth`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ triggerUserAuth: bad }),
        });
        expect(res.status, `should reject ${JSON.stringify(bad)}`).toBe(400);
        expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].triggerUserAuth).toBeUndefined();
      }
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).triggerUserAuth).toBeNull();
      expect(() => loadBotConfigs()).not.toThrow();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-reply-style — sparse reply-card appearance', () => {
  it('persists normalized overrides, hot-updates GET, and clears the default block', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-reply-style-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-reply-style-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'must-not-leak',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const put = await fetch(`${base}/api/bot-reply-style`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          replyStyle: {
            recipes: false,
            layout: true,
            theme: 'vivid',
            recipePrompt: '  风险优先  ',
            layoutColors: { result: 'turquoise', blocked: 'laser', handoff: 'grey' },
            layoutTags: { result: '', risk: '请确认', progress: 42 },
          },
        }),
      });
      expect(put.status).toBe(200);
      const body = await put.json();
      expect(body).toMatchObject({
        ok: true,
        replyStyle: {
          recipes: false,
          theme: 'vivid',
          recipePrompt: '风险优先',
          layoutColors: { result: 'turquoise' },
          layoutTags: { result: '', risk: '请确认' },
        },
      });
      expect(body.warnings).toHaveLength(3);
      expect(body).not.toHaveProperty('larkAppSecret');

      const disk = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(disk.replyStyle).toEqual(body.replyStyle);
      expect(disk.larkAppSecret).toBe('must-not-leak');
      expect((getBot(appId).config as any).replyStyle).toEqual(body.replyStyle);
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ replyStyle: body.replyStyle });

      const overLimit = await fetch(`${base}/api/bot-reply-style`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          replyStyle: {
            recipes: false,
            recipePrompt: '配'.repeat(REPLY_RECIPE_PROMPT_MAX_CODEPOINTS + 1),
            layoutTags: {
              risk: '签'.repeat(REPLY_LAYOUT_TAG_MAX_CODEPOINTS + 1),
              blocked: '请处理',
            },
          },
        }),
      });
      expect(overLimit.status).toBe(200);
      const overBody = await overLimit.json();
      expect(overBody.ok).toBe(true);
      expect(overBody.replyStyle).toEqual({ recipes: false, layoutTags: { blocked: '请处理' } });
      expect(overBody.warnings.some((w: string) => String(w).includes('recipePrompt'))).toBe(true);
      expect(overBody.warnings.some((w: string) => String(w).includes('layoutTags.risk'))).toBe(true);

      for (const replyStyle of [[], 'primitive', 42]) {
        const invalidReplyStyle = await fetch(`${base}/api/bot-reply-style`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ replyStyle }),
        });
        expect(invalidReplyStyle.status, JSON.stringify(replyStyle)).toBe(400);
        expect(await invalidReplyStyle.json())
          .toMatchObject({ ok: false, error: 'invalid_body' });
        expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].replyStyle)
          .toEqual({ recipes: false, layoutTags: { blocked: '请处理' } });
      }

      const clear = await fetch(`${base}/api/bot-reply-style`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replyStyle: null }),
      });
      expect(clear.status).toBe(200);
      expect(await clear.json()).toMatchObject({ ok: true, replyStyle: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].replyStyle).toBeUndefined();
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ replyStyle: null });

      for (const raw of ['null', '[]', '"primitive"', '{}', '{"replyStyle":null,"extra":true}']) {
        const invalid = await fetch(`${base}/api/bot-reply-style`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        expect(invalid.status, raw).toBe(400);
        expect(await invalid.json()).toMatchObject({ ok: false, error: 'invalid_body' });
      }

      const oversized = await fetch(`${base}/api/bot-reply-style`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replyStyle: { recipePrompt: 'x'.repeat(REPLY_STYLE_REQUEST_MAX_BYTES) } }),
      });
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toMatchObject({ ok: false, error: 'body_too_large' });
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-ask-option-layout — per-bot ask option layout', () => {
  it('persists vertical, hot-updates GET, rejects invalid writes, and clears back to compact', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-ask-option-layout-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-ask-option-layout-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'must-not-leak',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      // 未配置时 GET 投影为 null（内建 compact 缺省）
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ askOptionLayout: null });

      const put = await fetch(`${base}/api/bot-ask-option-layout`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ askOptionLayout: 'vertical' }),
      });
      expect(put.status).toBe(200);
      const body = await put.json();
      expect(body).toMatchObject({ ok: true, askOptionLayout: 'vertical' });
      expect(body).not.toHaveProperty('larkAppSecret');

      const disk = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(disk.askOptionLayout).toBe('vertical');
      expect(disk.larkAppSecret).toBe('must-not-leak');
      expect((getBot(appId).config as any).askOptionLayout).toBe('vertical');
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ askOptionLayout: 'vertical' });

      // 非法布局值 / 非对象 body / 多余字段：全部 400，磁盘保持不变
      for (const raw of [
        '{"askOptionLayout":"sideways"}',
        '{"askOptionLayout":42}',
        '{"askOptionLayout":true}',
        'null',
        '[]',
        '{}',
        '{"askOptionLayout":"vertical","extra":true}',
      ]) {
        const invalid = await fetch(`${base}/api/bot-ask-option-layout`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: raw,
        });
        expect(invalid.status, raw).toBe(400);
        expect(await invalid.json()).toMatchObject({ ok: false });
        expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].askOptionLayout).toBe('vertical');
      }

      // 超过 1KB 上限的 body → 413
      const oversized = await fetch(`${base}/api/bot-ask-option-layout`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ askOptionLayout: 'vertical', pad: 'x'.repeat(2048) }),
      });
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toMatchObject({ ok: false, error: 'body_too_large' });

      // compact 即缺省：稀疏存储删除该键
      const compact = await fetch(`${base}/api/bot-ask-option-layout`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ askOptionLayout: 'compact' }),
      });
      expect(compact.status).toBe(200);
      expect(await compact.json()).toMatchObject({ ok: true, askOptionLayout: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].askOptionLayout).toBeUndefined();
      expect((getBot(appId).config as any).askOptionLayout).toBeUndefined();
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json())
        .toMatchObject({ askOptionLayout: null });

      // 先写回 vertical 再 null 清除
      await fetch(`${base}/api/bot-ask-option-layout`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ askOptionLayout: 'vertical' }),
      });
      const clear = await fetch(`${base}/api/bot-ask-option-layout`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ askOptionLayout: null }),
      });
      expect(clear.status).toBe(200);
      expect(await clear.json()).toMatchObject({ ok: true, askOptionLayout: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].askOptionLayout).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('IPC server shutdown after an abandoned request body', () => {
  it('closes the listener even when a 413 left the rest of a body unread', async () => {
    // `readJsonBody` answers 413 from the declared content-length after resuming
    // the request without reading it to the end. On Bun, with this fetch
    // keep-alive client, that leaves an accepted socket open until the runtime
    // reclaims it about 6 s later, and server.close() only stops accepting — its
    // callback waits for such sockets, so close() sits out those seconds. Repeat
    // the round a few times because the wedge is timing dependent, and bound each
    // close well below that reclaim delay so a regression trips it with margin.
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-close-abandoned-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-close-abandoned-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'x', cliId: 'codex' }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      // Eight rounds: the wedge is timing dependent and shows up in roughly a
      // third of the rounds, so four rounds would let a regression through.
      for (let round = 0; round < 8; round++) {
        const server = await startIpcServer({ port: 0, host: '127.0.0.1' });
        const base = `http://127.0.0.1:${server.port}`;
        // Keep-alive warm-up first: the wedge needs a socket the server keeps
        // open across requests, not a one-shot connection.
        for (let i = 0; i < 3; i++) await (await fetch(`${base}/api/bot-default-oncall`)).text();
        const oversized = await fetch(`${base}/api/bot-reply-style`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          // Far past the route's cap: the bigger the unread remainder, the more
          // reliably the abandoned socket wedges, so the guard is not a coin flip.
          body: JSON.stringify({ replyStyle: { recipePrompt: 'x'.repeat(REPLY_STYLE_REQUEST_MAX_BYTES * 32) } }),
        });
        expect(oversized.status).toBe(413);
        await oversized.text();
        const closed = await Promise.race([
          server.close().then(() => true),
          new Promise<boolean>(resolve => setTimeout(() => resolve(false), 2_000)),
        ]);
        expect(closed).toBe(true);
      }
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('POST /api/grants/chat', () => {
  it('reads expiry from the addressed receiver even when a sibling grants the same member permanently', async () => {
    const chatGrants = { oc_shared: ['ou_guest'] };
    registerBot({
      larkAppId: 'cli_expired', larkAppSecret: 'fixture', chatGrants,
      grantExpiryState: { 'chat:oc_shared:ou_guest': { expiresAt: Date.now() - 1 } },
    });
    registerBot({ larkAppId: 'cli_permanent', larkAppSecret: 'fixture', chatGrants });
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const port = handle.port;
    for (const [receiver, expectedActive] of [['cli_expired', false], ['cli_permanent', true]] as const) {
      setLarkAppId(receiver);
      const path = '/api/grants/chat';
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, cliAuthBind('POST', path, port)) },
        body: JSON.stringify({ operation: 'readback', receiverLarkAppId: receiver, chatId: 'oc_shared', subjectOpenIds: ['ou_guest'] }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        receiverLarkAppId: receiver, grantsTalk: expectedActive, grantsOperate: false,
        subjects: [{ subjectOpenId: 'ou_guest', changed: false, chatGrantActive: expectedActive }],
      });
    }
  });

  it('requires loopback HMAC before invoking the permission service', async () => {
    const handler = vi.fn();
    setExactChatGrantHandler(handler as any);
    setLarkAppId('cli_receiver');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        operation: 'grant',
        receiverLarkAppId: 'cli_receiver',
        chatId: 'oc_chat',
        subjectOpenIds: ['ou_peer'],
      }),
    });
    expect(res.status).toBe(401);

    const bareLegacyHmac = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...tokenAuthHeaders() },
      body: JSON.stringify({
        operation: 'grant',
        receiverLarkAppId: 'cli_receiver',
        chatId: 'oc_chat',
        subjectOpenIds: ['ou_peer'],
      }),
    });
    expect(bareLegacyHmac.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it('returns 503 when the daemon receiver identity is not ready', async () => {
    const handler = vi.fn();
    setExactChatGrantHandler(handler as any);
    setLarkAppId('');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, cliAuthBind('POST', '/api/grants/chat', handle.port)) },
      body: JSON.stringify({
        operation: 'grant',
        receiverLarkAppId: 'cli_receiver',
        chatId: 'oc_chat',
        subjectOpenIds: ['ou_peer'],
      }),
    });
    expect(res.status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
  });

  it('uses the daemon identity as source-of-truth and rejects stale descriptor routing', async () => {
    const handler = vi.fn();
    setExactChatGrantHandler(handler as any);
    setLarkAppId('cli_actual_receiver');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, cliAuthBind('POST', '/api/grants/chat', handle.port)) },
      body: JSON.stringify({
        operation: 'grant',
        receiverLarkAppId: 'cli_stale_descriptor',
        chatId: 'oc_chat',
        subjectOpenIds: ['ou_peer'],
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: 'receiver_mismatch' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('forwards only the daemon receiver and preserves explicit talk-only output', async () => {
    const handler = vi.fn(async (input: any) => ({
      ok: true as const,
      operation: 'grant' as const,
      permissionSource: 'chatGrant' as const,
      talkOnly: true as const,
      receiverLarkAppId: input.receiverLarkAppId,
      chatId: input.chatId,
      grantsTalk: true,
      grantsOperate: false as const,
      subjects: [{
        subjectOpenId: input.subjectOpenIds[0],
        chatGrantActive: true,
        changed: true,
        grantsTalk: true,
        grantsOperate: false as const,
      }],
    }));
    setExactChatGrantHandler(handler);
    setLarkAppId('cli_receiver');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, cliAuthBind('POST', '/api/grants/chat', handle.port)) },
      body: JSON.stringify({
        operation: 'grant',
        receiverLarkAppId: 'cli_receiver',
        chatId: 'oc_chat',
        subjectOpenIds: ['ou_peer'],
      }),
    });
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledWith({
      operation: 'grant',
      receiverLarkAppId: 'cli_receiver',
      chatId: 'oc_chat',
      subjectOpenIds: ['ou_peer'],
    });
    expect(await res.json()).toMatchObject({
      ok: true,
      talkOnly: true,
      grantsTalk: true,
      grantsOperate: false,
      subjects: [{ subjectOpenId: 'ou_peer', chatGrantActive: true }],
    });
  });

  it('accepts stable subject app ids and returns the receiver-side identity mapping', async () => {
    const handler = vi.fn(async (input: any) => ({
      ok: true as const,
      operation: 'grant' as const,
      permissionSource: 'chatGrant' as const,
      talkOnly: true as const,
      receiverLarkAppId: input.receiverLarkAppId,
      chatId: input.chatId,
      grantsTalk: true,
      grantsOperate: false as const,
      subjectMappings: [{ larkAppId: input.subjectLarkAppIds[0], subjectOpenId: 'ou_pm_seen_by_receiver' }],
      subjects: [{
        subjectOpenId: 'ou_pm_seen_by_receiver',
        chatGrantActive: true,
        changed: true,
        grantsTalk: true,
        grantsOperate: false as const,
      }],
    }));
    setExactChatGrantHandler(handler);
    setLarkAppId('cli_receiver');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, cliAuthBind('POST', '/api/grants/chat', handle.port)) },
      body: JSON.stringify({
        operation: 'grant',
        receiverLarkAppId: 'cli_receiver',
        chatId: 'oc_chat',
        subjectLarkAppIds: ['cli_pm'],
      }),
    });

    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledWith({
      operation: 'grant',
      receiverLarkAppId: 'cli_receiver',
      chatId: 'oc_chat',
      subjectLarkAppIds: ['cli_pm'],
    });
    expect(await res.json()).toMatchObject({
      ok: true,
      talkOnly: true,
      grantsOperate: false,
      subjectMappings: [{ larkAppId: 'cli_pm', subjectOpenId: 'ou_pm_seen_by_receiver' }],
    });
  });

  it('requires exactly one subject identity form before invoking the permission service', async () => {
    const handler = vi.fn();
    setExactChatGrantHandler(handler as any);
    setLarkAppId('cli_receiver');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const url = `http://127.0.0.1:${handle.port}/api/grants/chat`;
    const bind = cliAuthBind('POST', '/api/grants/chat', handle.port);

    for (const subjects of [
      {},
      { subjectOpenIds: ['ou_peer'], subjectLarkAppIds: ['cli_peer'] },
    ]) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, bind) },
        body: JSON.stringify({
          operation: 'grant',
          receiverLarkAppId: 'cli_receiver',
          chatId: 'oc_chat',
          ...subjects,
        }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: 'exactly_one_subject_identity_required' });
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects stable subject app ids for readback before invoking the service (grant and revoke resolve them)', async () => {
    const handler = vi.fn();
    setExactChatGrantHandler(handler as any);
    setLarkAppId('cli_receiver');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, cliAuthBind('POST', '/api/grants/chat', handle.port)) },
      body: JSON.stringify({
        operation: 'readback',
        receiverLarkAppId: 'cli_receiver',
        chatId: 'oc_chat',
        subjectLarkAppIds: ['cli_pm'],
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'subject_lark_app_ids_grant_only' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('passes through stable identity failures without exposing the internal status field', async () => {
    const handler = vi.fn(async () => ({
      ok: false as const,
      status: 409,
      error: 'subject_lark_app_ambiguous',
      message: 'ambiguous bot_name',
      invalidSubjectLarkAppIds: ['cli_pm'],
    }));
    setExactChatGrantHandler(handler);
    setLarkAppId('cli_receiver');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, cliAuthBind('POST', '/api/grants/chat', handle.port)) },
      body: JSON.stringify({
        operation: 'grant',
        receiverLarkAppId: 'cli_receiver',
        chatId: 'oc_chat',
        subjectLarkAppIds: ['cli_pm'],
      }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: false,
      error: 'subject_lark_app_ambiguous',
      invalidSubjectLarkAppIds: ['cli_pm'],
    });
    expect(body).not.toHaveProperty('status');
  });

  it('passes through service failure status without exposing the internal status field', async () => {
    const handler = vi.fn(async () => ({
      ok: false as const,
      status: 409,
      error: 'subject_not_current_chat_bot',
      message: 'not current',
      invalidSubjectOpenIds: ['ou_stale'],
    }));
    setExactChatGrantHandler(handler);
    setLarkAppId('cli_receiver');
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/grants/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...tokenAuthHeaders(TEST_IPC_SECRET, cliAuthBind('POST', '/api/grants/chat', handle.port)) },
      body: JSON.stringify({
        operation: 'grant',
        receiverLarkAppId: 'cli_receiver',
        chatId: 'oc_chat',
        subjectOpenIds: ['ou_stale'],
      }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, error: 'subject_not_current_chat_bot' });
    expect(body).not.toHaveProperty('status');
  });
});

describe('GET /api/sessions', () => {
  it('uses canonical Session rows in primary mode even when no local row survived', async () => {
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    setDurableSessionListHandler(async () => [{
      sessionId: 'session-canonical',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      scope: 'thread',
      title: 'Canonical only',
      status: 'active',
      createdAt: '2026-10-18T00:00:00.000Z',
      larkAppId: 'cli_test',
    }]);
    workerPool.setActiveSessionsRegistry(new Map());
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions`);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      sessions: [{ sessionId: 'session-canonical', status: 'dormant' }],
    });
  });

  it('returns array shape (sessions: Row[])', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.sessions)).toBe(true);
  });

  it('adds taskStatus only when include=taskStatus is requested', async () => {
    process.env.BOTMUX_COORDINATION_MODE = 'primary';
    const deliveredAt = 1_800_000_000_000;
    setDurableSessionListHandler(async () => [{
      sessionId: 'session-task-status',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      scope: 'thread',
      title: 'Task status include',
      status: 'active',
      createdAt: new Date(deliveredAt - 60_000).toISOString(),
      lastMessageAt: new Date(deliveredAt - 30_000).toISOString(),
      larkAppId: 'cli_test',
      lastTurn: { turnId: 't1', outcome: 'delivered', at: deliveredAt, summary: 'done' },
    } as any]);
    workerPool.setActiveSessionsRegistry(new Map());
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const plain = await (await fetch(`http://127.0.0.1:${handle.port}/api/sessions`)).json();
    expect(plain.sessions[0]).not.toHaveProperty('taskStatus');

    const included = await (await fetch(`http://127.0.0.1:${handle.port}/api/sessions?include=taskStatus`)).json();
    expect(included.sessions[0]).toMatchObject({
      sessionId: 'session-task-status',
      taskStatus: { kind: 'delivered', at: deliveredAt, summary: 'done' },
    });
  });

  it('does not scan transcripts while composing the bulk sessions list', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-token-list-'));
    const prevConfigDataDir = config.session.dataDir;
    const usageSpy = vi.spyOn(costCalculator, 'getSessionUsageWithContext').mockImplementation(() => {
      throw new Error('bulk sessions list must not scan token usage');
    });
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('cli_token_list');
      workerPool.setActiveSessionsRegistry(new Map());
      const session = sessionStore.createSession('oc_token_list', 'om_token_list', 'Token List', 'group');
      session.larkAppId = 'cli_token_list';
      session.scope = 'thread';
      session.cliId = 'claude-code';
      session.workingDir = '/repo';
      sessionStore.updateSession(session);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions`);

      expect(res.status).toBe(200);
      const listed = (await res.json()).sessions.find((row: any) => row.sessionId === session.sessionId);
      expect(listed).toMatchObject({ sessionId: session.sessionId, tokenUsage: null });
      expect(usageSpy).not.toHaveBeenCalled();
    } finally {
      usageSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('returns the same startup failure in the session list, detail and SSE replay without quarantining the row', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-restore-failure-'));
    const previousDir = config.session.dataDir;
    const registry = new Map<string, any>();
    try {
      config.session.dataDir = dir;
      sessionStore.init('cli_restore_failure');
      workerPool.setActiveSessionsRegistry(registry);
      const row = sessionStore.createSession('oc_restore', 'om_restore', 'Queued task', 'group');
      Object.assign(row, { larkAppId: 'cli_restore_failure', cliId: 'codex-app', scope: 'thread', queued: true,
        codexAppDispatchLedger: [{ dispatchId: 'dispatch', turnId: 'turn', state: 'prepared', content: 'hello', deliverySink: 'lark' }] });
      sessionStore.updateSession(row);
      const { restoreActiveSessions } = await import('../src/core/session-manager.js');
      await restoreActiveSessions(registry);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api`;
      const list = await (await fetch(`${url}/sessions`)).json();
      const detail = await (await fetch(`${url}/sessions/${row.sessionId}`)).json();
      const replay = await readSseEvent(`${url}/events`, event =>
        event.type === 'session.spawned' && event.body?.session?.sessionId === row.sessionId);
      for (const candidate of [list.sessions.find((s: any) => s.sessionId === row.sessionId), detail.session, replay?.body.session]) {
        expect(candidate).toMatchObject({ status: 'idle', restoreFailed: true, quarantined: false });
      }
      expect(sessionStore.getSessionFresh(row.sessionId)).not.toHaveProperty('restoreQuarantinedAt');

      delete row.codexAppDispatchLedger;
      sessionStore.updateSession(row);
      await restoreActiveSessions(registry);
      const recovered = await (await fetch(`${url}/sessions/${row.sessionId}`)).json();
      expect(registry.get(sessionKey(row.rootMessageId, row.larkAppId!))?.session.sessionId).toBe(row.sessionId);
      expect(recovered.session).not.toHaveProperty('restoreFailed');
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      config.session.dataDir = previousDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('posts the resume notice but no card write when an owner-DM conflict preserves the current card', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-resume-preserved-'));
    const previousDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const registry = new Map<string, any>();
    const replySpy = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_resume_notice' as any);
    const deleteSpy = vi.spyOn(larkClient, 'deleteMessage').mockResolvedValue(true as any);
    const appId = 'cli_resume_preserved';
    try {
      config.session.dataDir = dir;
      registerBot({ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code' });
      setLarkAppId(appId);
      sessionStore.init(appId);
      workerPool.setActiveSessionsRegistry(registry);
      const row = sessionStore.createSession('oc_resume_preserved', 'om_resume_preserved', 'Preserved task', 'group');
      Object.assign(row, {
        larkAppId: appId,
        cliId: 'claude-code',
        scope: 'thread',
        workingDir: dir,
        streamCardId: 'om_owner_closed',
        streamCardNonce: 'runtime-conflict-nonce',
        ownerDmStreamCard: {
          messageId: 'om_owner_closed', turnId: 'om_owner_turn', ownerOpenId: 'ou_owner', nonce: 'persisted-proof-nonce',
        },
      });
      sessionStore.updateSession(row);
      sessionStore.closeSession(row.sessionId);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${row.sessionId}/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reconcileStreamingCard: true }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, sessionId: row.sessionId });
      await vi.waitFor(() => expect(replySpy).toHaveBeenCalledTimes(1));

      // The generic text notice is the only public write. The conflicted private
      // card keeps its exact runtime and durable identities without a successor.
      expect(replySpy).toHaveBeenCalledWith(appId, row.rootMessageId, expect.any(String), 'text', true);
      expect(replySpy.mock.calls.filter(call => call[3] === 'interactive')).toHaveLength(0);
      expect(deleteSpy).not.toHaveBeenCalled();
      const resumed = registry.get(sessionKey(row.rootMessageId, appId));
      expect(resumed).toMatchObject({
        streamCardId: 'om_owner_closed', streamCardNonce: 'runtime-conflict-nonce',
        session: { status: 'active' },
      });
      expect(sessionStore.getSessionFresh(row.sessionId)).toMatchObject({
        status: 'active', streamCardId: 'om_owner_closed', streamCardNonce: 'runtime-conflict-nonce',
        ownerDmStreamCard: { messageId: 'om_owner_closed', nonce: 'persisted-proof-nonce' },
      });
    } finally {
      replySpy.mockRestore();
      deleteSpy.mockRestore();
      if (handle) await handle.close();
      handle = null;
      workerPool.setActiveSessionsRegistry(previousRegistry);
      sessionStore.init('test-app');
      config.session.dataDir = previousDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stays silent when close wins between resume announcement and owner-DM preservation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-resume-preserved-close-race-'));
    const previousDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const registry = new Map<string, any>();
    const replySpy = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_resume_notice' as any);
    const deleteSpy = vi.spyOn(larkClient, 'deleteMessage').mockResolvedValue(true as any);
    const appId = 'cli_resume_preserved_close_race';
    let closeRace: Promise<unknown> | null = null;
    let offEvents: (() => void) | undefined;
    try {
      config.session.dataDir = dir;
      registerBot({ larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code' });
      setLarkAppId(appId);
      sessionStore.init(appId);
      workerPool.setActiveSessionsRegistry(registry);
      const row = sessionStore.createSession('oc_resume_close_race', 'om_resume_close_race', 'Close race task', 'group');
      Object.assign(row, {
        larkAppId: appId,
        cliId: 'claude-code',
        scope: 'thread',
        workingDir: dir,
        streamCardId: 'om_owner_close_race',
        streamCardNonce: 'runtime-conflict-nonce',
        ownerDmStreamCard: {
          messageId: 'om_owner_close_race', turnId: 'om_owner_turn', ownerOpenId: 'ou_owner', nonce: 'persisted-proof-nonce',
        },
      });
      sessionStore.updateSession(row);
      sessionStore.closeSession(row.sessionId);

      // resumeSession announces the reactivated row immediately before returning
      // to the route. Win the lifecycle race from that real announcement, before
      // reconcileResumedStreamingCard classifies the conflicted owner-DM card.
      offEvents = dashboardEventBus.subscribe(event => {
        if (event.type === 'session.spawned' && event.body?.session?.sessionId === row.sessionId && !closeRace) {
          closeRace = workerPool.closeSession(row.sessionId, { awaitWorkerExit: false });
        }
      });
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${row.sessionId}/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reconcileStreamingCard: true }),
      });
      expect(response.status).toBe(200);
      expect(closeRace).not.toBeNull();
      if (closeRace) await closeRace;
      await new Promise(resolve => setImmediate(resolve));

      expect(sessionStore.getSessionFresh(row.sessionId)?.status).toBe('closed');
      expect(replySpy).not.toHaveBeenCalled();
      expect(deleteSpy).not.toHaveBeenCalled();
    } finally {
      offEvents?.();
      replySpy.mockRestore();
      deleteSpy.mockRestore();
      if (handle) await handle.close();
      handle = null;
      workerPool.setActiveSessionsRegistry(previousRegistry);
      sessionStore.init('test-app');
      config.session.dataDir = previousDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears the startup restore-failure marker on close then resume so the stale label cannot return', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-restore-failure-lifecycle-'));
    const previousDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const registry = new Map<string, any>();
    const events: any[] = [];
    const offEvents = dashboardEventBus.subscribe(event => events.push(event));
    const replySpy = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_resume_notice' as any);
    let handle: IpcServerHandle | undefined;
    try {
      config.session.dataDir = dir;
      registerBot({
        larkAppId: 'cli_restore_failure',
        larkAppSecret: 'secret',
        cliId: 'codex',
        defaultWorkingDir: process.cwd(),
        workingDir: process.cwd(),
        workingDirs: [process.cwd()],
      } as any);
      setLarkAppId('cli_restore_failure');
      sessionStore.init('cli_restore_failure');
      workerPool.setActiveSessionsRegistry(registry);
      const row = sessionStore.createSession('oc_restore_lifecycle', 'om_restore_lifecycle', 'Queued task', 'group');
      Object.assign(row, { larkAppId: 'cli_restore_failure', cliId: 'codex-app', scope: 'thread', queued: true,
        codexAppDispatchLedger: [{ dispatchId: 'dispatch', turnId: 'turn', state: 'prepared', content: 'hello', deliverySink: 'lark' }] });
      sessionStore.updateSession(row);
      const { restoreActiveSessions } = await import('../src/core/session-manager.js');
      await restoreActiveSessions(registry);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}/api`;

      // The close route's auth layer is covered by the close describe; here we
      // drive the same production close core the route calls after auth so the
      // lifecycle event/patch behaviour is what is under test.
      await workerPool.closeSession(row.sessionId);
      expect(sessionStore.getSessionFresh(row.sessionId)?.status).toBe('closed');
      const closePatches = events
        .filter(event => event.type === 'session.update' && event.body?.sessionId === row.sessionId)
        .map(event => event.body.patch);
      expect(closePatches.some(patch => patch?.status === 'closed' && patch.restoreFailed === null)).toBe(true);
      events.length = 0;

      const resumeRes = await fetch(`${base}/sessions/${row.sessionId}/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(resumeRes.status).toBe(200);
      expect(await resumeRes.json()).toMatchObject({ ok: true });

      // Resume upserts the full live row, which replaces the closed row in the
      // browser store and must not carry the restore-failure marker.
      const resumeRows = events
        .filter(event => event.type === 'session.spawned' && event.body?.session?.sessionId === row.sessionId)
        .map(event => event.body.session);
      expect(resumeRows).toContainEqual(expect.objectContaining({ status: 'dormant' }));
      expect(resumeRows.some(resumed => 'restoreFailed' in resumed)).toBe(false);

      // After resume the session is registered as a live runtime row and the
      // detail projection carries no failure marker.
      expect(registry.get(sessionKey(row.rootMessageId, row.larkAppId!))?.session.sessionId).toBe(row.sessionId);
      const detail = await (await fetch(`${base}/sessions/${row.sessionId}`)).json();
      expect(detail.session).not.toHaveProperty('restoreFailed');
      expect(sessionStore.getSessionFresh(row.sessionId)?.status).toBe('active');
    } finally {
      offEvents();
      replySpy.mockRestore();
      await handle?.close();
      workerPool.setActiveSessionsRegistry(previousRegistry);
      sessionStore.init('test-app');
      config.session.dataDir = previousDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shows an unregistered quarantined active row as dormant in list and detail', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-quarantined-'));
    const prevConfigDataDir = config.session.dataDir;
    const registry = new Map<string, any>();
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('cli_quarantined');
      workerPool.setActiveSessionsRegistry(registry);

      const session = sessionStore.createSession('oc_quarantined', 'om_quarantined', '待确认清理', 'group');
      session.larkAppId = 'cli_quarantined';
      session.scope = 'thread';
      session.cliId = 'codex' as any;
      session.backendType = 'zmx';
      session.restoreQuarantinedAt = '2026-07-31T00:00:00.000Z';
      sessionStore.updateSession(session);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const listRes = await fetch(`${base}/api/sessions`);
      expect(listRes.status).toBe(200);
      const listed = (await listRes.json()).sessions.find((row: any) => row.sessionId === session.sessionId);
      expect(listed).toMatchObject({
        sessionId: session.sessionId,
        status: 'dormant',
        quarantined: true,
        backendType: 'zmx',
        webPort: null,
      });
      expect(listed).not.toHaveProperty('closedAt');

      const detailRes = await fetch(`${base}/api/sessions/${session.sessionId}`);
      expect(detailRes.status).toBe(200);
      expect((await detailRes.json()).session).toMatchObject({
        sessionId: session.sessionId,
        status: 'dormant',
        quarantined: true,
      });
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/session-tag', () => {
  it('returns an owned read-only snapshot to trusted host IPC without leaking nonce', async () => {
    const appId = 'cli_session_tag_ipc';
    sessionStore.init(appId);
    setLarkAppId(appId);
    setIpcAuthSecret(TEST_IPC_SECRET);
    const session = sessionStore.createSession('oc_tag_ipc', 'om_tag_ipc', 'Tag IPC');
    session.larkAppId = appId;
    sessionStore.updateSession(session);
    sessionStore.updateSessionTag(session.sessionId, () => ({
      nonce: 'never-expose-me', messageId: 'om_card',
      options: { options: [{ value: 'proj-a', text: 'Core service' }], toggles: [] },
      selection: { path: ['proj-a'], toggles: { security: true } },
      seq: 2, submittedSeq: 2, sentAt: '2026-11-28T00:00:00.000Z',
    }));
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = '/api/session-tag';
    const response = await requestJson(handle.port, `${path}?sessionId=${encodeURIComponent(session.sessionId)}`, {
      headers: trustedHostHeaders('GET', path, handle.port),
    });
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ ok: true, sessionId: session.sessionId, sessionTag: {
      selection: { path: ['proj-a'], toggles: { security: true } },
      seq: 2, submittedSeq: 2, sync: 'ok', cardExpired: false,
      sentAt: '2026-11-28T00:00:00.000Z',
    } });
    expect(response.bodyText).not.toContain('never-expose-me');
    expect(response.bodyText).not.toContain('om_card');
    sessionStore.init('test-app');
  });

  it('uses session-scoped auth for untrusted callers and rejects a missing claim', async () => {
    const session = {
      sessionId: 'sid_tag_claim', larkAppId: 'cli_tag_claim', chatId: 'oc_tag', rootMessageId: 'om_tag',
      status: 'active', sessionTag: {
        nonce: 'private-nonce', messageId: 'om_private', options: { options: [], toggles: [] },
        selection: { path: ['proj-b'], toggles: {} }, seq: 1, submittedSeq: 0,
        sentAt: '2026-11-28T00:00:00.000Z',
      },
    };
    const ds = { session, managedTurnOrigin: { capability: 'current-capability', turnId: 'om_turn', dispatchAttempt: 2 } } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    setLarkAppId('cli_tag_claim');
    setIpcAuthSecret(TEST_IPC_SECRET);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const url = `/api/session-tag?sessionId=${session.sessionId}`;
      const denied = await requestJson(handle.port, url);
      expect(denied.status).toBe(403);
      expect(denied.bodyText).not.toContain('proj-b');
      const allowed = await requestJson(handle.port, url, { headers: {
        'x-botmux-origin-capability': 'current-capability',
        'x-botmux-origin-turn-id': 'om_turn',
        'x-botmux-origin-attempt': '2',
      } });
      expect(allowed.status).toBe(200);
      expect(allowed.json.sessionTag.selection.path).toEqual(['proj-b']);
      expect(allowed.bodyText).not.toContain('private-nonce');
    } finally { findSpy.mockRestore(); }
  });
});

describe('GET /api/sessions/:sessionId', () => {
  it('returns 404 for unknown sessionId', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/nonexistent-id`);
    expect(res.status).toBe(404);
  });
});

describe('model removal target honors daemon-only spawn overrides', () => {
  it('exposes an ordinary turn but excludes a per-trigger pinned model', async () => {
    const ds = {
      larkAppId: 'cli_model_removal_test', chatId: 'oc_model_removal_test',
      session: { sessionId: 's-model-removal', creationSource: 'ordinary-feishu', status: 'active', cliId: 'codex' },
      activeInteractiveTurn: { turnId: 'turn-model-removal', caller: { senderType: 'user' } },
      worker: { killed: false }, activeModel: 'removed-model', statuslineLaunchGen: 'launch-model-removal',
    } as any;
    const find = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const path = '/api/sessions/s-model-removal/model-removal-interrupt';
    const secret = 'model-removal-test-secret';
    try {
      setLarkAppId(ds.larkAppId);
      setIpcAuthSecret(secret);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const read = () => fetch(`http://127.0.0.1:${handle!.port}${path}`, {
        headers: trustedHostHeaders('GET', path, handle!.port, secret),
      });
      const ordinary = await read();
      expect(ordinary.status).toBe(200);
      expect(await ordinary.json()).toEqual({ ok: true, target: {
        turnId: 'turn-model-removal', model: 'removed-model', launchGeneration: 'launch-model-removal',
      } });
      ds.spawnModelOverride = 'removed-model';
      const pinned = await read();
      expect(pinned.status).toBe(200);
      expect(await pinned.json()).toEqual({ ok: true, target: null });
    } finally { find.mockRestore(); }
  });
});

describe('GET /api/sessions/:sessionId/usage', () => {
  it('returns the daemon-cached native usage snapshot for an active Session', async () => {
    const ds = { session: { sessionId: 's-usage' } } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const usageSpy = vi.spyOn(workerPool, 'getDaemonReplyCardUsageSnapshot').mockReturnValue({
      context: { usedTokens: 12_345, windowTokens: 100_000, percentUsed: 12 },
      tokens: { in: 67_890, out: 123 },
    });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-usage/usage`);

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        usage: {
          context: { usedTokens: 12_345, windowTokens: 100_000, percentUsed: 12 },
          tokens: { in: 67_890, out: 123 },
        },
      });
      expect(usageSpy).toHaveBeenCalledWith(ds);
    } finally {
      findSpy.mockRestore();
      usageSpy.mockRestore();
    }
  });

  it('returns the card-specific empty snapshot when footer usage is disabled', async () => {
    const ds = { session: { sessionId: 's-usage-hidden' } } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const rawSpy = vi.spyOn(workerPool, 'getDaemonSessionUsageSnapshot').mockReturnValue({
      context: { usedTokens: 12_345 },
      tokens: { in: 67_890, out: 123 },
    });
    const cardSpy = vi.spyOn(workerPool, 'getDaemonReplyCardUsageSnapshot').mockReturnValue({
      context: null,
      tokens: null,
    });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(
        `http://127.0.0.1:${handle.port}/api/sessions/s-usage-hidden/usage`,
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        usage: { context: null, tokens: null },
      });
      expect(cardSpy).toHaveBeenCalledWith(ds);
      expect(rawSpy).not.toHaveBeenCalled();
    } finally {
      findSpy.mockRestore();
      rawSpy.mockRestore();
      cardSpy.mockRestore();
    }
  });

  it('returns 404 when the Session is not active', async () => {
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/missing/usage`);
      expect(res.status).toBe(404);
    } finally {
      findSpy.mockRestore();
    }
  });
});

describe('POST /api/sessions/:sessionId/live-stage', () => {
  const path = '/api/sessions/handoff-fixture/live-stage';
  const event = { turnId: 'trg_fixture', sequence: 1, kind: 'stage', title: '等待验证' };

  it('requires host authentication before forwarding a validated event', async () => {
    const ds = { session: { status: 'active' }, chatId: 'oc_fixture', scope: 'chat', chatType: 'group' } as any;
    const find = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const update = vi.spyOn(workerPool, 'updateHandoffLiveCard').mockResolvedValue();
    try {
      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const body = JSON.stringify(event);
      const denied = await requestJson(handle.port, path, { method: 'POST', body });
      expect(denied.status).toBe(401);
      expect(update).not.toHaveBeenCalled();
      const accepted = await requestJson(handle.port, path, {
        method: 'POST', body, headers: trustedHostHeaders('POST', path, handle.port),
      });
      expect(accepted.status).toBe(200);
      expect(update).toHaveBeenCalledExactlyOnceWith(ds, event);
    } finally { find.mockRestore(); update.mockRestore(); }
  });

  it('rejects malformed, missing and API-only targets without card effects', async () => {
    const find = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);
    const update = vi.spyOn(workerPool, 'updateHandoffLiveCard').mockResolvedValue();
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const post = (value: unknown) => requestJson(handle!.port, path, { method: 'POST', body: JSON.stringify(value) });
      expect((await post({ ...event, kind: 'complete' })).status).toBe(400);
      expect((await post(event)).json.error).toBe('session_not_active');
      find.mockReturnValue({ session: { status: 'active' }, chatId: 'http_async_fixture', scope: 'chat', chatType: 'group' } as any);
      expect((await post(event)).json.error).toBe('live_stage_unavailable');
      expect(update).not.toHaveBeenCalled();
    } finally { find.mockRestore(); update.mockRestore(); }
  });

  it('returns a conflict when a delayed connector event belongs to an old turn', async () => {
    const find = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { status: 'active' }, chatId: 'oc_fixture', scope: 'chat', chatType: 'group',
    } as any);
    const update = vi.spyOn(workerPool, 'updateHandoffLiveCard').mockRejectedValue(new Error('stale_live_stage'));
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await requestJson(handle.port, path, { method: 'POST', body: JSON.stringify(event) });
      expect(res.status).toBe(409);
      expect(res.json).toEqual({ ok: false, error: 'stale_live_stage' });
    } finally { find.mockRestore(); update.mockRestore(); }
  });
});

describe('POST /api/sessions/:sessionId/rename', () => {
  it.each([
    ['codex', '/bin/codex'],
    ['traex', '/bin/traex'],
  ] as const)('updates the canonical title and requests native sync from a live %s worker', async (cliId, cliPathOverride) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-session-rename-'));
    const prevDataDir = config.session.dataDir;
    const events: any[] = [];
    const off = dashboardEventBus.subscribe(event => events.push(event));
    const send = vi.fn();
    let findSpy: ReturnType<typeof vi.spyOn> | undefined;
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('test-app');
      const session = sessionStore.createSession('oc_rename', 'om_rename', 'Old title', 'group');
      session.cliId = cliId;
      session.cliPathOverride = cliPathOverride;
      session.backendType = 'tmux';
      sessionStore.updateSession(session);

      const active = {
        session,
        worker: { killed: false, connected: true, send },
        workerPort: 1234,
        workerToken: 'token',
        larkAppId: 'app',
        chatId: session.chatId,
        chatType: 'group',
        scope: 'thread',
        spawnedAt: Date.now(),
        cliVersion: '1',
        lastMessageAt: Date.now(),
        hasHistory: true,
      } as any;
      findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(active);

      setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const renamePath = `/api/sessions/${session.sessionId}/rename`;
      const res = await fetch(`http://127.0.0.1:${handle.port}${renamePath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...trustedHostHeaders('POST', renamePath, handle.port),
        },
        body: JSON.stringify({ title: '  New\tTitle\u001b  ' }),
      });

      expect(res.status).toBe(200);
      const renameResult = await res.json();
      expect(renameResult).toEqual({
        ok: true,
        title: 'New Title',
        titleUpdatedAt: expect.any(String),
        titleSource: 'dashboard',
        agentSync: 'requested',
      });
      expect(sessionStore.getSession(session.sessionId)).toMatchObject({
        title: 'New Title',
        titleUpdatedAt: renameResult.titleUpdatedAt,
        titleSource: 'dashboard',
        nativeSessionTitle: 'New Title',
        nativeSessionTitleUserDefined: true,
      });
      expect(send).toHaveBeenCalledWith({ type: 'rename_session', title: 'New Title' });
      expect(events).toContainEqual({
        type: 'session.update',
        body: {
          sessionId: session.sessionId,
          patch: {
            title: 'New Title',
            titleUpdatedAt: renameResult.titleUpdatedAt,
            titleSource: 'dashboard',
          },
        },
      });
    } finally {
      findSpy?.mockRestore();
      off();
      sessionStore.init('test-app');
      config.session.dataDir = prevDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/sessions/:sessionId/close', () => {
  it('admin recovery requires a host signature and an exact token; stale receipts do not stop a session', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = '/api/sessions/nonexistent/close';
    const url = `http://127.0.0.1:${handle.port}${path}`;
    expect((await fetch(url, {method:'POST', body:JSON.stringify({executionCapacityRecovery:{token:'stale'}})})).status).toBe(403);
    const malformed = await fetch(url, {method:'POST', headers:trustedHostHeaders('POST',path,handle.port),
      body:JSON.stringify({executionCapacityRecovery:{}})});
    expect(malformed.status).toBe(400);
    const result = await fetch(url, {method:'POST', headers:trustedHostHeaders('POST',path,handle.port),
      body:JSON.stringify({executionCapacityRecovery:{token:'stale'}})});
    expect(result.status).toBe(200);
    expect((await result.json()).capacityRecovery?.released).toBe(false);
  });

  it('returns 200 with ok=true even when session does not exist (idempotent)', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const path = '/api/sessions/nonexistent/close';
    const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST',
      headers: trustedHostHeaders('POST', path, handle.port),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });
});

describe('POST /api/sessions/:sessionId/durable-send', () => {
  it('authenticates the Session and returns only the daemon-settled message id', async () => {
    const active = {
      session: {
        sessionId: 'session-durable-send',
        rootMessageId: 'om_root',
        chatId: 'oc_chat',
        scope: 'thread',
        title: 'fixture',
        status: 'active',
        createdAt: Date.now(),
        larkAppId: 'cli_test',
      },
      larkAppId: 'cli_test',
      chatId: 'oc_chat',
      chatType: 'group',
    } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(active);
    const deliver = vi.fn(async () => ({ kind: 'delivered' as const, messageId: 'om_outbox' }));
    setDurableSessionSendHandler(deliver);
    setIpcAuthSecret(TEST_IPC_SECRET);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = '/api/sessions/session-durable-send/durable-send';
      const payload = {
        turnId: 'om_turn',
        target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
        content: '{"schema":"2.0"}',
        msgType: 'interactive',
        providerUuid: 'bts_fixture',
        hookContext: { sessionId: 'session-durable-send' },
      };
      const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...trustedHostHeaders('POST', path, handle.port),
        },
        body: JSON.stringify(payload),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        kind: 'delivered',
        messageId: 'om_outbox',
      });
      expect(deliver).toHaveBeenCalledWith({
        daemonSession: active,
        ...payload,
      });
    } finally {
      findSpy.mockRestore();
    }
  });

  it('fails closed when the durable handler is unavailable', async () => {
    const active = {
      larkAppId: 'cli_test',
      session: { sessionId: 'session-durable-send', status: 'active' },
    } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(active);
    setIpcAuthSecret(TEST_IPC_SECRET);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = '/api/sessions/session-durable-send/durable-send';
      const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...trustedHostHeaders('POST', path, handle.port),
        },
        body: JSON.stringify({
          turnId: 'om_turn',
          target: { kind: 'reply', messageId: 'om_root', replyInThread: true },
          content: 'hello',
          msgType: 'text',
          providerUuid: 'bts_fixture',
        }),
      });

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ ok: false, error: 'durable_primary_unavailable' });
    } finally {
      findSpy.mockRestore();
    }
  });
});

describe('POST /api/sessions/:sessionId/lock', () => {
  it('persists the lock flag and publishes a dashboard patch', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-lock-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const seen: any[] = [];
    const off = dashboardEventBus.subscribe(e => seen.push(e));
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('test-app');
      const session = sessionStore.createSession('oc_lock', 'om_lock', 'lock me', 'group');

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const lockRes = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${session.sessionId}/lock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ locked: true }),
      });

      expect(lockRes.status).toBe(200);
      expect(await lockRes.json()).toEqual({ ok: true, locked: true });
      expect(sessionStore.getSession(session.sessionId)?.locked).toBe(true);
      expect(seen).toContainEqual({
        type: 'session.update',
        body: { sessionId: session.sessionId, patch: { locked: true } },
      });

      const unlockRes = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${session.sessionId}/lock`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ locked: false }),
      });

      expect(unlockRes.status).toBe(200);
      expect(await unlockRes.json()).toEqual({ ok: true, locked: false });
      expect(sessionStore.getSession(session.sessionId)?.locked).toBeUndefined();
    } finally {
      off();
      sessionStore.init('test-app');
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects malformed lock payloads', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/anything/lock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ locked: 'yes' }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: 'bad_locked' });
  });
});

describe('POST /api/sessions/:sessionId/board queued activation', () => {
  it('returns the activation failure without publishing a false in-progress success', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-board-activation-'));
    const previousDataDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const appId = 'test-board-activation-app';
    const events: any[] = [];
    const off = dashboardEventBus.subscribe(event => events.push(event));
    try {
      config.session.dataDir = dataDir;
      registerBot({
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        defaultWorkingDir: '/tmp',
        workingDir: '/tmp',
        workingDirs: ['/tmp'],
      } as any);
      setLarkAppId(appId);
      sessionStore.init(appId);
      const session = sessionStore.createSession('oc_board', 'om_board', 'queued board task', 'group');
      Object.assign(session, {
        larkAppId: appId,
        scope: 'thread',
        workingDir: '/tmp',
        queued: true,
        queuedPrompt: 'queued board payload',
        kanbanColumn: 'backlog',
      });
      sessionStore.updateSession(session);
      const ds = {
        session,
        worker: null,
        workerPort: null,
        workerToken: null,
        larkAppId: appId,
        chatId: session.chatId,
        chatType: 'group',
        scope: 'thread',
        spawnedAt: Date.now(),
        cliVersion: 'test',
        lastMessageAt: Date.now(),
        hasHistory: false,
        workingDir: '/tmp',
        pendingPrompt: session.queuedPrompt,
      } as any;
      workerPool.setActiveSessionsRegistry(new Map([[sessionKey(session.rootMessageId, appId), ds]]));
      workerPool.initWorkerPool({
        sessionReply: vi.fn(async () => 'om_reply'),
        getSessionWorkingDir: () => { throw new Error('forced pre-init failure'); },
        getActiveCount: () => 1,
        closeSession: vi.fn(),
      });
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(
        `http://127.0.0.1:${handle.port}/api/sessions/${session.sessionId}/board`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ column: 'in_progress', position: 7 }),
        },
      );

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ ok: false, error: 'forced pre-init failure' });
      expect(sessionStore.getSession(session.sessionId)).toMatchObject({
        queued: true,
        queuedPrompt: 'queued board payload',
        kanbanColumn: 'backlog',
      });
      expect(events).not.toContainEqual(expect.objectContaining({
        type: 'session.update',
        body: expect.objectContaining({ sessionId: session.sessionId }),
      }));
    } finally {
      off();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
      workerPool.initWorkerPool({
        sessionReply: vi.fn(async () => 'om_reply'),
        getSessionWorkingDir: () => '/tmp',
        getActiveCount: () => 0,
        closeSession: vi.fn(),
      });
      sessionStore.init('test-app');
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/sessions/:sessionId/restart', () => {
  it('sends a restart IPC message to the live worker', async () => {
    const send = vi.fn();
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-restart', cliId: 'codex' },
      worker: { send, killed: false },
      adoptedFrom: undefined,
    } as any);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-restart/restart`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, sessionId: 's-restart', cliId: 'codex' });
    // Correlated through the restart coordinator (#1863): the attemptId-matched
    // restart_result is what lifts the workerReady fence after the respawn.
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'restart', attemptId: expect.any(String), reason: 'operator' }));
    findSpy.mockRestore();
  });

  it.each(['chat', 'thread'] as const)('Dashboard restart stays silent in %s', async scope => {
    const [bot] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: 'restart-test', larkAppSecret: 'fake', cliId: 'pi', suppressDashboardRestartNotice: true,
    }]));
    registerBot(bot);
    const find = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      larkAppId: 'restart-test', chatId: 'oc_test', scope, worker: { send: vi.fn(), killed: false },
      session: { sessionId: 's-quiet', cliId: 'pi', rootMessageId: 'om_root' },
    } as any);
    const restart = vi.spyOn(workerPool, 'requestSessionRestart')
      .mockReturnValue({ attemptId: 'test', joined: false });
    const mode = vi.spyOn(larkClient, 'getChatMode').mockResolvedValue('p2p');
    const update = vi.spyOn(larkClient, 'updateMessage').mockResolvedValue(undefined);
    const send = vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_test');
    const reply = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_test');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-quiet/restart`, { method: 'POST' });
      expect(res.status).toBe(200);
      expect(restart).toHaveBeenCalledOnce();
      const observer = restart.mock.calls[0]![1]!;
      await observer.notify('in_progress', 'test');
      await observer.notify('succeeded', 'test');
      await observer.notify('failed', 'failed-attempt');
      await observer.notify('timed_out', 'timeout-attempt');
      expect(update).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(reply).not.toHaveBeenCalled();
    } finally {
      for (const spy of [find, restart, mode, send, reply, update]) spy.mockRestore();
    }
  });

  it('uses the frozen compatible runtime name in the restart notice', async () => {
    registerBot({
      larkAppId: 'runtime-app',
      larkAppSecret: 'secret',
      cliId: 'codex',
      cliPathOverride: 'new-vendor-codex',
      cliRuntime: {
        id: 'new-vendor-codex',
        displayName: 'New Live Name',
        executable: 'new-vendor-codex',
        update: { provider: 'none' },
      },
    });
    const replySpy = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_notice');
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      larkAppId: 'runtime-app',
      chatId: 'oc_runtime',
      scope: 'thread',
      session: {
        sessionId: 's-runtime-restart',
        rootMessageId: 'om_runtime_root',
        cliId: 'codex',
        cliPathOverride: 'vendor-codex',
        cliRuntime: {
          id: 'vendor-codex',
          displayName: 'Frozen Vendor Codex',
          executable: 'vendor-codex',
          source: 'configured',
          update: { provider: 'auto' },
        },
      },
      worker: { send: vi.fn(), killed: false },
      adoptedFrom: undefined,
    } as any);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(
        `http://127.0.0.1:${handle.port}/api/sessions/s-runtime-restart/restart`,
        { method: 'POST' },
      );

      expect(res.status).toBe(200);
      await vi.waitFor(() => expect(replySpy).toHaveBeenCalled());
      // The restart status card, posted into the thread.
      expect(replySpy.mock.calls[0]![3]).toBe('interactive');
      const title = JSON.parse(replySpy.mock.calls[0]![2] as string).header.title.content as string;
      expect(title).toContain('Frozen Vendor Codex');
      expect(title).not.toContain('New Live Name');
    } finally {
      replySpy.mockRestore();
      findSpy.mockRestore();
    }
  });

  it('rejects unknown sessions without creating a restart side effect', async () => {
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/missing/restart`, { method: 'POST' });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: 'session_not_active' });
    findSpy.mockRestore();
  });

  it('rejects adopt/observed sessions without restarting (would kill the user pane)', async () => {
    const send = vi.fn();
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-adopt', cliId: 'codex' },
      worker: { send, killed: false },
      adoptedFrom: { source: 'tmux', tmuxTarget: '0:1.0', cwd: '/x' },
    } as any);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-adopt/restart`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: 'adopt_restart_unsupported' });
    expect(send).not.toHaveBeenCalled();
    expect(forkSpy).not.toHaveBeenCalled();
    findSpy.mockRestore();
    forkSpy.mockRestore();
  });

  it('rejects Riff sessions with close-and-recreate guidance', async () => {
    const send = vi.fn();
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-riff', cliId: 'riff', backendType: 'riff' },
      worker: { send, killed: false },
      adoptedFrom: undefined,
    } as any);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-riff/restart`, { method: 'POST' });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe('remote_restart_unsupported');
    expect(String(body.message)).toMatch(/Riff.*不支持重启.*\/close/);
    expect(send).not.toHaveBeenCalled();
    expect(forkSpy).not.toHaveBeenCalled();
    findSpy.mockRestore();
    forkSpy.mockRestore();
  });

  it('rejects Mojo restarts with the same remote guard (gate 4: restart cancels the remote session)', async () => {
    const send = vi.fn();
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-mojo-rst', cliId: 'mojo', backendType: 'mojo' },
      worker: { send, killed: false },
      adoptedFrom: undefined,
    } as any);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-mojo-rst/restart`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: 'remote_restart_unsupported',
    });
    // Neither the restart IPC (whose mojo teardown cancels the remote session)
    // nor a refork may have fired.
    expect(send).not.toHaveBeenCalled();
    expect(forkSpy).not.toHaveBeenCalled();
    findSpy.mockRestore();
    forkSpy.mockRestore();
  });

  it('revives a worker-less but active session through the restart coordinator (matches the Feishu card path)', async () => {
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    const restartSpy = vi.spyOn(workerPool, 'requestSessionRestart')
      .mockReturnValue({ attemptId: 'attempt-revive', joined: false });
    const ds = {
      session: { sessionId: 's-revive', cliId: 'codex' },
      worker: null,
      adoptedFrom: undefined,
      hasHistory: true,
    } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-revive/restart`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, sessionId: 's-revive', cliId: 'codex', revived: true });
    // A correlated attempt (pane teardown + fork with a restartAttemptId, resume
    // from ds.hasHistory) — not a bare forkWorker whose result nobody hears.
    expect(restartSpy).toHaveBeenCalledTimes(1);
    expect(restartSpy).toHaveBeenCalledWith(
      ds,
      expect.objectContaining({ source: 'dashboard' }),
      { allowUnconfirmedActivationReplay: true },
    );
    expect(forkSpy).not.toHaveBeenCalled();
    findSpy.mockRestore();
    restartSpy.mockRestore();
    forkSpy.mockRestore();
  });

  it('returns 502 when sending the restart IPC throws (e.g. closed channel)', async () => {
    const send = vi.fn(() => { throw new Error('ERR_IPC_CHANNEL_CLOSED'); });
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-throw', cliId: 'codex' },
      worker: { send, killed: false },
      adoptedFrom: undefined,
    } as any);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-throw/restart`, { method: 'POST' });

    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ ok: false });
    findSpy.mockRestore();
  });
});

describe('POST /api/sessions/:sessionId/wake', () => {
  it('cold-resumes a worker-less active session without sending a prompt', async () => {
    const ds = {
      session: { sessionId: 's-list-wake', cliId: 'codex' },
      worker: null,
      adoptedFrom: undefined,
      hasHistory: true,
    } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockReturnValue(true);

    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-list-wake/wake`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, sessionId: 's-list-wake', woke: true });
      expect(forkSpy).toHaveBeenCalledWith(ds, '', true);
    } finally {
      findSpy.mockRestore();
      forkSpy.mockRestore();
    }
  });

  it('does not restart a live worker when a Lark wake races the local picker', async () => {
    const send = vi.fn();
    const ds = {
      session: { sessionId: 's-list-race', cliId: 'codex' },
      worker: { send, killed: false },
      adoptedFrom: undefined,
      hasHistory: true,
    } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const forkSpy = vi.spyOn(workerPool, 'forkWorker');

    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-list-race/wake`, { method: 'POST' });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, woke: false, reason: 'already_running' });
      expect(send).not.toHaveBeenCalled();
      expect(forkSpy).not.toHaveBeenCalled();
    } finally {
      findSpy.mockRestore();
      forkSpy.mockRestore();
    }
  });

  it('times out while another turn holds the bot mutation gate and never wakes later', async () => {
    const appId = 'app-list-wake-timeout';
    const ds = {
      larkAppId: appId,
      session: { sessionId: 's-list-timeout', cliId: 'codex' },
      worker: null,
      adoptedFrom: undefined,
      hasHistory: true,
    } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const forkSpy = vi.spyOn(workerPool, 'forkWorker');
    let releaseAdmission!: () => void;
    let markAdmissionStarted!: () => void;
    const admissionStarted = new Promise<void>(resolve => { markAdmissionStarted = resolve; });
    const admissionHold = new Promise<void>(resolve => { releaseAdmission = resolve; });
    const admission = withBotTurnAdmission(appId, async () => {
      markAdmissionStarted();
      await admissionHold;
    });

    try {
      await admissionStarted;
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const path = '/api/sessions/s-list-timeout/wake';
      const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: 'POST',
        headers: { [SESSION_WAKE_DEADLINE_HEADER]: String(Date.now() + 50) },
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'wake_mutation_timeout' });
      expect(forkSpy).not.toHaveBeenCalled();

      releaseAdmission();
      await admission;
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(forkSpy).not.toHaveBeenCalled();
    } finally {
      releaseAdmission();
      await admission;
      findSpy.mockRestore();
      forkSpy.mockRestore();
      __testOnly_resetBotTurnMutationGates();
    }
  });

  it('rejects a Riff-backed wake: a remote lineage must never be locally re-forked', async () => {
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => true as any);
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-riff-wake', cliId: 'riff', backendType: 'riff' },
      worker: null,
      adoptedFrom: undefined,
      hasHistory: true,
    } as any);

    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-riff-wake/wake`, { method: 'POST' });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'remote_wake_unsupported' });
      expect(forkSpy).not.toHaveBeenCalled();
    } finally {
      findSpy.mockRestore();
      forkSpy.mockRestore();
    }
  });

  it('rejects a Mojo-backed wake with the same remote guard (not just riff)', async () => {
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => true as any);
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-mojo-wake', cliId: 'mojo', backendType: 'mojo' },
      worker: null,
      adoptedFrom: undefined,
      hasHistory: true,
    } as any);

    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-mojo-wake/wake`, { method: 'POST' });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'remote_wake_unsupported' });
      expect(forkSpy).not.toHaveBeenCalled();
    } finally {
      findSpy.mockRestore();
      forkSpy.mockRestore();
    }
  });
});

describe('POST /api/sessions/:sessionId/suspend', () => {
  it('suspends a live session via suspendWorker (manual_suspend reason)', async () => {
    const ds = {
      session: { sessionId: 's-susp', cliId: 'claude-code' },
      initConfig: { backendType: 'tmux' },
      worker: { send: vi.fn(), killed: false },
      adoptedFrom: undefined,
    } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-susp/suspend`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, sessionId: 's-susp', suspended: true });
    expect(suspendSpy).toHaveBeenCalledWith(ds, 'manual_suspend');
    findSpy.mockRestore();
    suspendSpy.mockRestore();
  });

  it('404s for sessions that are not active', async () => {
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(undefined);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/missing/suspend`, { method: 'POST' });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: 'session_not_active' });
    findSpy.mockRestore();
  });

  it('409s before suspension while durable Codex App dispatch ownership is non-empty', async () => {
    const ds = {
      session: {
        sessionId: 's-owned',
        cliId: 'codex-app',
        codexAppDispatchLedger: [
          { dispatchId: 'd-1', turnId: 't-1', state: 'prepared', content: 'owned' },
        ],
      },
      worker: { send: vi.fn(), killed: false },
      adoptedFrom: undefined,
    } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-owned/suspend`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: 'codex_app_dispatch_pending' });
    expect(suspendSpy).not.toHaveBeenCalled();
    findSpy.mockRestore();
    suspendSpy.mockRestore();
  });

  it('rejects adopt/observed sessions (suspending would kill the user pane)', async () => {
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-adopt-susp', cliId: 'codex' },
      worker: { send: vi.fn(), killed: false },
      adoptedFrom: { source: 'tmux', tmuxTarget: '0:1.0', cwd: '/x' },
    } as any);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-adopt-susp/suspend`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: 'adopt_suspend_unsupported' });
    expect(suspendSpy).not.toHaveBeenCalled();
    findSpy.mockRestore();
    suspendSpy.mockRestore();
  });

  it('is idempotent when the worker is already gone (idle-suspended earlier)', async () => {
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(true);
    const clearResumeSpy = vi.spyOn(workerPool, 'clearPromptInjectionResumeForExternalSuspend').mockReturnValue(true);
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-gone', cliId: 'codex' },
      worker: null,
      adoptedFrom: undefined,
    } as any);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-gone/suspend`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, suspended: false, reason: 'no_live_worker' });
    expect(suspendSpy).not.toHaveBeenCalled();
    expect(clearResumeSpy).toHaveBeenCalledWith('s-gone');
    findSpy.mockRestore();
    suspendSpy.mockRestore();
    clearResumeSpy.mockRestore();
  });

  it('409s when the backend is not suspendable (suspendWorker returns false)', async () => {
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-pty', cliId: 'codex' },
      worker: { send: vi.fn(), killed: false },
      adoptedFrom: undefined,
    } as any);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync').mockResolvedValue(false);

    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-pty/suspend`, { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: 'backend_not_suspendable' });
    findSpy.mockRestore();
    suspendSpy.mockRestore();
  });
});

describe('PUT /api/bot-read-isolation', () => {
  for (const enabled of [false, true]) {
    it(`treats ${enabled}→${enabled} as a no-op even with active and persisted pending owners`, async () => {
      const appId = `test-read-isolation-noop-${enabled}`;
      registerBot({
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex-app',
        workingDir: process.cwd(),
        workingDirs: [process.cwd()],
        readIsolation: enabled,
      } as any);
      setLarkAppId(appId);
      const pendingLedger = [
        { dispatchId: 'd-noop', turnId: 't-noop', state: 'accepted', content: 'owned' },
      ];
      const previousRegistry = workerPool.getActiveSessionsRegistry();
      workerPool.setActiveSessionsRegistry(new Map([['active-noop', {
        larkAppId: appId,
        session: { sessionId: 's-active-noop', codexAppDispatchLedger: pendingLedger },
        worker: { send: vi.fn(), killed: false },
      } as any]]));
      const listSpy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([{
        sessionId: 's-persisted-noop',
        chatId: 'oc_noop',
        rootMessageId: 'om_noop',
        title: 'persisted pending no-op',
        status: 'active',
        createdAt: new Date().toISOString(),
        larkAppId: appId,
        backendType: 'tmux',
        codexAppDispatchLedger: pendingLedger,
      } as any]);
      const updateSpy = vi.spyOn(sandboxStore, 'updateBotReadIsolation');
      const probeSpy = vi.spyOn(persistentBackend, 'probePersistentBackendTarget');
      const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync');
      try {
        handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
        const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-read-isolation`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled }),
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
          ok: true,
          readIsolation: enabled,
          suspendedSessions: 0,
          changed: false,
        });
        expect(listSpy).not.toHaveBeenCalled();
        expect(updateSpy).not.toHaveBeenCalled();
        expect(probeSpy).not.toHaveBeenCalled();
        expect(suspendSpy).not.toHaveBeenCalled();
      } finally {
        suspendSpy.mockRestore();
        probeSpy.mockRestore();
        updateSpy.mockRestore();
        listSpy.mockRestore();
        workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
      }
    });
  }

  it('rejects before persisting or suspending when any bot session owns a Codex App dispatch', async () => {
    const appId = 'test-read-isolation-owned';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      readIsolation: true,
    } as any);
    const owned = {
      larkAppId: appId,
      session: {
        sessionId: 's-read-isolation-owned',
        codexAppDispatchLedger: [
          { dispatchId: 'd-1', turnId: 't-1', state: 'prepared', content: 'owned' },
        ],
      },
      worker: { send: vi.fn(), killed: false },
    } as any;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map([['owned', owned]]));
    setLarkAppId(appId);
    const suspendSpy = vi.spyOn(workerPool, 'suspendWorkerAsync');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-read-isolation`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'codex_app_dispatch_pending' });
      expect(suspendSpy).not.toHaveBeenCalled();
    } finally {
      suspendSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
    }
  });

  it('refuses read-isolation disable before persistence while an old-policy active session can resume', async () => {
    const appId = 'test-read-isolation-active-disable';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      readIsolation: true,
    } as any);
    const workerless = {
      larkAppId: appId,
      session: { sessionId: 's-read-isolation-active-disable', backendType: 'tmux' },
      initConfig: { backendType: 'tmux' },
      // A quiet restart/crash can leave worker=null while its old read-isolated
      // pane survives and remains attachable.
      worker: null,
    } as any;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map([['workerless', workerless]]));
    setLarkAppId(appId);
    const updateSpy = vi.spyOn(sandboxStore, 'persistBotReadIsolation');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-read-isolation`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'read_isolation_active_sessions' });
      expect(updateSpy).not.toHaveBeenCalled();
      expect(sandboxStore.getBotReadIsolation(appId)).toBe(true);
    } finally {
      updateSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
    }
  });

  it.runIf(process.platform === 'darwin')('refuses read-isolation enable before persistence while a write-only pane can survive restart', async () => {
    const appId = 'test-read-isolation-active-enable';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      sandbox: true,
    } as any);
    const workerless = {
      larkAppId: appId,
      session: { sessionId: 's-write-only-active', backendType: 'tmux', sandbox: true },
      initConfig: { backendType: 'tmux', sandbox: true, readIsolation: false },
      worker: null,
    } as any;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map([['workerless-write-only', workerless]]));
    setLarkAppId(appId);
    const updateSpy = vi.spyOn(sandboxStore, 'persistBotReadIsolation');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-read-isolation`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'read_isolation_active_sessions' });
      expect(updateSpy).not.toHaveBeenCalled();
      expect(sandboxStore.getBotReadIsolation(appId)).toBe(false);
    } finally {
      updateSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
    }
  });

  it('refuses before persistence for a durable active row omitted from the runtime registry', async () => {
    const appId = 'test-read-isolation-persisted-active';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      readIsolation: true,
    } as any);
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    setLarkAppId(appId);
    const listSpy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([{
      sessionId: 's-persisted-not-restored',
      chatId: 'oc_persisted',
      rootMessageId: 'om_persisted',
      title: 'persisted active',
      status: 'active',
      createdAt: new Date().toISOString(),
      larkAppId: appId,
      backendType: 'tmux',
      // Deliberately points at this live Vitest process. A closed row must not
      // treat a reused pid as teardown authority; the stamped pane probe is.
      pid: process.pid,
    } as any]);
    const updateSpy = vi.spyOn(sandboxStore, 'updateBotReadIsolation');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-read-isolation`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'read_isolation_active_sessions' });
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
      listSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
    }
  });

  it('waits for a just-closed persistent backing to disappear before changing policy', async () => {
    const appId = 'test-read-isolation-close-teardown';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      readIsolation: true,
    } as any);
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    setLarkAppId(appId);
    const listSpy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([{
      sessionId: 's-just-closed',
      chatId: 'oc_closed',
      rootMessageId: 'om_closed',
      title: 'just closed',
      status: 'closed',
      createdAt: new Date().toISOString(),
      larkAppId: appId,
      backendType: 'tmux',
    } as any]);
    const probeSpy = vi.spyOn(persistentBackend, 'probePersistentBackendTarget')
      .mockReturnValueOnce('exists')
      .mockReturnValue('missing');
    const updateSpy = vi.spyOn(sandboxStore, 'updateBotReadIsolation')
      .mockResolvedValue({ ok: true, readIsolation: false });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const endpoint = `http://127.0.0.1:${handle.port}/api/bot-read-isolation`;
      const request = () => fetch(endpoint, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });

      const first = await request();
      expect(first.status).toBe(409);
      expect(await first.json()).toMatchObject({
        ok: false,
        error: 'read_isolation_teardown_unverified',
      });
      expect(updateSpy).not.toHaveBeenCalled();

      const second = await request();
      expect(second.status).toBe(200);
      expect(await second.json()).toMatchObject({
        ok: true,
        readIsolation: false,
        suspendedSessions: 0,
      });
      expect(updateSpy).toHaveBeenCalledOnce();
      expect(probeSpy).toHaveBeenCalledWith({ backendType: 'tmux', sessionName: 'bmx-s-just-c' });
    } finally {
      updateSpy.mockRestore();
      probeSpy.mockRestore();
      listSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
    }
  });

  it('probes a closed tmux row on the server its pane was frozen onto, not the default one', async () => {
    const appId = 'test-read-isolation-dedicated-socket';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      readIsolation: true,
    } as any);
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    setLarkAppId(appId);
    const listSpy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([{
      sessionId: 's-dedicated',
      chatId: 'oc_dedicated',
      rootMessageId: 'om_dedicated',
      title: 'closed on the dedicated socket',
      status: 'closed',
      createdAt: new Date().toISOString(),
      larkAppId: appId,
      backendType: 'tmux',
      persistentBackendTarget: { backendType: 'tmux', sessionName: 'bmx-s-dedica', socketName: 'botmux' },
    } as any]);
    // The pane is still alive on `-L botmux`; the default server knows nothing of it.
    const probeSpy = vi.spyOn(persistentBackend, 'probePersistentBackendTarget')
      .mockImplementation(target => (target.backendType === 'tmux' && target.socketName === 'botmux' ? 'exists' : 'missing'));
    const updateSpy = vi.spyOn(sandboxStore, 'updateBotReadIsolation')
      .mockResolvedValue({ ok: true, readIsolation: false });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-read-isolation`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'read_isolation_teardown_unverified' });
      expect(updateSpy).not.toHaveBeenCalled();
      expect(probeSpy).toHaveBeenCalledWith({ backendType: 'tmux', sessionName: 'bmx-s-dedica', socketName: 'botmux' });
    } finally {
      updateSpy.mockRestore();
      probeSpy.mockRestore();
      listSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
    }
  });

  it('probes a closed hc row on the core its terminal was frozen onto', async () => {
    const appId = 'test-read-isolation-hc-core';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      readIsolation: true,
    } as any);
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    setLarkAppId(appId);
    const frozen = {
      backendType: 'hc' as const,
      sessionName: 'bmx-s-hc-fro',
      hcSession: 'botmux',
      socket: '/tmp/frozen-hc-core/herdr-core/botmux.sock',
    };
    const listSpy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([{
      sessionId: 's-hc-frozen',
      chatId: 'oc_hc',
      rootMessageId: 'om_hc',
      title: 'closed on a frozen hc core',
      status: 'closed',
      createdAt: new Date().toISOString(),
      larkAppId: appId,
      backendType: 'hc',
      persistentBackendTarget: frozen,
    } as any]);
    const probeSpy = vi.spyOn(persistentBackend, 'probePersistentBackendTarget')
      .mockImplementation(target => (target.backendType === 'hc' && target.socket === frozen.socket ? 'unknown' : 'missing'));
    const nameProbeSpy = vi.spyOn(persistentBackend, 'probePersistentSession').mockReturnValue('missing');
    const updateSpy = vi.spyOn(sandboxStore, 'updateBotReadIsolation')
      .mockResolvedValue({ ok: true, readIsolation: false });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-read-isolation`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ ok: false, error: 'read_isolation_teardown_unverified' });
      expect(updateSpy).not.toHaveBeenCalled();
      expect(probeSpy).toHaveBeenCalledWith(frozen);
      expect(nameProbeSpy).not.toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
      nameProbeSpy.mockRestore();
      probeSpy.mockRestore();
      listSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
    }
  });

  it('does not synchronously fan out legacy closed rows across every persistent backend', async () => {
    const appId = 'test-read-isolation-legacy-backing';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex-app',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      readIsolation: true,
    } as any);
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    setLarkAppId(appId);
    const listSpy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([{
      sessionId: 's-legacy-no-backend',
      chatId: 'oc_legacy',
      rootMessageId: 'om_legacy',
      title: 'legacy closed',
      status: 'closed',
      createdAt: new Date().toISOString(),
      larkAppId: appId,
      // Deliberately no backendType stamp.
    } as any]);
    const probeSpy = vi.spyOn(persistentBackend, 'probePersistentBackendTarget');
    const updateSpy = vi.spyOn(sandboxStore, 'updateBotReadIsolation')
      .mockResolvedValue({ ok: true, readIsolation: false });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-read-isolation`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        readIsolation: false,
      });
      expect(updateSpy).toHaveBeenCalledOnce();
      expect(probeSpy).not.toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
      probeSpy.mockRestore();
      listSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
    }
  });
});

describe('POST /api/sessions/:sessionId/resume', () => {
  it.each([false, true])('reports whether the native CLI history can return through the real resume command (native ID: %s)', async nativeId => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-cli-resume-native-'));
    const previousDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const appId = 'cli_resume_receipt';
    const lark = await import('../src/im/lark/client.js');
    const reply = vi.spyOn(lark, 'replyMessage').mockRejectedValue(new Error('chat notification unavailable'));
    let server: IpcServerHandle | undefined;
    try {
      config.session.dataDir = dataDir;
      const dir = join(dataDir, '.botmux');
      mkdirSync(dir);
      writeFileSync(join(dir, '.dashboard-secret'), 'isolated-resume-fixture', { mode: 0o600 });
      registerBot({ larkAppId: appId, larkAppSecret: 'dummy', cliId: 'copilot', workingDir: dataDir, workingDirs: [dataDir] } as any);
      setLarkAppId(appId);
      sessionStore.init(appId);
      workerPool.setActiveSessionsRegistry(new Map());
      const session = sessionStore.createSession('oc_synthetic', 'om_synthetic', 'Known conversation', 'group');
      Object.assign(session, { scope: 'thread', larkAppId: appId, cliId: 'copilot', workingDir: dataDir,
        ...(nativeId ? { cliSessionId: 'existing-native-id' } : {}) });
      sessionStore.updateSession(session);
      sessionStore.closeSession(session.sessionId);
      server = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, appId + '.json'), JSON.stringify({ larkAppId: appId, ipcPort: server.port, lastHeartbeat: Date.now() }));
      const child = spawnTsScript('src/cli.ts', ['resume', session.sessionId], {
        env: { PATH: process.env.PATH, HOME: dataDir, USERPROFILE: dataDir, SESSION_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout!.on('data', chunk => { stdout += String(chunk); });
      child.stderr!.on('data', chunk => { stderr += String(chunk); });
      const exit = await new Promise<number | null>((done, fail) => { child.on('error', fail); child.on('close', done); });
      expect(exit, stderr).toBe(0);
      expect(sessionStore.getSession(session.sessionId)?.status).toBe('active');
      expect(stdout).toContain('Known conversation');
      expect(stdout.includes('旧上下文不会带回')).toBe(!nativeId);
      expect(stdout).not.toContain('已在原话题留通知');
      expect(reply).toHaveBeenCalledOnce();
    } finally {
      await server?.close();
      reply.mockRestore();
      config.session.dataDir = previousDir;
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('reports the restored Kimi session when bot env relocates KIMI_CODE_HOME', async () => {
    // R2 regression for PR #4275 (review 6137110490): the resume receipt probe
    // must compose the bot env overlay like the worker probe. A Kimi bot with
    // `env.KIMI_CODE_HOME` keeps its native session only in that directory; the
    // daemon process and the spawned CLI child both lack the variable. The
    // receipt must still find the custom-home session and promise restored
    // history, matching the worker's `--session` resume.
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-cli-resume-kimi-env-'));
    const previousDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const appId = 'cli_resume_kimi_env';
    const lark = await import('../src/im/lark/client.js');
    const reply = vi.spyOn(lark, 'replyMessage').mockRejectedValue(new Error('chat notification unavailable'));
    let server: IpcServerHandle | undefined;
    try {
      config.session.dataDir = dataDir;
      mkdirSync(join(dataDir, '.botmux'), { recursive: true });
      writeFileSync(join(dataDir, '.botmux', '.dashboard-secret'), 'isolated-resume-fixture', { mode: 0o600 });
      const kimiHome = join(dataDir, 'custom-kimi-home');
      registerBot({
        larkAppId: appId, larkAppSecret: 'dummy', cliId: 'kimi',
        workingDir: dataDir, workingDirs: [dataDir],
        env: { KIMI_CODE_HOME: kimiHome },
      } as any);
      setLarkAppId(appId);
      sessionStore.init(appId);
      workerPool.setActiveSessionsRegistry(new Map());
      const session = sessionStore.createSession('oc_synthetic', 'om_synthetic', 'Kimi custom home conversation', 'group');
      // Seed the relocated Kimi data dir with a session whose wire log carries
      // this botmux session id (the marker findKimiSessionForBotmuxSession uses).
      const kimiSessionId = 'session_custom_home';
      const kdir = join(kimiHome, 'sessions', 'wd_data_0', kimiSessionId);
      mkdirSync(join(kdir, 'agents', 'main'), { recursive: true });
      writeFileSync(
        join(kdir, 'agents', 'main', 'wire.jsonl'),
        `{"type":"metadata","protocol_version":"1.4"}\n{"content":"<session_id>${session.sessionId}</session_id>"}\n`,
      );
      writeFileSync(
        join(kimiHome, 'session_index.jsonl'),
        JSON.stringify({ sessionId: kimiSessionId, sessionDir: kdir, workDir: dataDir }) + '\n',
      );
      Object.assign(session, { scope: 'thread', larkAppId: appId, cliId: 'kimi', workingDir: dataDir });
      sessionStore.updateSession(session);
      sessionStore.closeSession(session.sessionId);
      server = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const registryDir = join(dataDir, 'dashboard-daemons');
      mkdirSync(registryDir, { recursive: true });
      writeFileSync(join(registryDir, appId + '.json'), JSON.stringify({ larkAppId: appId, ipcPort: server.port, lastHeartbeat: Date.now() }));
      const child = spawnTsScript('src/cli.ts', ['resume', session.sessionId], {
        env: { PATH: process.env.PATH, HOME: dataDir, USERPROFILE: dataDir, SESSION_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout!.on('data', chunk => { stdout += String(chunk); });
      child.stderr!.on('data', chunk => { stderr += String(chunk); });
      const exit = await new Promise<number | null>((done, fail) => { child.on('error', fail); child.on('close', done); });
      expect(exit, stderr).toBe(0);
      expect(sessionStore.getSession(session.sessionId)?.status).toBe('active');
      expect(stdout).toContain('Kimi custom home conversation');
      expect(stdout).toContain('发条消息继续与 Kimi 对话');
      expect(stdout).not.toContain('旧上下文不会带回');
      expect(reply).toHaveBeenCalledOnce();
    } finally {
      await server?.close();
      reply.mockRestore();
      config.session.dataDir = previousDir;
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
      rmSync(dataDir, { recursive: true, force: true });
    }
  }, 30_000);

  it('treats a null JSON body as empty and still resumes the closed session', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-resume-null-body-'));
    const prevConfigDataDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const registry = new Map<string, any>();
    let handle: IpcServerHandle | undefined;
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('test-app');
      workerPool.setActiveSessionsRegistry(registry);

      const session = sessionStore.createSession('oc_resume_null', 'om_resume_null', 'resume null body', 'group');
      Object.assign(session, { scope: 'thread', cliId: 'codex', workingDir: process.cwd() });
      sessionStore.updateSession(session);
      sessionStore.closeSession(session.sessionId);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${session.sessionId}/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, sessionId: session.sessionId, wake: false });
      expect(registry.get(sessionKey('om_resume_null', ''))?.session.sessionId).toBe(session.sessionId);
      expect(sessionStore.getSession(session.sessionId)?.status).toBe('active');
    } finally {
      await handle?.close();
      workerPool.setActiveSessionsRegistry(previousRegistry);
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reposts the live topic card before withdrawing the closed card when requested by /sessions', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-resume-card-'));
    const prevConfigDataDir = config.session.dataDir;
    const previousRegistry = workerPool.getActiveSessionsRegistry();
    const appId = 'resume-card-app';
    const registry = new Map<string, any>();
    let noticeDelivered!: () => void;
    const noticeDone = new Promise<void>(resolve => { noticeDelivered = resolve; });
    const replySpy = vi.spyOn(larkClient, 'replyMessage').mockImplementation(async (
      _larkAppId,
      _messageId,
      _content,
      msgType,
    ) => {
      if (msgType === 'interactive') return 'om_fresh_waiting_card';
      noticeDelivered();
      return 'om_resume_notice';
    });
    const deleteSpy = vi.spyOn(larkClient, 'deleteMessage').mockResolvedValue(true);
    try {
      config.session.dataDir = dataDir;
      registerBot({
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        defaultWorkingDir: '/tmp',
        workingDir: '/tmp',
        workingDirs: ['/tmp'],
      } as any);
      setLarkAppId(appId);
      sessionStore.init(appId);
      workerPool.setActiveSessionsRegistry(registry);

      const session = sessionStore.createSession('oc_resume_card', 'om_resume_card_root', 'resume topic card', 'group');
      Object.assign(session, {
        larkAppId: appId,
        scope: 'thread',
        cliId: 'codex',
        workingDir: '/tmp',
        streamCardId: 'om_closed_topic_card',
        streamCardNonce: 'resume-card-nonce',
      });
      sessionStore.updateSession(session);
      sessionStore.closeSession(session.sessionId);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${session.sessionId}/resume`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reconcileStreamingCard: true }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, sessionId: session.sessionId, wake: false });
      await noticeDone;

      const resumed = registry.get(sessionKey(session.rootMessageId, appId));
      expect(resumed?.streamCardId).toBe('om_fresh_waiting_card');
      expect(sessionStore.getSession(session.sessionId)?.streamCardId).toBe('om_fresh_waiting_card');
      expect(replySpy).toHaveBeenCalledWith(
        appId,
        session.rootMessageId,
        expect.stringContaining('resume topic card'),
        'interactive',
        true,
        expect.stringMatching(/^sc_r_[0-9a-f]{32}$/),
      );
      expect(deleteSpy).toHaveBeenCalledWith(appId, 'om_closed_topic_card');
      const interactiveCall = replySpy.mock.calls.findIndex(call => call[3] === 'interactive');
      const noticeCall = replySpy.mock.calls.findIndex(call => call[3] === 'text');
      expect(interactiveCall).toBeGreaterThanOrEqual(0);
      expect(noticeCall).toBeGreaterThan(interactiveCall);
      expect(replySpy.mock.invocationCallOrder[interactiveCall]).toBeLessThan(deleteSpy.mock.invocationCallOrder[0]);
      expect(deleteSpy.mock.invocationCallOrder[0]).toBeLessThan(replySpy.mock.invocationCallOrder[noticeCall]);
    } finally {
      replySpy.mockRestore();
      deleteSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(previousRegistry ?? new Map());
      sessionStore.init('test-app');
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('Plan B: resumes a closed meeting-agent session as an ordinary chat session (wake=1)', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-resume-'));
    const prevConfigDataDir = config.session.dataDir;
    const registry = new Map<string, any>();
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('test-app');
      workerPool.setActiveSessionsRegistry(registry);

      const session = sessionStore.createSession('oc_listener', 'oc_listener', '[Meeting] meeting-42', 'group');
      session.larkAppId = '';
      session.scope = 'chat';
      session.cliId = 'codex' as any;
      session.workingDir = process.cwd();
      // The vcMeetingReceiver marker is now pure delivery metadata; it no longer
      // blocks resume. A closed meeting-agent session reactivates into its
      // ordinary (chatId, appId) chat slot like any chat session.
      session.vcMeetingReceiver = {
        listenerAppId: 'listener-app',
        meetingId: 'meeting-42',
        memberId: 'member-agent',
        memberEpoch: 7,
      };
      sessionStore.updateSession(session);
      sessionStore.closeSession(session.sessionId);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(
        `http://127.0.0.1:${handle.port}/api/sessions/${session.sessionId}/resume?wake=1`,
        { method: 'POST' },
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, sessionId: session.sessionId, wake: true });
      // Reactivated at the ordinary chat slot and forked.
      expect(registry.get(sessionKey('oc_listener', ''))?.session.sessionId).toBe(session.sessionId);
      expect(sessionStore.getSession(session.sessionId)?.status).toBe('active');
      expect(forkSpy).toHaveBeenCalled();
    } finally {
      forkSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('wakes a resumed session immediately when wake=1 is set', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-resume-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const registry = new Map<string, any>();
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('test-app');
      workerPool.setActiveSessionsRegistry(registry);

      const session = sessionStore.createSession('oc_resume', 'om_resume', 'resume topic', 'group');
      session.larkAppId = '';
      session.scope = 'thread';
      session.cliId = 'codex' as any;
      session.workingDir = process.cwd();
      sessionStore.updateSession(session);
      sessionStore.closeSession(session.sessionId);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${session.sessionId}/resume?wake=1`, { method: 'POST' });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, sessionId: session.sessionId, wake: true });
      expect(registry.get(sessionKey('om_resume', ''))?.session.sessionId).toBe(session.sessionId);
      expect(forkSpy).toHaveBeenCalledWith(
        expect.objectContaining({ session: expect.objectContaining({ sessionId: session.sessionId }) }),
        '',
        true,
      );
    } finally {
      forkSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('default resume (no wake) reactivates without forking a worker', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-resume-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const registry = new Map<string, any>();
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    const events: DashboardEvent[] = [];
    const off = dashboardEventBus.subscribe(event => events.push(event));
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('test-app');
      workerPool.setActiveSessionsRegistry(registry);

      const session = sessionStore.createSession('oc_resume', 'om_resume', 'resume topic', 'group');
      session.larkAppId = '';
      session.scope = 'thread';
      session.cliId = 'codex' as any;
      session.workingDir = process.cwd();
      sessionStore.updateSession(session);
      sessionStore.closeSession(session.sessionId);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${session.sessionId}/resume`, { method: 'POST' });

      expect(res.status).toBe(200);
      const body = await res.json();
      // Reactivated, but NO eager fork — the session cold-resumes lazily on the
      // next inbound message. This guards the `wake &&` short-circuit against a
      // refactor that reverts to forking on every resume.
      expect(body).toMatchObject({ ok: true, sessionId: session.sessionId, wake: false });
      expect(registry.get(sessionKey('om_resume', ''))?.session.sessionId).toBe(session.sessionId);
      expect(forkSpy).not.toHaveBeenCalled();

      const detail = await requestJson(handle.port, `/api/sessions/${session.sessionId}`);
      expect(detail.json?.session).toMatchObject({ status: 'dormant' });
      // The live row must match the snapshot: no worker means dormant, and the
      // closed row's closedAt-based lastMessageAt must not survive the upsert.
      const rows = events.flatMap(event => event.type === 'session.spawned' && event.body.session?.sessionId === session.sessionId
        ? [event.body.session]
        : []);
      expect(rows).toHaveLength(1);
      expect(detail.json.session.lastMessageAt).toEqual(expect.any(Number));
      expect(rows[0]).toMatchObject({
        status: detail.json.session.status,
        lastMessageAt: detail.json.session.lastMessageAt,
      });
      expect(rows[0].closedAt).toBeUndefined();
      expect(events.some(event => event.type === 'session.update' && event.body.sessionId === session.sessionId
        && event.body.patch?.status !== undefined)).toBe(false);
    } finally {
      off();
      forkSpy.mockRestore();
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/events', () => {
  it('replays current active sessions as session.spawned on connect (snapshot-on-connect)', async () => {
    // Guards the descriptor→restore race: a dashboard that subscribes AFTER an
    // empty hydrate (or after a restore-time announce it missed) must still learn
    // every active row. The SSE handler subscribes then replays the live registry.
    const registry = new Map<string, any>();
    workerPool.setActiveSessionsRegistry(registry);
    try {
      registry.set(sessionKey('om_snap', 'cli_app'), {
        session: {
          sessionId: 'snap-1', chatId: 'oc_snap', rootMessageId: 'om_snap',
          title: 't', status: 'active', createdAt: new Date(1000).toISOString(),
          scope: 'thread', cliId: 'codex',
        },
        worker: null, workerPort: null, workerToken: null,
        larkAppId: 'cli_app', chatId: 'oc_snap', chatType: 'group', scope: 'thread',
        spawnedAt: 1000, cliVersion: 'test', lastMessageAt: 1000, hasHistory: true,
      });

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const ev = await readSseEvent(
        `http://127.0.0.1:${handle.port}/api/events`,
        e => e.type === 'session.spawned' && e.body?.session?.sessionId === 'snap-1',
      );
      expect(ev).not.toBeNull();
      expect(ev!.body.session.status).toBe('dormant'); // restored worker:null → lazily resumes on next input
      expect(ev!.body.session.hasHistory).toBe(true);
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
    }
  });

  it('replays this-run closed sessions as session.spawned (zombie-close visibility)', async () => {
    // A restore-time zombie is registered, announced, then immediately
    // closeSession()'d (evicted from the active Map) — all before a racing
    // dashboard's SSE subscription exists. By connect time it's gone from the Map,
    // so the active-only replay can't surface it. The closed-since-process-start
    // replay must still deliver it as a closed row so the dashboard doesn't lose
    // it (or keep a stale active entry).
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-sse-closed-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const registry = new Map<string, any>();
    try {
      config.session.dataDir = dataDir;
      sessionStore.init('test-app');
      workerPool.setActiveSessionsRegistry(registry); // empty — zombie already evicted

      const session = sessionStore.createSession('oc_zombie', 'om_zombie', 'zombie topic', 'group');
      session.larkAppId = '';
      session.scope = 'thread';
      session.cliId = 'codex' as any;
      sessionStore.updateSession(session);
      sessionStore.closeSession(session.sessionId); // closedAt = now ≥ PROCESS_START_MS

      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const ev = await readSseEvent(
        `http://127.0.0.1:${handle.port}/api/events`,
        e => e.type === 'session.spawned' && e.body?.session?.sessionId === session.sessionId,
      );
      expect(ev).not.toBeNull();
      expect(ev!.body.session.status).toBe('closed');
      expect(typeof ev!.body.session.closedAt).toBe('number');
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/sessions/:sessionId/write-link', () => {
  it('opens the authorized native session for a preferred link', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    vi.stubEnv('BOTMUX_DSH_WEB_URL', 'https://dsh.example/workbench');
    const session = { sessionId: 's1', cliId: 'dsh-web', cliSessionId: 'session-native' };
    const spy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ session } as any);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const pathname = '/api/sessions/s1/write-link';
      const path = `${pathname}?target=preferred`;
      expect((await requestJson(handle.port, path)).status).toBe(401);
      const open = await requestJson(handle.port, path, { headers: trustedHostHeaders('GET', pathname, handle.port) });
      expect(open.json).toEqual({ ok: true, url: 'https://dsh.example/workbench/botmux-session?botmuxSession=session-native' });
      const nativeOnly = `${pathname}?target=native`;
      const headers = trustedHostHeaders('GET', pathname, handle.port);
      expect((await requestJson(handle.port, nativeOnly, { headers })).json).toEqual(open.json);

      session.cliSessionId = '';
      const early = await requestJson(handle.port, path, { headers: trustedHostHeaders('GET', pathname, handle.port) });
      expect(early.status).toBe(409);
      expect(early.json.error).toBe('native_session_not_ready');
      session.cliId = 'codex';
      spy.mockReturnValue({ session, workerPort: 3090, workerToken: 'test-pty-token' } as any);
      const other = await requestJson(handle.port, nativeOnly, { headers: trustedHostHeaders('GET', pathname, handle.port) });
      expect(other.status).toBe(409);
      expect(other.json).toEqual({ ok: false, error: 'terminal_unsupported' });
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('returns 401 without a valid loopback-HMAC signature', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s2/write-link`);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('unauthorized');
  });

  it('returns 404 session_not_active for an unknown/closed session', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/ghost/write-link`, { headers: tokenAuthHeaders() });
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe('session_not_active');
  });

  it('returns 409 terminal_unavailable when the live session has no web terminal yet', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    const spy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's1', webPort: null },
      workerPort: null,
      workerToken: null,
    } as any);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s1/write-link`, { headers: tokenAuthHeaders() });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('terminal_unavailable');
    spy.mockRestore();
  });

  it('reports Web Terminal as unsupported for the zmx backend', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    const spy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-zmx', backendType: 'zmx', webPort: 4321 },
      workerPort: 4321,
      workerToken: 'stale-secret',
      riffAccessUrl: 'https://stale-riff.example',
    } as any);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-zmx/write-link`, {
      headers: tokenAuthHeaders(),
    });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('terminal_unsupported');
    spy.mockRestore();
  });

  it('returns 200 with a token-bearing url for a live session', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    const spy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's2', webPort: 4321 },
      workerPort: 4321,
      workerToken: 'secret-tok',
    } as any);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s2/write-link`, { headers: tokenAuthHeaders() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(typeof body.url).toBe('string');
    expect(body.url).toContain('token=secret-tok');
    spy.mockRestore();
  });
});

describe('GET /api/sessions/:sessionId/view-link', () => {
  it('returns the LIVE per-boot view token so the central mint can pin a generation', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    const spy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's2', webPort: 4321 },
      workerPort: 4321,
      workerToken: 'secret-tok',
      workerViewToken: 'boot-view-token',
      workerCardViewToken: 'card-view-token',
    } as any);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s2/view-link`, { headers: tokenAuthHeaders() });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.url).toContain('viewToken=boot-view-token');
    // 只读入口，绝不带写 token（这条 URL 会被中央改写后送进浏览器）。
    expect(body.url).not.toContain('secret-tok');
    spy.mockRestore();
  });

  it('reports deliberate suspension even if the retired worker left a token and port', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    const spy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's3', webPort: 4321, suspendedColdResume: true },
      worker: { killed: true }, workerPort: 4321, workerViewToken: 'old-view',
    } as any);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s3/view-link`, { headers: tokenAuthHeaders() });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ ok: false, error: 'terminal_suspended' });
    } finally { spy.mockRestore(); }
  });

  it('P1-5: refuses when only a STALE persisted port survives the dead worker', async () => {
    // session.webPort 是落盘的，worker 死掉后还在；workerViewToken 只在 ready 时写入。
    // 这种「端口还在、boot token 没了」的状态下不能给链接：中央拿不到当前这一代的
    // generation，签出来的能力就会钉在一个已经不存在的 worker 上。
    setIpcAuthSecret(TEST_IPC_SECRET);
    const spy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's3', webPort: 4321 },
      workerPort: null,
      workerToken: null,
      workerViewToken: null,
    } as any);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s3/view-link`, { headers: tokenAuthHeaders() });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('terminal_unavailable');
    spy.mockRestore();
  });
});

describe('POST /api/sessions/:sessionId/write-link-card', () => {
  it('returns 401 without a valid loopback-HMAC signature', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s2/write-link-card`, { method: 'POST' });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('unauthorized');
  });

  it('returns 404 session_not_active for an unknown/closed session', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/ghost/write-link-card`, {
      method: 'POST', headers: tokenAuthHeaders(),
    });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('session_not_active');
  });

  it('on success returns delivery counts only — never the token or URL', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's9' }, workerPort: 4321, workerToken: 'secret-tok',
    } as any);
    const deliverSpy = vi.spyOn(workerPool, 'deliverWriteLinkCardToOwners').mockResolvedValue({
      ok: true, delivered: 2, total: 2, channels: ['ephemeral', 'dm'],
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s9/write-link-card`, {
      method: 'POST', headers: tokenAuthHeaders(),
    });
    expect(res.status).toBe(200);
    const raw = await res.text();
    // The token rides only the private Lark channels — the HTTP response that
    // crosses back to the CLI must carry counts, not the credential.
    expect(raw).not.toContain('secret-tok');
    expect(raw).not.toContain('token=');
    const body = JSON.parse(raw);
    expect(body).toMatchObject({ ok: true, delivered: 2, total: 2, channels: ['ephemeral', 'dm'] });
    expect(body.url).toBeUndefined();
    findSpy.mockRestore();
    deliverSpy.mockRestore();
  });

  it('maps no_owner → 422 and terminal_unavailable → 409', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({ session: { sessionId: 's9' } } as any);
    const deliverSpy = vi.spyOn(workerPool, 'deliverWriteLinkCardToOwners');

    deliverSpy.mockResolvedValueOnce({ ok: false, error: 'no_owner', delivered: 0, total: 0, channels: [] });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const noOwner = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s9/write-link-card`, {
      method: 'POST', headers: tokenAuthHeaders(),
    });
    expect(noOwner.status).toBe(422);
    expect((await noOwner.json()).error).toBe('no_owner');

    deliverSpy.mockResolvedValueOnce({ ok: false, error: 'terminal_unavailable', delivered: 0, total: 0, channels: [] });
    const notReady = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s9/write-link-card`, {
      method: 'POST', headers: tokenAuthHeaders(),
    });
    expect(notReady.status).toBe(409);
    expect((await notReady.json()).error).toBe('terminal_unavailable');

    findSpy.mockRestore();
    deliverSpy.mockRestore();
  });
});

describe('POST /api/sessions/:sessionId/locate rate limit', () => {
  it('returns 429 on second call within window', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    // First call expected 404 because no session exists — but it consumes the limiter slot.
    await fetch(`http://127.0.0.1:${handle.port}/api/sessions/sX-test/locate`, { method: 'POST' });
    const second = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/sX-test/locate`, { method: 'POST' });
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBeTruthy();
  });

  it('fails closed when the atomic expected chat/app/scope guard no longer matches', async () => {
    const sessionId = 'sX-guard-scope';
    const appId = 'cli_guard_bot';
    const rootMessageId = 'om_guard_root';
    workerPool.setActiveSessionsRegistry(new Map([[
      sessionKey(rootMessageId, appId),
      {
        larkAppId: appId,
        chatId: 'oc_current',
        scope: 'thread',
        session: {
          sessionId,
          larkAppId: appId,
          chatId: 'oc_current',
          rootMessageId,
          scope: 'thread',
          status: 'active',
          ownerOpenId: 'ou_owner',
        },
      } as any,
    ]]));
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${sessionId}/locate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedLarkAppId: appId,
          expectedChatId: 'oc_stale_card',
          expectedScope: 'thread',
          expectedOpen: true,
        }),
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ ok: false, error: 'session_scope_changed' });
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
    }
  });

  it.each(['null', '42', '"str"', '[]', 'true'])(
    'rejects a non-object locate body before scope validation: %s',
    async (body) => {
      const sessionId = 'sX-invalid-locate-body';
      const appId = 'cli_guard_bot';
      const rootMessageId = 'om_guard_root';
      workerPool.setActiveSessionsRegistry(new Map([[
        sessionKey(rootMessageId, appId),
        {
          larkAppId: appId,
          chatId: 'oc_current',
          scope: 'thread',
          session: {
            sessionId,
            larkAppId: appId,
            chatId: 'oc_current',
            rootMessageId,
            scope: 'thread',
            status: 'active',
            ownerOpenId: 'ou_owner',
          },
        } as any,
      ]]));
      try {
        handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
        const response = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${sessionId}/locate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ ok: false, error: 'body_must_be_object' });
      } finally {
        workerPool.setActiveSessionsRegistry(new Map());
      }
    },
  );
});

describe('GET /api/schedules', () => {
  it('returns schedules array shape', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.schedules)).toBe(true);
  });

  it('includes raw schedule so the edit form can prefill the schedule field', async () => {
    setLarkAppId('cli_ipc_test_bot001');
    const add = scheduler.addTask({
      name: 'AI 工作环境巡检',
      schedule: '10 0,12 * * *',
      prompt: '执行一次巡检',
      workingDir: '/tmp',
      chatId: 'oc_schedule',
      larkAppId: 'cli_ipc_test_bot001',
      executionPosition: 'topic',
      rootMessageId: 'om_schedule_root',
      chatType: 'topic_group',
      owner: { kind: 'ownerless' },
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const row = body.schedules.find((s: any) => s.id === add.id);

    expect(row).toMatchObject({
      id: add.id,
      name: 'AI 工作环境巡检',
      schedule: '10 0,12 * * *',
      parsed: { display: '10 0,12 * * *' },
    });
  });

  it('projects until-done state, run ledger, notify settings and owner onto the wire row', async () => {
    setLarkAppId('cli_ipc_test_bot002');
    const previousScope = scheduleStore.getScheduleScope();
    scheduleStore.setScheduleScope('cli_ipc_test_bot002');
    try {
    // Deadline stays relative to the wall clock: `addTask` validates it against
    // Date.now() (`until_done_deadline_past`), so an absolute literal would make
    // this case start failing the moment real time passes it.
    const deadline = new Date(Date.now() + 6 * 60 * 60_000).toISOString();
    const add = scheduler.addTask({
      name: '等待上游实例完成',
      schedule: '1m',
      prompt: '检查上游实例状态',
      workingDir: '/tmp',
      chatId: 'oc_schedule_followup',
      larkAppId: 'cli_ipc_test_bot002',
      executionPosition: 'topic',
      rootMessageId: 'om_schedule_followup_root',
      chatType: 'topic_group',
      untilDone: { retryMinutes: 5, deadline },
      notify: ['failing', 'expired'],
      owner: { kind: 'human' as const, openId: 'ou_schedule_owner' },
    });
    scheduleStore.updateTask(add.id, {
      runStats: { dispatched: 3, skipped: 0, failed: 2, missed: 0, consecutiveFailures: 2 },
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`);
    expect(res.status).toBe(200);
    const row = (await res.json()).schedules.find((s: any) => s.id === add.id);
    expect(row).toMatchObject({
      untilDone: { status: 'open', attempts: 0, retryMinutes: 5, deadline },
      runStats: { consecutiveFailures: 2 },
      notify: ['failing', 'expired'],
      ownerOpenId: 'ou_schedule_owner',
    });

    // The Dashboard and Lark cards render support lines straight from this
    // wire row: the until-done stop condition, retry cadence, failure count
    // and notification owner must all survive the daemon projection.
    const lines = scheduleSupportLines(row, 'zh').join('\n');
    expect(lines).toContain('确认完成或达到截止时间');
    expect(lines).toContain('之后每 5 分钟检查');
    expect(lines).toContain('连续失败: 2');
    expect(lines).toContain('ou_schedule_owner');
    expect(lines).not.toContain('一次执行后停止');
    } finally {
      if (previousScope) scheduleStore.setScheduleScope(previousScope);
    }
  });

  it('fails closed without revealing source material when the protected sidecar is damaged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-damaged-precondition-'));
    const previousDataDir = config.session.dataDir;
    const appId = 'cli_schedule_damaged_precondition_test';
    try {
      config.session.dataDir = join(dir, 'data');
      scheduleStore.setScheduleScope(appId);
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const createdResponse = await fetch(`${base}/api/schedules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '损坏门禁测试',
          schedule: 'every 1h',
          prompt: '不应执行',
          workingDir: dir,
          chatId: 'oc_target',
          preconditionScript: 'printf 1',
        }),
      });
      const created = (await createdResponse.json()).task;
      writeFileSync(
        schedulePreconditionPath(appId, created.id, config.session.dataDir),
        '{damaged',
      );

      const listResponse = await fetch(`${base}/api/schedules`);
      expect(listResponse.status).toBe(200);
      const listed = (await listResponse.json()).schedules.find((task: any) => task.id === created.id);
      expect(listed).toMatchObject({
        hasPrecondition: true,
        preconditionEnabled: true,
      });
      expect(listed).not.toHaveProperty('preconditionSource');
      expect(listed).not.toHaveProperty('preconditionScript');
      expect(listed).not.toHaveProperty('preconditionFilePath');
      expect(listed).not.toHaveProperty('preconditionRef');
    } finally {
      if (handle) await handle.close();
      handle = null;
      config.session.dataDir = previousDataDir;
      scheduleStore.setScheduleScope('cli_ipc_test_bot001');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/schedules — creator identity binding', () => {
  it('persists the deployment owner union_id only after an exact live app mapping', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-owner-'));
    const previousDataDir = config.session.dataDir;
    const appId = 'cli_schedule_owner_test';
    const ownerOpenId = 'ou_owner';
    const ownerUnionId = 'on_owner';
    try {
      config.session.dataDir = join(dir, 'data');
      mkdirSync(config.session.dataDir, { recursive: true });
      scheduleStore.setScheduleScope(appId);
      setDeploymentOwner(config.session.dataDir, { unionId: ownerUnionId, name: 'Owner' });
      const bot = registerBot({
        larkAppId: appId, larkAppSecret: '', cliId: 'codex', apiOnly: true,
        allowedUsers: [ownerOpenId],
        defaultWorkingDir: dir,
      });
      bot.resolvedAllowedUsers = [ownerOpenId];
      bot.rawAllowedUserResolution.set(ownerUnionId, ownerOpenId);
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '身份绑定测试', schedule: 'every 1h', prompt: '检查', chatId: 'oc_target',
        }),
      });
      expect(response.status).toBe(200);
      const created = (await response.json()).task;
      expect(scheduleStore.getTask(created.id, appId)).toMatchObject({
        ownerOpenId,
        ownerUnionId,
      });
    } finally {
      if (handle) await handle.close();
      handle = null;
      config.session.dataDir = previousDataDir;
      scheduleStore.setScheduleScope('cli_ipc_test_bot001');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not persist a deployment union_id when the live app mapping disagrees', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-owner-mismatch-'));
    const previousDataDir = config.session.dataDir;
    const appId = 'cli_schedule_owner_mismatch_test';
    try {
      config.session.dataDir = join(dir, 'data');
      mkdirSync(config.session.dataDir, { recursive: true });
      scheduleStore.setScheduleScope(appId);
      setDeploymentOwner(config.session.dataDir, { unionId: 'on_owner', name: 'Owner' });
      const bot = registerBot({
        larkAppId: appId, larkAppSecret: '', cliId: 'codex', apiOnly: true,
        allowedUsers: ['ou_owner'],
        defaultWorkingDir: dir,
      });
      bot.resolvedAllowedUsers = ['ou_owner'];
      bot.rawAllowedUserResolution.set('on_owner', 'ou_someone_else');
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '身份拒绝测试', schedule: 'every 1h', prompt: '检查', chatId: 'oc_target',
        }),
      });
      expect(response.status).toBe(200);
      const created = (await response.json()).task;
      expect(scheduleStore.getTask(created.id, appId)).toMatchObject({
        ownerOpenId: 'ou_owner',
      });
      expect(scheduleStore.getTask(created.id, appId)?.ownerUnionId).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      config.session.dataDir = previousDataDir;
      scheduleStore.setScheduleScope('cli_ipc_test_bot001');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('POST/PATCH /api/schedules — per-task model & effort', () => {
  // The dashboard is a human editing a form, so an unusable model/effort pairing
  // is rejected on save. (Fire time does the opposite — it degrades to the bot's
  // configuration so a stale pin can never skip a run.)
  const APP = 'cli_schedule_model_test';

  async function withServer<T>(cliId: string, model: string | undefined, run: (base: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-model-'));
    const previousDataDir = config.session.dataDir;
    let local: IpcServerHandle | null = null;
    try {
      config.session.dataDir = join(dir, 'data');
      scheduleStore.setScheduleScope(APP);
      setLarkAppId(APP);
      registerBot({
        larkAppId: APP,
        larkAppSecret: '',
        cliId: cliId as any,
        apiOnly: true,
        defaultWorkingDir: dir,
        ...(model ? { model } : {}),
      });
      local = await startIpcServer({ port: 0, host: '127.0.0.1' });
      return await run(`http://127.0.0.1:${local.port}`);
    } finally {
      if (local) await local.close();
      config.session.dataDir = previousDataDir;
      scheduleStore.setScheduleScope('cli_ipc_test_bot001');
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const create = (base: string, body: Record<string, unknown>) => fetch(`${base}/api/schedules`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      name: '巡检', schedule: 'every 1h', prompt: '看看',
      chatId: 'oc_target', ...body,
    }),
  });

  it('persists a valid model + effort and projects them on the row', async () => {
    await withServer('codex', 'gpt-5.5', async base => {
      const res = await create(base, { model: 'gpt-5.6-sol', reasoningEffort: 'ultra' });
      expect(res.status).toBe(200);
      const task = (await res.json()).task;
      expect(task).toMatchObject({ model: 'gpt-5.6-sol', reasoningEffort: 'ultra' });
      expect(scheduleStore.getTask(task.id, APP)).toMatchObject({
        model: 'gpt-5.6-sol',
        reasoningEffort: 'ultra',
      });
    });
  });

  it('control: a create without them stores neither', async () => {
    await withServer('codex', 'gpt-5.5', async base => {
      const task = (await (await create(base, {})).json()).task;
      expect(task.model).toBeUndefined();
      expect(task.reasoningEffort).toBeUndefined();
    });
  });

  it('400s an effort the resolved model does not offer', async () => {
    await withServer('codex', 'gpt-5.5', async base => {
      // ultra exists on gpt-5.6-sol, not on the bot's gpt-5.5.
      const res = await create(base, { reasoningEffort: 'ultra' });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe('reasoningEffort');
    });
  });

  it('validates an effort-only new-topic task against every target group default', async () => {
    await withServer('antigravity', 'gemini-3-pro', async base => {
      getBot(APP).config.groupDefaultModels = {
        oc_target: { antigravity: 'gemini-helium-low' },
        oc_other: { antigravity: 'gemini-3-pro' },
      };
      const before = scheduleStore.listTasks(APP);
      const body = {
        chatIds: ['oc_target', 'oc_other'], executionPosition: 'new-topic', reasoningEffort: 'high',
      };
      const rejected = await create(base, body);
      expect(rejected.status).toBe(400);
      expect((await rejected.json()).field).toBe('reasoningEffort');
      expect(scheduleStore.listTasks(APP)).toEqual(before);

      getBot(APP).config.groupDefaultModels.oc_target = { antigravity: 'gemini-4-neon' };
      const accepted = await create(base, body);
      expect(accepted.status).toBe(200);
      expect((await accepted.json()).task.reasoningEffort).toBe('high');
    });
  });

  it('does not apply group defaults to a silent deferred new-topic save', async () => {
    await withServer('antigravity', 'gemini-3-pro', async base => {
      getBot(APP).config.groupDefaultModels = {
        oc_target: { antigravity: 'gemini-helium-low' },
      };
      const res = await create(base, {
        executionPosition: 'new-topic', silent: true, reasoningEffort: 'high',
      });
      expect(res.status).toBe(200);
      expect((await res.json()).task.reasoningEffort).toBe('high');
    });
  });

  it('PATCH validates the settled silent/scope fields together with effort', async () => {
    await withServer('antigravity', 'gemini-3-pro', async base => {
      getBot(APP).config.groupDefaultModels = {
        oc_target: { antigravity: 'gemini-helium-low' },
      };
      const created = await create(base, { executionPosition: 'new-topic', silent: true });
      const task = (await created.json()).task;
      const patch = (body: Record<string, unknown>) => fetch(`${base}/api/schedules/${task.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      const rejected = await patch({ silent: false, reasoningEffort: 'high' });
      expect(rejected.status).toBe(400);
      expect((await rejected.json()).field).toBe('reasoningEffort');
      expect(scheduleStore.getTask(task.id, APP)?.reasoningEffort).toBeUndefined();

      const accepted = await patch({ silent: true, reasoningEffort: 'high' });
      expect(accepted.status).toBe(200);
      expect(scheduleStore.getTask(task.id, APP)?.reasoningEffort).toBe('high');
    });
  });

  it('PATCH validates against host authority rather than a divergent writable projection', async () => {
    await withServer('antigravity', 'gemini-3-pro', async base => {
      const authority = ScheduleAuthorityStore.open(config.session.dataDir);
      authority.initializeApp(APP, []);
      scheduler.setScheduleAuthorityStore(authority);
      try {
        const created = await create(base, { chatId: 'oc_authority', executionPosition: 'new-topic' });
        expect(created.status).toBe(200);
        const task = (await created.json()).task;
        scheduleStore.updateTask(task.id, { chatId: 'oc_projection' }, APP);
        getBot(APP).config.groupDefaultModels = {
          oc_authority: { antigravity: 'gemini-helium-low' },
          oc_projection: { antigravity: 'gemini-3-pro' },
        };

        const res = await fetch(`${base}/api/schedules/${task.id}`, {
          method: 'PATCH', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reasoningEffort: 'high' }),
        });

        expect(res.status).toBe(400);
        expect((await res.json()).field).toBe('reasoningEffort');
        expect(scheduler.getRuntimeTask(task.id, APP)?.chatId).toBe('oc_authority');
        expect(scheduler.getRuntimeTask(task.id, APP)?.reasoningEffort).toBeUndefined();
      } finally {
        scheduler.setScheduleAuthorityStore(null);
        authority.close();
      }
    });
  });

  it('PATCH follows the implicit private-execution to group-delivery redirect', async () => {
    await withServer('antigravity', 'gemini-3-pro', async base => {
      const task = scheduler.addTask({
        name: '私聊执行', schedule: 'every 1h', prompt: '检查', workingDir: '/tmp',
        chatId: 'oc_target', executionPosition: 'new-topic', larkAppId: APP,
        owner: { kind: 'ownerless' },
        resultDelivery: { users: ['ou_owner'], chats: [] },
      });
      expect(task.chatId).toBe('schedule-private');
      getBot(APP).config.groupDefaultModels = {
        oc_target: { antigravity: 'gemini-helium-low' },
      };

      const res = await fetch(`${base}/api/schedules/${task.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          resultDelivery: { users: [], chats: ['oc_target'] }, reasoningEffort: 'high',
        }),
      });

      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe('reasoningEffort');
      expect(scheduleStore.getTask(task.id, APP)).toMatchObject({
        chatId: 'schedule-private', reasoningEffort: undefined,
      });
    });
  });

  it('400s a bogus effort value and a non-string model', async () => {
    await withServer('codex', 'gpt-5.5', async base => {
      expect((await create(base, { reasoningEffort: 'turbo' })).status).toBe(400);
      expect((await create(base, { model: 42 })).status).toBe(400);
    });
  });

  it('400s any override on a CLI without the per-turn model contract', async () => {
    await withServer('opencode', undefined, async base => {
      const res = await create(base, { model: 'gpt-5.6-sol' });
      expect(res.status).toBe(400);
      expect((await res.json()).field).toBe('model');
    });
  });

  it.each([
    { model: 'minimax/MiniMax-M3' },
    { reasoningEffort: 'max' },
    { model: 'minimax/MiniMax-M3.1-Flash', reasoningEffort: 'high' },
  ])('rejects a MiniMax task override without creating a task: %j', async fields => {
    await withServer('minimax', 'minimax/MiniMax-M3.1-Flash', async base => {
      const before = scheduleStore.listTasks(APP);
      expect((await create(base, fields)).status).toBe(400);
      expect(scheduleStore.listTasks(APP)).toEqual(before);
    });
  });

  it.each(['', null])('allows clearing legacy MiniMax task overrides with %j, but rejects new ones', async clear => {
    await withServer('minimax', 'minimax/MiniMax-M3.1-Flash', async base => {
      const created = await create(base, {});
      expect(created.status).toBe(200);
      const task = (await created.json()).task;
      // CLI/schedule-store can contain older intent that fire time ignores.
      scheduleStore.updateTask(task.id, { model: 'minimax/MiniMax-M3', reasoningEffort: 'high' }, APP);
      const before = scheduleStore.getTask(task.id, APP)!;
      const patch = (body: Record<string, unknown>) => fetch(`${base}/api/schedules/${task.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect((await patch({ model: 'minimax/MiniMax-M3.1-Flash', reasoningEffort: 'max' })).status).toBe(400);
      expect(scheduleStore.getTask(task.id, APP)).toEqual(before);
      const ignored = resolveScheduleModelOverride(before, getBot(APP).config);
      expect(ignored.model).toBeUndefined();
      expect(ignored.reasoningEffort).toBeUndefined();
      expect(ignored.warnings).toHaveLength(1);

      expect((await patch({ reasoningEffort: clear })).status).toBe(400);
      expect(scheduleStore.getTask(task.id, APP)).toEqual(before);
      expect((await patch({ model: clear, reasoningEffort: clear })).status).toBe(200);
      const after = scheduleStore.getTask(task.id, APP)!;
      expect(after.model).toBeUndefined();
      expect(after.reasoningEffort).toBeUndefined();
      expect(resolveScheduleModelOverride(after, getBot(APP).config)).toEqual({ warnings: [] });
    });
  });

  it('PATCH validates the SETTLED pairing, not just the supplied half', async () => {
    await withServer('codex', 'gpt-5.5', async base => {
      const task = (await (await create(base, { model: 'gpt-5.6-sol', reasoningEffort: 'ultra' })).json()).task;
      const patch = (body: Record<string, unknown>) => fetch(`${base}/api/schedules/${task.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      // Downgrading the model alone must not leave the stored ultra orphaned on
      // a model that does not offer it.
      const bad = await patch({ model: 'gpt-5.5' });
      expect(bad.status).toBe(400);
      expect((await bad.json()).field).toBe('reasoningEffort');

      // Clearing both together is fine, and '' is the clear marker.
      const cleared = await patch({ model: '', reasoningEffort: '' });
      expect(cleared.status).toBe(200);
      const after = scheduleStore.getTask(task.id, APP)!;
      expect(after.model).toBeUndefined();
      expect(after.reasoningEffort).toBeUndefined();
    });
  });
});

describe('POST/PATCH /api/schedules — local work calendar', () => {
  it('persists and reads the calendar, rejects bad bindings/once and clears with null', async () => {
    const app = 'cli_calendar_api_test';
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-calendar-api-'));
    const previous = config.session.dataDir;
    const previousZone = process.env.BOTMUX_SCHEDULE_TIMEZONE;
    let local: IpcServerHandle | undefined;
    try {
      config.session.dataDir = join(dir, 'data');
      process.env.BOTMUX_SCHEDULE_TIMEZONE = 'Asia/Shanghai';
      scheduleStore.setScheduleScope(app);
      setLarkAppId(app);
      registerBot({
        larkAppId: app,
        larkAppSecret: '',
        cliId: 'opencode',
        apiOnly: true,
        defaultWorkingDir: dir,
      });
      const { workCalendarPath } = await import('../src/services/work-calendar.js');
      const fixture = JSON.parse(readFileSync(new URL('./fixtures/work-calendar/demo.json', import.meta.url), 'utf8'));
      mkdirSync(join(dir, 'bots', app), { recursive: true });
      writeFileSync(workCalendarPath(app), JSON.stringify(fixture));
      local = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${local.port}`;
      const catalog = await (await fetch(`${base}/api/schedules/calendars`)).json();
      expect(catalog.calendars.find((row: any) => row.id === 'cn')).toMatchObject({ displayNames: { zh: '中国法定工作日历', en: 'China Statutory Work Calendar' } });
      expect(catalog.calendars.some((row: any) => row.id === 'demo')).toBe(true);
      const create = (body: Record<string, unknown>) => fetch(`${base}/api/schedules`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'fixture', schedule: '0 9 * * *', prompt: 'fixture', chatId: 'fixture_chat', ...body }),
      });
      const response = await create({ calendar: 'demo' });
      expect(response.status).toBe(200);
      const task = (await response.json()).task;
      expect(task.calendar).toBe('demo');
      expect(scheduleStore.getTask(task.id)?.calendar).toBe('demo');
      const patch = (body: Record<string, unknown>) => fetch(`${base}/api/schedules/${task.id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect((await create({ calendar: '../bad' })).status).toBe(400);
      expect((await create({ calendar: 'demo', schedule: '30m' })).status).toBe(400);
      expect((await patch({ calendar: 42 })).status).toBe(400);
      expect((await patch({ calendarDayType: 'weekend' })).status).toBe(400);
      expect((await create({ calendarDayType: 'restday' })).status).toBe(400);
      expect((await patch({ calendarDayType: 'restday' })).status).toBe(200);
      expect(scheduleStore.getTask(task.id)?.calendarDayType).toBe('restday');
      expect((await patch({ calendarDayType: 'workday' })).status).toBe(200);
      expect((await patch({ schedule: '30m' })).status).toBe(400);
      // Readback uses the persisted raw next trigger and the calendar's own zone.
      scheduleStore.updateTask(task.id, { nextRunAt: '2028-01-08T01:00:00.000Z' });
      const listed = (await (await fetch(`${base}/api/schedules`)).json()).schedules.find((row: any) => row.id === task.id);
      expect(listed).toMatchObject({ calendar: 'demo', nextEligibleRunAt: '2028-01-08T01:00:00.000Z' });
      // Built-in CN works through the same API and does not read the corrupt local extension file.
      writeFileSync(workCalendarPath(app), '{broken');
      const cn = await patch({ calendar: 'cn' });
      expect(cn.status).toBe(200);
      expect((await cn.json()).task).toMatchObject({ calendar: 'cn', calendarCheck: { timeZone: 'Asia/Shanghai' } });
      writeFileSync(workCalendarPath(app), JSON.stringify(fixture));
      // Missing definitions remain diagnostic and never change unbound tasks.
      const missing = await patch({ calendar: 'absent' });
      expect((await missing.json()).task).toMatchObject({ calendar: 'absent', calendarCheck: { reason: 'calendar_missing' } });
      const cleared = await patch({ calendar: null });
      expect(cleared.status).toBe(200);
      expect((await cleared.json()).task.calendar).toBeUndefined();
      expect(scheduleStore.getTask(task.id)?.calendar).toBeUndefined();
      expect(scheduleStore.getTask(task.id)?.calendarDayType).toBeUndefined();
    } finally {
      if (local) await local.close();
      config.session.dataDir = previous;
      if (previousZone === undefined) delete process.env.BOTMUX_SCHEDULE_TIMEZONE;
      else process.env.BOTMUX_SCHEDULE_TIMEZONE = previousZone;
      scheduleStore.setScheduleScope('cli_ipc_test_bot001');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/schedules/:id/logs', () => {
  it('is trusted-host only and returns a bounded, sensitive-free page for an owned task', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-run-logs-'));
    const previousDataDir = config.session.dataDir;
    const appId = 'cli_ipc_test_bot001';
    try {
      config.session.dataDir = join(dir, 'data');
      mkdirSync(config.session.dataDir, { recursive: true });
      setLarkAppId(appId);
      setIpcAuthSecret(TEST_IPC_SECRET);
      const task = scheduleStore.createTask({
        id: 'schedule_run_logs_owned',
        name: '巡检执行日志',
        schedule: '0 0 * * *',
        parsed: { kind: 'cron', expr: '0 0 * * *', display: '每天 00:00' },
        prompt: '不得出现在日志响应中的任务提示词',
        workingDir: '/tmp/private-working-dir',
        chatId: 'oc_schedule_logs',
        larkAppId: appId,
        owner: { kind: 'ownerless' },
      });
      appendScheduleRunLog({
        id: 'run-log-1',
        taskId: task.id,
        trigger: 'scheduler',
        outcome: 'precondition_skipped',
        precondition: 'skipped',
        startedAt: '2026-08-31T01:00:00.000Z',
        finishedAt: '2026-08-31T01:00:00.025Z',
        durationMs: 25,
        additionalPrompt: false,
        errorCode: 'non_zero_exit',
        error: 'Scheduled task precondition failed with exit code 35',
        prompt: 'secret prompt',
        script: 'echo 1',
        filePath: '/tmp/private.sh',
      } as any, appId);
      appendScheduleRunLog({
        id: 'run-log-2',
        taskId: task.id,
        trigger: 'dashboard',
        outcome: 'model_dispatched',
        precondition: 'passed',
        startedAt: '2026-08-31T02:00:00.000Z',
        finishedAt: '2026-08-31T02:00:00.040Z',
        durationMs: 40,
        additionalPrompt: true,
      }, appId);

      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const routePath = `/api/schedules/${task.id}/logs`;
      const base = `http://127.0.0.1:${handle.port}`;

      const anonymous = await fetch(`${base}${routePath}`);
      expect(anonymous.status).toBe(401);

      const response = await fetch(`${base}${routePath}`, {
        headers: trustedHostHeaders('GET', routePath, handle.port),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ total: 2, limit: 50, offset: 0, hasMore: false });
      expect(body.logs.map((entry: any) => entry.id)).toEqual(['run-log-2', 'run-log-1']);
      expect(body.logs[0]).toEqual({
        id: 'run-log-2',
        taskId: task.id,
        trigger: 'dashboard',
        outcome: 'model_dispatched',
        precondition: 'passed',
        startedAt: '2026-08-31T02:00:00.000Z',
        finishedAt: '2026-08-31T02:00:00.040Z',
        durationMs: 40,
        additionalPrompt: true,
      });
      // A legacy row can be linked only by a host-recorded exact occurrence,
      // even when task routing or the session's most recent run has changed.
      const actual = {
        sessionId: 'actual-run-session', larkAppId: appId, chatId: 'oc_actual_execution',
        scope: 'thread', rootMessageId: 'om_actual_execution', larkThreadId: 'omt_actual_execution',
        scheduledRun: { taskId: task.id, runId: 'newer-run', turnId: 'schedule:newer' },
        scheduledRuns: { 'schedule:actual': { taskId: task.id, runId: 'run-log-2', turnId: 'schedule:actual' } },
      } as Session;
      const sessionSpy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([
        actual,
        { ...actual, sessionId: 'different-bot', larkAppId: 'cli_foreign' },
        { ...actual, sessionId: 'same-chat-newer-run', scheduledRuns: undefined },
      ]);
      try {
        const locatedResponse = await fetch(`${base}${routePath}`, {
          headers: trustedHostHeaders('GET', routePath, handle.port),
        });
        expect(locatedResponse.status).toBe(200);
        const located = await locatedResponse.json();
        expect(located.logs[0].sessions).toEqual([{
          sessionId: 'actual-run-session', chatId: 'oc_actual_execution', scope: 'thread',
          rootMessageId: 'om_actual_execution', larkThreadId: 'omt_actual_execution', brand: 'feishu',
        }]);
        expect(located.logs[1]).not.toHaveProperty('sessions');
      } finally {
        sessionSpy.mockRestore();
      }
      // Location enrichment is auxiliary: a failing session-store read must
      // never turn a healthy run-log query into a 500.
      const throwingSpy = vi.spyOn(sessionStore, 'listSessions').mockImplementation(() => {
        throw new Error('session store unavailable');
      });
      try {
        const degraded = await fetch(`${base}${routePath}`, {
          headers: trustedHostHeaders('GET', routePath, handle.port),
        });
        expect(degraded.status).toBe(200);
        const degradedBody = await degraded.json();
        expect(degradedBody.logs).toHaveLength(2);
        expect(degradedBody.logs.map((entry: any) => entry.id)).toEqual(['run-log-2', 'run-log-1']);
      } finally {
        throwingSpy.mockRestore();
      }
      expect(JSON.stringify(body)).not.toContain('secret prompt');
      expect(JSON.stringify(body)).not.toContain('echo 1');
      expect(JSON.stringify(body)).not.toContain('/tmp/private');

      const schedulesPath = '/api/schedules';
      const schedules = await fetch(`${base}${schedulesPath}`, {
        headers: trustedHostHeaders('GET', schedulesPath, handle.port),
      });
      const scheduleRow = (await schedules.json()).schedules.find((row: any) => row.id === task.id);
      expect(scheduleRow).toBeDefined();
      expect(scheduleRow).not.toHaveProperty('logs');
      expect(scheduleRow).not.toHaveProperty('runLogs');

      const paged = await fetch(`${base}${routePath}?limit=1&offset=1`, {
        headers: trustedHostHeaders('GET', routePath, handle.port),
      });
      expect(paged.status).toBe(200);
      expect(await paged.json()).toMatchObject({
        total: 2,
        limit: 1,
        offset: 1,
        hasMore: false,
        logs: [{
          id: 'run-log-1',
          errorCode: 'non_zero_exit',
          error: 'Scheduled task precondition failed with exit code 35',
        }],
      });
    } finally {
      if (handle) await handle.close();
      handle = null;
      setLarkAppId('');
      setIpcAuthSecret(null);
      config.session.dataDir = previousDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('marks a chat-scope session as topic-bound only via the exact-root deferred alias', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-run-topic-'));
    const previousDataDir = config.session.dataDir;
    const appId = 'cli_ipc_test_bot001';
    try {
      config.session.dataDir = join(dir, 'data');
      mkdirSync(config.session.dataDir, { recursive: true });
      setLarkAppId(appId);
      setIpcAuthSecret(TEST_IPC_SECRET);
      const task = scheduleStore.createTask({
        id: 'schedule_run_topic_bound',
        name: '静默话题',
        schedule: '0 0 * * *',
        parsed: { kind: 'cron', expr: '0 0 * * *', display: '每天 00:00' },
        prompt: 'p', workingDir: '/tmp/wd', chatId: 'oc_topic', larkAppId: appId,
        owner: { kind: 'ownerless' },
      });
      appendScheduleRunLog({
        id: 'run-topic', taskId: task.id, trigger: 'scheduler', outcome: 'model_dispatched',
        precondition: 'passed', startedAt: '2026-08-31T01:00:00.000Z',
        finishedAt: '2026-08-31T01:00:00.040Z', durationMs: 40, additionalPrompt: false,
      }, appId);
      const topicSession = {
        sessionId: 'topic-chat-session', larkAppId: appId, chatId: 'oc_topic', scope: 'chat',
        rootMessageId: 'om_topic_root',
        deferredScheduleRun: { taskId: task.id, turnId: 'schedule:t', routingAnchor: 'schedule:t', createdAt: '2026-08-31T01:00:00Z' },
        replyThreadAliases: { om_topic_root: { createdAt: '2026-08-31T01:00:00Z', lastUsedAt: '2026-08-31T01:01:00Z' } },
        scheduledRun: { taskId: task.id, runId: 'run-topic', turnId: 'schedule:t' },
      } as Session;
      const spy = vi.spyOn(sessionStore, 'listSessions').mockReturnValue([topicSession]);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const routePath = `/api/schedules/${task.id}/logs`;
      const response = await fetch(`http://127.0.0.1:${handle.port}${routePath}`, {
        headers: trustedHostHeaders('GET', routePath, handle.port),
      });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.logs[0].sessions).toEqual([{
        sessionId: 'topic-chat-session', chatId: 'oc_topic', scope: 'chat',
        rootMessageId: 'om_topic_root', topicBound: true, brand: 'feishu',
      }]);
      spy.mockRestore();
    } finally {
      if (handle) await handle.close();
      handle = null;
      setLarkAppId('');
      setIpcAuthSecret(null);
      config.session.dataDir = previousDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns 404 before reading history when the task is missing or belongs to another daemon', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-run-logs-owner-'));
    const previousDataDir = config.session.dataDir;
    const appId = 'cli_ipc_test_bot001';
    try {
      config.session.dataDir = join(dir, 'data');
      mkdirSync(config.session.dataDir, { recursive: true });
      setLarkAppId(appId);
      setIpcAuthSecret(TEST_IPC_SECRET);
      const task = scheduleStore.createTask({
        id: 'schedule_run_logs_owner_check',
        name: '归属校验',
        schedule: '0 0 * * *',
        parsed: { kind: 'cron', expr: '0 0 * * *', display: '每天 00:00' },
        prompt: '检查任务归属',
        workingDir: '/tmp',
        chatId: 'oc_schedule_logs_owner',
        larkAppId: appId,
        owner: { kind: 'ownerless' },
      });
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const base = `http://127.0.0.1:${handle.port}`;

      const missingPath = '/api/schedules/missing-schedule/logs';
      const missing = await fetch(`${base}${missingPath}`, {
        headers: trustedHostHeaders('GET', missingPath, handle.port),
      });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ ok: false, error: 'unknown_schedule' });

      const ownerSpy = vi.spyOn(scheduler, 'belongsToOwner').mockReturnValueOnce(false);
      try {
        const ownedPath = `/api/schedules/${task.id}/logs`;
        const wrongOwner = await fetch(`${base}${ownedPath}`, {
          headers: trustedHostHeaders('GET', ownedPath, handle.port),
        });
        expect(wrongOwner.status).toBe(404);
        expect(await wrongOwner.json()).toEqual({ ok: false, error: 'unknown_schedule' });
      } finally {
        ownerSpy.mockRestore();
      }
    } finally {
      if (handle) await handle.close();
      handle = null;
      setLarkAppId('');
      setIpcAuthSecret(null);
      config.session.dataDir = previousDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('POST /api/schedules/precondition/test', () => {
  it('is trusted-host only and tests an unsaved draft without touching schedules or logs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-precondition-test-'));
    const previousDataDir = config.session.dataDir;
    const appId = 'cli_schedule_precondition_draft_test';
    const marker = join(dir, 'anonymous-must-not-run');
    const filePath = join(dir, 'data', 'schedule-preconditions', 'trusted-files', 'guard.sh');
    const routePath = '/api/schedules/precondition/test';
    const runNowSpy = vi.spyOn(scheduler, 'runNow');
    try {
      config.session.dataDir = join(dir, 'data');
      ensureSchedulePreconditionRoot(config.session.dataDir);
      scheduleStore.setScheduleScope(appId);
      setLarkAppId(appId);
      setIpcAuthSecret(TEST_IPC_SECRET);
      writeFileSync(filePath, 'printf 0');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const base = `http://127.0.0.1:${handle.port}`;

      const anonymous = await fetch(`${base}${routePath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          workingDir: dir,
          source: { kind: 'inline', script: `touch ${JSON.stringify(marker)}; printf 1` },
        }),
      });
      expect(anonymous.status).toBe(401);
      expect(existsSync(marker)).toBe(false);

      const requestDraft = async (source: unknown) => fetch(`${base}${routePath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...trustedHostHeaders('POST', routePath, handle!.port),
        },
        body: JSON.stringify({ larkAppId: appId, workingDir: dir, source }),
      });

      const passResponse = await requestDraft({
        kind: 'inline',
        script: "printf 1; printf 'draft prompt must stay private' >&3",
      });
      expect(passResponse.status).toBe(200);
      const passText = await passResponse.text();
      expect(passText).not.toContain('draft prompt must stay private');
      expect(JSON.parse(passText)).toMatchObject({
        ok: true,
        result: 'pass',
        additionalPrompt: true,
      });
      expect(JSON.parse(passText).durationMs).toBeGreaterThanOrEqual(0);

      const skipResponse = await requestDraft({ kind: 'file', path: filePath });
      expect(skipResponse.status).toBe(200);
      expect(await skipResponse.json()).toMatchObject({
        ok: true,
        result: 'skip',
        additionalPrompt: false,
      });

      const errorResponse = await requestDraft({ kind: 'inline', script: 'exit 37' });
      expect(errorResponse.status).toBe(200);
      expect(await errorResponse.json()).toMatchObject({
        ok: false,
        result: 'error',
        errorCode: 'non_zero_exit',
        error: 'Scheduled task precondition failed with exit code 37',
        additionalPrompt: false,
      });

      const relativeResponse = await requestDraft({ kind: 'file', path: 'guard.sh' });
      expect(relativeResponse.status).toBe(400);
      expect(await relativeResponse.json()).toMatchObject({
        ok: false,
        result: 'error',
        errorCode: 'invalid_path',
        field: 'source',
      });

      expect(scheduleStore.listTasks(appId)).toEqual([]);
      expect(existsSync(scheduleRunLogDirectory(appId))).toBe(false);
      expect(runNowSpy).not.toHaveBeenCalled();
    } finally {
      runNowSpy.mockRestore();
      if (handle) await handle.close();
      handle = null;
      setLarkAppId('');
      setIpcAuthSecret(null);
      config.session.dataDir = previousDataDir;
      scheduleStore.setScheduleScope('cli_ipc_test_bot001');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('schedule target cap', () => {
  const appId = 'cli_schedule_target_cap_test';
  const sixChats = ['oc_one', 'oc_two', 'oc_three', 'oc_four', 'oc_five', 'oc_six'];
  const fiveChats = sixChats.slice(0, 5);
  let dir: string;
  let previousDataDir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-target-cap-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = join(dir, 'data');
    scheduleStore.setScheduleScope(appId);
    setLarkAppId(appId);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    config.session.dataDir = previousDataDir;
    scheduleStore.setScheduleScope('cli_ipc_test_bot001');
    rmSync(dir, { recursive: true, force: true });
  });

  function createBody(chatIds: readonly string[]): Record<string, unknown> {
    return {
      name: 'Target cap fixture',
      schedule: 'every 1h',
      prompt: 'Do not execute this fixture',
      workingDir: dir,
      chatId: chatIds[0],
      chatIds,
      preconditionScript: 'printf 1',
    };
  }

  it('rejects POST with six targets before writing a task or sidecar', async () => {
    const response = await requestJson(handle!.port, '/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createBody(sixChats)),
    });

    expect(response.status).toBe(400);
    expect(response.json).toEqual({ ok: false, error: 'too_many_target_chats' });
    expect(scheduleStore.listTasks(appId)).toEqual([]);
    expect(existsSync(schedulePreconditionRoot(config.session.dataDir))).toBe(false);
  });

  it.each([
    ['five distinct targets', fiveChats],
    ['five targets after deduplication', [...fiveChats, fiveChats[0]]],
  ] as const)('accepts POST with %s', async (_label, chatIds) => {
    const response = await requestJson(handle!.port, '/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createBody(chatIds)),
    });

    expect(response.status).toBe(200);
    expect(response.json.task).toMatchObject({ chatId: fiveChats[0], chatIds: fiveChats });
    expect(scheduleStore.listTasks(appId)).toHaveLength(1);
    expect(resolveSchedulePrecondition(scheduleStore.getTask(response.json.task.id, appId)!, appId))
      .toMatchObject({ kind: 'configured', source: { kind: 'inline', script: 'printf 1' } });
  });

  it('rejects PATCH to six targets without changing task fields or sidecar', async () => {
    const created = await requestJson(handle!.port, '/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(createBody(fiveChats)),
    });
    expect(created.status).toBe(200);
    const id = created.json.task.id;
    const before = structuredClone(scheduleStore.getTask(id, appId));
    const sidecarPath = schedulePreconditionPath(appId, id, config.session.dataDir);
    const sidecarBefore = readFileSync(sidecarPath, 'utf8');

    const response = await requestJson(handle!.port, `/api/schedules/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Rejected name',
        prompt: 'Rejected prompt',
        chatIds: sixChats,
        preconditionScript: 'printf 0',
      }),
    });

    expect(response.status).toBe(400);
    expect(response.json).toEqual({ ok: false, error: 'too_many_target_chats' });
    expect(scheduleStore.getTask(id, appId)).toEqual(before);
    expect(readFileSync(sidecarPath, 'utf8')).toBe(sidecarBefore);
  });

  it('allows PATCH of an unchanged legacy six-target binding and reduction to five', async () => {
    // Loading or restoring existing rows bypasses the configuration-write cap.
    const legacy = scheduleStore.createTask({
      id: 'legacy_six_targets',
      name: 'Legacy target cap fixture',
      schedule: 'every 1h',
      parsed: { kind: 'interval', minutes: 60, display: 'every 1h' },
      prompt: 'Do not execute this fixture',
      workingDir: dir,
      chatId: sixChats[0],
      chatIds: sixChats,
      larkAppId: appId,
      executionPosition: 'top-level',
      scope: 'chat',
      owner: { kind: 'ownerless' },
    });
    const renamed = await requestJson(handle!.port, `/api/schedules/${legacy.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed legacy fixture', chatIds: sixChats }),
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json.task).toMatchObject({ name: 'Renamed legacy fixture', chatIds: sixChats });
    expect(scheduleStore.getTask(legacy.id, appId)).toMatchObject({
      name: 'Renamed legacy fixture',
      chatIds: sixChats,
    });

    const reduced = await requestJson(handle!.port, `/api/schedules/${legacy.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatIds: fiveChats }),
    });
    expect(reduced.status).toBe(200);
    expect(reduced.json.task).toMatchObject({ name: 'Renamed legacy fixture', chatIds: fiveChats });
    expect(scheduleStore.getTask(legacy.id, appId)).toMatchObject({
      name: 'Renamed legacy fixture',
      chatId: fiveChats[0],
      chatIds: fiveChats,
    });
  });
});

describe('schedule dedicated task execution position', () => {
  const appId = 'cli_schedule_task_pos_test';
  let dir: string;
  let previousDataDir: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-task-pos-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = join(dir, 'data');
    scheduleStore.setScheduleScope(appId);
    setLarkAppId(appId);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
  });

  afterEach(async () => {
    if (handle) await handle.close();
    handle = null;
    config.session.dataDir = previousDataDir;
    scheduleStore.setScheduleScope('cli_ipc_test_bot001');
    rmSync(dir, { recursive: true, force: true });
  });

  function taskBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      name: '专属话题任务',
      schedule: 'every 1h',
      prompt: '在本任务专属话题里执行',
      workingDir: dir,
      chatId: 'oc_one',
      ...overrides,
    };
  }

  function seedTask(id: string, overrides: Record<string, unknown> = {}) {
    return scheduleStore.createTask({
      id,
      name: '既有任务',
      schedule: 'every 1h',
      parsed: { kind: 'interval', minutes: 60, display: 'every 1h' },
      prompt: 'Do not execute this fixture',
      workingDir: dir,
      chatId: 'oc_one',
      larkAppId: appId,
      executionPosition: 'top-level',
      scope: 'chat',
      owner: { kind: 'ownerless' },
      ...overrides,
    } as any);
  }

  it('POST accepts task for one chat: thread scope, rootless, projected as task', async () => {
    const response = await requestJson(handle!.port, '/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(taskBody({ executionPosition: 'task' })),
    });
    expect(response.status).toBe(200);
    expect(response.json.task).toMatchObject({
      executionPosition: 'task',
      scope: 'thread',
      chatId: 'oc_one',
    });
    expect(response.json.task.rootMessageId).toBeUndefined();
    const stored = scheduleStore.listTasks(appId);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ executionPosition: 'task', scope: 'thread' });
    expect(stored[0].rootMessageId).toBeUndefined();
  });

  it('POST rejects an unknown execution position enum', async () => {
    const response = await requestJson(handle!.port, '/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(taskBody({ executionPosition: 'thread' })),
    });
    expect(response.status).toBe(400);
    expect(response.json).toEqual({
      ok: false,
      error: 'invalid_execution_position',
      field: 'executionPosition',
    });
    expect(scheduleStore.listTasks(appId)).toEqual([]);
  });

  it('POST rejects task position for multiple target chats', async () => {
    const response = await requestJson(handle!.port, '/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(taskBody({ chatIds: ['oc_one', 'oc_two'], executionPosition: 'task' })),
    });
    expect(response.status).toBe(400);
    expect(response.json).toEqual({
      ok: false,
      error: 'multiple_chats_task_unsupported',
      field: 'chatIds',
    });
    expect(scheduleStore.listTasks(appId)).toEqual([]);
  });

  it('POST rejects a client-supplied root for task position', async () => {
    const response = await requestJson(handle!.port, '/api/schedules', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(taskBody({ executionPosition: 'task', rootMessageId: 'om_foreign' })),
    });
    expect(response.status).toBe(400);
    expect(response.json).toEqual({
      ok: false,
      error: 'task_root_not_user_settable',
      field: 'rootMessageId',
    });
    expect(scheduleStore.listTasks(appId)).toEqual([]);
  });

  it('PATCH moves a top-level single-chat task into its dedicated topic rootlessly', async () => {
    const task = seedTask('seed_move_to_task');
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionPosition: 'task' }),
    });
    expect(response.status).toBe(200);
    expect(response.json.task).toMatchObject({ executionPosition: 'task', scope: 'thread' });
    expect(scheduleStore.getTask(task.id, appId)).toMatchObject({
      executionPosition: 'task',
      scope: 'thread',
    });
    expect(scheduleStore.getTask(task.id, appId)?.rootMessageId).toBeUndefined();
  });

  it('PATCH entering task position drops a retained foreign topic root', async () => {
    const task = seedTask('seed_topic_to_task', {
      executionPosition: 'topic',
      scope: 'thread',
      rootMessageId: 'om_retained',
    });
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionPosition: 'task' }),
    });
    expect(response.status).toBe(200);
    expect(scheduleStore.getTask(task.id, appId)?.rootMessageId).toBeUndefined();
  });

  it('PATCH rejects task position for a multi-chat task without mutating it', async () => {
    const task = seedTask('seed_multi_to_task', {
      chatId: 'oc_one',
      chatIds: ['oc_one', 'oc_two'],
    });
    const before = structuredClone(scheduleStore.getTask(task.id, appId));
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionPosition: 'task' }),
    });
    expect(response.status).toBe(400);
    expect(response.json).toEqual({ ok: false, error: 'multiple_chats_task_unsupported' });
    expect(scheduleStore.getTask(task.id, appId)).toEqual(before);
  });

  it('PATCH rejects an injected root on a stored task-position task without mutating it', async () => {
    const task = seedTask('seed_task_root_inject', {
      executionPosition: 'task',
      scope: 'thread',
    });
    const before = structuredClone(scheduleStore.getTask(task.id, appId));
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rootMessageId: 'om_injected' }),
    });
    expect(response.status).toBe(400);
    expect(response.json).toEqual({ ok: false, error: 'task_root_not_user_settable' });
    expect(scheduleStore.getTask(task.id, appId)).toEqual(before);
  });

  it('PATCH keeps the runtime-written root when renaming a materialized task', async () => {
    const task = seedTask('seed_materialized_task', {
      executionPosition: 'task',
      scope: 'thread',
      rootMessageId: 'om_runtime_root',
    });
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: '改名不影响专属话题' }),
    });
    expect(response.status).toBe(200);
    const stored = scheduleStore.getTask(task.id, appId);
    expect(stored?.name).toBe('改名不影响专属话题');
    expect(stored?.rootMessageId).toBe('om_runtime_root');
    // A materialized task still projects to ordinary topic execution.
    expect(response.json.task).toMatchObject({
      executionPosition: 'topic',
      rootMessageId: 'om_runtime_root',
    });
  });

  it('PATCH rejects an unknown execution position enum', async () => {
    const task = seedTask('seed_bad_enum');
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionPosition: 'thread' }),
    });
    expect(response.status).toBe(400);
    expect(response.json).toEqual({
      ok: false,
      error: 'invalid_execution_position',
      field: 'executionPosition',
    });
  });

  it('delivery route accepts task target and clears the retained root', async () => {
    const task = seedTask('seed_delivery_to_task', {
      executionPosition: 'new-topic',
      scope: 'chat',
      rootMessageId: 'om_stale',
    });
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}/delivery`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionPosition: 'task' }),
    });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ ok: true, executionPosition: 'task' });
    const stored = scheduleStore.getTask(task.id, appId);
    expect(stored).toMatchObject({ executionPosition: 'task', scope: 'thread' });
    expect(stored?.rootMessageId).toBeUndefined();
  });

  it('delivery route refuses task target for a multi-chat task', async () => {
    const task = seedTask('seed_delivery_multi', {
      executionPosition: 'new-topic',
      scope: 'chat',
      chatIds: ['oc_one', 'oc_two'],
    });
    const before = structuredClone(scheduleStore.getTask(task.id, appId));
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}/delivery`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionPosition: 'task' }),
    });
    // The delivery route keeps its legacy status-200 ok:false envelope for
    // scheduler-side precondition failures.
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ ok: false, error: 'multiple_chats_task_unsupported' });
    expect(scheduleStore.getTask(task.id, appId)).toEqual(before);
  });

  it('delivery route rejects an unknown execution position enum', async () => {
    const task = seedTask('seed_delivery_bad_enum');
    const response = await requestJson(handle!.port, `/api/schedules/${task.id}/delivery`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ executionPosition: 'thread' }),
    });
    expect(response.status).toBe(400);
    expect(response.json).toEqual({
      ok: false,
      error: 'invalid_execution_position',
      field: 'executionPosition',
    });
  });
});

describe('POST /api/schedules execution position', () => {
  describe('personal schedule API', () => {
    afterEach(() => {
      vi.mocked(scheduler.addTask).mockRestore();
      vi.mocked(larkClient.resolveAllowedUsersWithMap).mockRestore();
    });
    it('returns personal recipients after creating a task without a group binding', async () => {
      setLarkAppId('cli_schedule_test');
      vi.spyOn(larkClient, 'resolveAllowedUsersWithMap').mockResolvedValue({
        map: new Map([['alice@example.com', 'ou_alice'], ['ou_bob', 'ou_bob']]),
        resolved: ['ou_alice', 'ou_bob'],
      } as any);
      vi.spyOn(scheduler, 'addTask').mockImplementation((params: any) => ({
        ...params, id: 'abcdef12', parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
        enabled: true, createdAt: new Date().toISOString(), deliver: 'origin',
      }));
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Personal report', schedule: 'every 30m', prompt: 'Generate report',
          workingDir: process.cwd(), executionPosition: 'task',
          resultDelivery: { users: ['alice@example.com', 'ou_bob'], chats: [] } }),
      });
      expect(res.status).toBe(200);
      const created = (await res.json()).task;
      expect(created).toMatchObject({ chatId: 'schedule-private', executionPosition: 'task',
        resultDelivery: { users: ['alice@example.com', 'ou_bob'], chats: [] } });
      expect(created.feishuChatLink).toBeFalsy();
    });

    it('refuses personal creation before saving when a recipient cannot be resolved by the selected bot', async () => {
      setLarkAppId('cli_schedule_test');
      vi.spyOn(larkClient, 'resolveAllowedUsersWithMap').mockResolvedValue({ map: new Map(), resolved: [] } as any);
      const addSpy = vi.spyOn(scheduler, 'addTask');
      addSpy.mockClear();
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Personal report', schedule: 'every 30m', prompt: 'Generate report',
          workingDir: process.cwd(), resultDelivery: { users: ['ou_unresolved'], chats: [] } }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('schedule_result_user_unresolved');
      expect(addSpy).not.toHaveBeenCalled();
    });

  });

  it('returns protected precondition values to management across create, keep, pause, replace, resume, and clear', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-schedule-precondition-'));
    const previousDataDir = config.session.dataDir;
    const appId = 'cli_schedule_precondition_test';
    const preconditionEvents: any[] = [];
    const unsubscribe = dashboardEventBus.subscribe(event => {
      if (event.type === 'schedule.created' || event.type === 'schedule.updated') {
        preconditionEvents.push(event);
      }
    });
    try {
      config.session.dataDir = join(dir, 'data');
      scheduleStore.setScheduleScope(appId);
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const createdResponse = await fetch(`${base}/api/schedules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '带门禁巡检',
          schedule: 'every 30m',
          prompt: '检查发布状态',
          workingDir: dir,
          chatId: 'oc_target',
          preconditionScript: 'printf 1',
        }),
      });
      expect(createdResponse.status).toBe(200);
      const created = (await createdResponse.json()).task;
      expect(created).toMatchObject({
        hasPrecondition: true,
        preconditionEnabled: true,
        preconditionSource: 'inline',
        preconditionScript: 'printf 1',
      });
      expect(created).not.toHaveProperty('preconditionFilePath');
      for (const hidden of ['preconditionRef', 'preconditionHash', 'preconditionDefinition']) {
        expect(created).not.toHaveProperty(hidden);
      }
      expect(preconditionEvents.find(event => event.type === 'schedule.created')?.body.schedule)
        .toMatchObject({
          preconditionSource: 'inline',
          preconditionScript: 'printf 1',
        });

      const taskAfterCreate = scheduleStore.getTask(created.id, appId);
      expect(taskAfterCreate).toBeDefined();
      expect(resolveSchedulePrecondition(taskAfterCreate!, appId)).toMatchObject({
        kind: 'configured',
        enabled: true,
        source: { kind: 'inline', script: 'printf 1' },
      });

      // A normal edit sends no precondition mutation. The protected source and
      // enabled value remain unchanged while its canonical task binding moves.
      const ordinaryEditResponse = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '带门禁巡检（已编辑）' }),
      });
      expect(ordinaryEditResponse.status).toBe(200);
      const ordinaryEdited = (await ordinaryEditResponse.json()).task;
      expect(ordinaryEdited).toMatchObject({
        name: '带门禁巡检（已编辑）',
        hasPrecondition: true,
        preconditionEnabled: true,
        preconditionSource: 'inline',
        preconditionScript: 'printf 1',
      });
      expect(preconditionEvents.filter(event => event.type === 'schedule.updated'
        && Object.hasOwn(event.body.patch, 'personalRunAuthorizationTaskKey')).at(-1)?.body.patch).toEqual({
        personalRunAuthorizationTaskKey: ordinaryEdited.personalRunAuthorizationTaskKey,
        personalRunAuthorizationMode: null,
      });
      expect(resolveSchedulePrecondition(scheduleStore.getTask(created.id, appId)!, appId)).toMatchObject({
        kind: 'configured',
        enabled: true,
        source: { kind: 'inline', script: 'printf 1' },
      });

      // Target groups are editable without changing the owning bot. The
      // protected precondition must be rebound atomically to the new canonical
      // task input instead of becoming mismatched.
      const targetEditResponse = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          chatId: 'oc_target',
          chatIds: ['oc_target', 'oc_second', 'oc_second'],
        }),
      });
      expect(targetEditResponse.status).toBe(200);
      expect((await targetEditResponse.json()).task).toMatchObject({
        chatId: 'oc_target',
        chatIds: ['oc_target', 'oc_second'],
        hasPrecondition: true,
      });
      expect(scheduleStore.getTask(created.id, appId)).toMatchObject({
        chatId: 'oc_target',
        chatIds: ['oc_target', 'oc_second'],
      });
      expect(resolveSchedulePrecondition(scheduleStore.getTask(created.id, appId)!, appId)).toMatchObject({
        kind: 'configured',
        source: { kind: 'inline', script: 'printf 1' },
      });

      const filePath = join(schedulePreconditionTrustedFilesRoot(config.session.dataDir), 'check-ready.sh');
      const outsideFilePath = join(dir, 'scripts', 'check-ready.sh');

      const pausedResponse = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionEnabled: false }),
      });
      expect(pausedResponse.status).toBe(200);
      expect((await pausedResponse.json()).task).toMatchObject({
        hasPrecondition: true,
        preconditionEnabled: false,
        preconditionSource: 'inline',
        preconditionScript: 'printf 1',
      });
      expect(resolveSchedulePrecondition(scheduleStore.getTask(created.id, appId)!, appId)).toMatchObject({
        kind: 'configured',
        enabled: false,
        source: { kind: 'inline', script: 'printf 1' },
      });

      const sidecarPath = schedulePreconditionPath(appId, created.id, config.session.dataDir);
      const sidecarBeforeRejectedReplace = readFileSync(sidecarPath, 'utf8');
      const outsideReplacement = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionFilePath: outsideFilePath }),
      });
      expect(outsideReplacement.status).toBe(400);
      expect(await outsideReplacement.json()).toMatchObject({
        ok: false,
        error: 'invalid_field',
        field: 'preconditionFilePath',
      });
      expect(readFileSync(sidecarPath, 'utf8')).toBe(sidecarBeforeRejectedReplace);

      const replacedResponse = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionFilePath: filePath }),
      });
      expect(replacedResponse.status).toBe(200);
      const replaced = (await replacedResponse.json()).task;
      // Replacing a source without an enabled field preserves the paused state.
      expect(replaced).toMatchObject({
        hasPrecondition: true,
        preconditionEnabled: false,
        preconditionSource: 'file',
        preconditionFilePath: filePath,
      });
      expect(replaced).not.toHaveProperty('preconditionScript');
      expect(replaced).not.toHaveProperty('preconditionRef');
      expect(preconditionEvents.filter(event =>
        event.type === 'schedule.updated'
        && Object.hasOwn(event.body.patch, 'preconditionSource')
      ).at(-1)?.body.patch).toMatchObject({
        preconditionSource: 'file',
        preconditionScript: null,
        preconditionFilePath: filePath,
      });
      expect(resolveSchedulePrecondition(scheduleStore.getTask(created.id, appId)!, appId)).toMatchObject({
        kind: 'configured',
        enabled: false,
        source: { kind: 'file', path: filePath },
      });

      const listResponse = await fetch(`${base}/api/schedules`);
      const listed = (await listResponse.json()).schedules.find((task: any) => task.id === created.id);
      expect(listed).toMatchObject({
        hasPrecondition: true,
        preconditionEnabled: false,
        preconditionSource: 'file',
        preconditionFilePath: filePath,
      });
      expect(JSON.stringify(listed)).not.toContain('printf 1');
      expect(listed).not.toHaveProperty('preconditionRef');

      const resumedResponse = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionEnabled: true }),
      });
      expect(resumedResponse.status).toBe(200);
      expect((await resumedResponse.json()).task).toMatchObject({
        hasPrecondition: true,
        preconditionEnabled: true,
        preconditionSource: 'file',
        preconditionFilePath: filePath,
      });

      const mutuallyExclusive = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          preconditionScript: 'printf 1',
          preconditionFilePath: filePath,
        }),
      });
      expect(mutuallyExclusive.status).toBe(400);
      expect(await mutuallyExclusive.json()).toMatchObject({
        ok: false,
        error: 'invalid_field',
        field: 'preconditionFilePath',
      });

      const relativePath = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionFilePath: 'scripts/check-ready.sh' }),
      });
      expect(relativePath.status).toBe(400);
      expect(await relativePath.json()).toMatchObject({
        ok: false,
        error: 'invalid_field',
        field: 'preconditionFilePath',
      });

      const unsupportedTilde = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionFilePath: '~/check-ready.sh' }),
      });
      expect(unsupportedTilde.status).toBe(400);
      expect(await unsupportedTilde.json()).toMatchObject({
        ok: false,
        error: 'invalid_field',
        field: 'preconditionFilePath',
      });

      const pausedLegacyResponse = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionEnabled: false }),
      });
      expect(pausedLegacyResponse.status).toBe(200);
      const legacyRecord = JSON.parse(readFileSync(sidecarPath, 'utf8'));
      legacyRecord.source = { kind: 'file', path: outsideFilePath };
      writeFileSync(sidecarPath, JSON.stringify(legacyRecord));

      const rejectedLegacyResume = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionEnabled: true }),
      });
      expect(rejectedLegacyResume.status).toBe(400);
      expect(await rejectedLegacyResume.json()).toMatchObject({
        ok: false,
        error: 'invalid_field',
        field: 'preconditionFilePath',
      });
      expect(resolveSchedulePrecondition(scheduleStore.getTask(created.id, appId)!, appId)).toMatchObject({
        kind: 'configured',
        enabled: false,
        source: { kind: 'file', path: outsideFilePath },
      });

      const clearedResponse = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionScript: null }),
      });
      expect(clearedResponse.status).toBe(200);
      const cleared = (await clearedResponse.json()).task;
      expect(cleared).toMatchObject({ hasPrecondition: false });
      expect(cleared).not.toHaveProperty('preconditionEnabled');
      expect(cleared).not.toHaveProperty('preconditionSource');
      expect(cleared).not.toHaveProperty('preconditionScript');
      expect(cleared).not.toHaveProperty('preconditionFilePath');
      expect(preconditionEvents.filter(event =>
        event.type === 'schedule.updated'
        && Object.hasOwn(event.body.patch, 'preconditionSource')
      ).at(-1)?.body.patch).toMatchObject({
        hasPrecondition: false,
        preconditionSource: null,
        preconditionScript: null,
        preconditionFilePath: null,
      });

      const toggleMissingResponse = await fetch(`${base}/api/schedules/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ preconditionEnabled: true }),
      });
      expect(toggleMissingResponse.status).toBe(400);
      expect(await toggleMissingResponse.json()).toMatchObject({
        ok: false,
        error: 'invalid_field',
        field: 'preconditionEnabled',
      });

      const defaultOffResponse = await fetch(`${base}/api/schedules`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: '无门禁巡检',
          schedule: 'every 1h',
          prompt: '普通巡检',
          workingDir: dir,
          chatId: 'oc_target',
          preconditionEnabled: false,
        }),
      });
      expect(defaultOffResponse.status).toBe(200);
      const defaultOff = (await defaultOffResponse.json()).task;
      expect(defaultOff).toMatchObject({ hasPrecondition: false });
      expect(defaultOff).not.toHaveProperty('preconditionEnabled');
      expect(defaultOff).not.toHaveProperty('preconditionSource');
      expect(defaultOff).not.toHaveProperty('preconditionScript');
      expect(defaultOff).not.toHaveProperty('preconditionFilePath');
      expect(resolveSchedulePrecondition(scheduleStore.getTask(defaultOff.id, appId)!, appId))
        .toEqual({ kind: 'none' });
    } finally {
      unsubscribe();
      if (handle) await handle.close();
      handle = null;
      config.session.dataDir = previousDataDir;
      scheduleStore.setScheduleScope('cli_ipc_test_bot001');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts fresh-topic execution with a custom title and no retained root', async () => {
    setLarkAppId('cli_schedule_test');
    const addSpy = vi.spyOn(scheduler, 'addTask').mockImplementation((params: any) => ({
      ...params,
      id: 'fresh-1',
      parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
      enabled: true,
      createdAt: '2026-07-21T00:00:00.000Z',
      deliver: 'origin',
    }));
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '每日巡检',
        schedule: 'every 30m',
        prompt: '检查发布状态',
        workingDir: process.cwd(),
        chatId: 'oc_target',
        executionPosition: 'new-topic',
        topicTitle: '每日发布巡检',
      }),
    });

    expect(res.status).toBe(200);
    expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({
      scope: 'chat',
      executionPosition: 'new-topic',
      topicTitle: '每日发布巡检',
      rootMessageId: undefined,
    }));
    expect((await res.json()).task).toMatchObject({
      executionPosition: 'new-topic',
      topicTitle: '每日发布巡检',
    });
    addSpy.mockRestore();
  });

  it('creates one task with multiple top-level target chats and projects legacy plus array fields', async () => {
    setLarkAppId('cli_schedule_test');
    const addSpy = vi.spyOn(scheduler, 'addTask').mockImplementation((params: any) => ({
      ...params,
      id: 'multi-chat-1',
      parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
      enabled: true,
      createdAt: '2026-09-02T00:00:00.000Z',
      deliver: 'origin',
    }));
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '多群巡检',
        schedule: 'every 30m',
        prompt: '检查发布状态',
        workingDir: process.cwd(),
        chatId: 'oc_first',
        chatIds: ['oc_first', 'oc_second', 'oc_second'],
        executionPosition: 'top-level',
      }),
    });

    expect(res.status).toBe(200);
    expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'oc_first',
      chatIds: ['oc_first', 'oc_second'],
      executionPosition: 'top-level',
    }));
    expect((await res.json()).task).toMatchObject({
      chatId: 'oc_first',
      chatIds: ['oc_first', 'oc_second'],
    });
    addSpy.mockRestore();
  });

  it('rejects multiple target chats for an existing-topic execution', async () => {
    setLarkAppId('cli_schedule_test');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '错误多话题巡检',
        schedule: 'every 30m',
        prompt: '检查发布状态',
        chatIds: ['oc_first', 'oc_second'],
        executionPosition: 'topic',
        rootMessageId: 'om_existing',
      }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      ok: false,
      error: 'multiple_chats_topic_unsupported',
      field: 'chatIds',
    });
  });

  it('accepts fresh-topic + silent as a lazily materialized topic', async () => {
    setLarkAppId('cli_schedule_test');
    const addSpy = vi.spyOn(scheduler, 'addTask').mockImplementation((params: any) => ({
      ...params,
      id: 'silent-fresh-1',
      parsed: { kind: 'interval', minutes: 30, display: 'every 30m' },
      enabled: true,
      createdAt: '2026-07-21T00:00:00.000Z',
      deliver: 'origin',
    }));
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: '静默巡检',
        schedule: 'every 30m',
        prompt: '检查发布状态',
        workingDir: process.cwd(),
        chatId: 'oc_target',
        executionPosition: 'new-topic',
        silent: true,
      }),
    });

    expect(res.status).toBe(200);
    expect((await res.json()).task).toMatchObject({
      name: '静默巡检',
      executionPosition: 'new-topic',
      scope: 'chat',
      silent: true,
    });
    expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({
      executionPosition: 'new-topic',
      scope: 'chat',
      silent: true,
    }));
    addSpy.mockRestore();
  });
});

describe('POST /api/schedules/:id/(run|pause|resume)', () => {
  it('returns ok=false for unknown id (run)', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules/nonexistent/run`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe('not_found');
  });

  it('returns ok=false for unknown id (pause)', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules/nonexistent/pause`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe('not_found');
  });

  it('returns ok=false for unknown id (resume)', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules/nonexistent/resume`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe('not_found');
  });

  // The delivery-toggle route must be registered on the IPC server (the outer
  // dashboard proxy in dashboard.ts forwards /(run|pause|resume|delivery)$ here).
  it('returns ok=false for unknown id (delivery)', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/schedules/nonexistent/delivery`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error).toBe('not_found');
  });
});

describe('SSE /api/events', () => {
  it('delivers a published event to a connected client', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/events`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    setTimeout(() => dashboardEventBus.publish({ type: 'heartbeat', body: { ts: 42 } }), 50);

    const decoder = new TextDecoder();
    let buf = '';
    for (let i = 0; i < 5; i++) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value);
      if (buf.includes('"ts":42')) break;
    }
    expect(buf).toContain('event: heartbeat');
    expect(buf).toContain('"ts":42');

    reader.releaseLock();
    await res.body!.cancel();
  }, 5_000);
});

describe('POST /api/locale/reload', () => {
  it('hot-reloads the process default locale from disk and reports it', async () => {
    setLarkAppId('');  // no registered bot → per-bot override path stays null
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/locale/reload`, { method: 'POST' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(['zh', 'en']).toContain(body.defaultLocale);
    expect(body.botLang).toBeNull();
    // The route applied it in-process: getDefaultLocale reflects the same value
    // (same i18n module singleton the daemon's card rendering reads).
    const { getDefaultLocale } = await import('../src/i18n/index.js');
    expect(getDefaultLocale()).toBe(body.defaultLocale);
  });
});

describe('POST /api/xpi/disable', () => {
  it('runs daemon-owned cancellation and reports the count', async () => {
    const cancel = vi.fn(async () => 4);
    setCrossPrincipalInterruptionDisableHandler(cancel);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/xpi/disable`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, cancelled: 4 });
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('fails closed when the daemon did not register a cancellation handler', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/xpi/disable`, { method: 'POST' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, error: 'xpi_disable_handler_unavailable' });
  });
});

describe('PUT /api/bot-skills', () => {
  it('rejects invalid non-null policy instead of clearing skills', async () => {
    const appId = 'test-skill-policy-app';
    setLarkAppId(appId);
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'secret',
      cliId: 'codex',
      workingDir: process.cwd(),
      workingDirs: [process.cwd()],
      skills: { include: ['skill:deploy'] },
    } as any);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

    const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-skills`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'set', policy: { include: [123] } }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_policy' });
  });
});

describe('PUT /api/bot-oncall-group', () => {
  it('saves scoped button settings while preserving feedback and rejects malformed input', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-oncall-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-oncall-app';
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      const feedback = { enabled: true, allowReselect: true };
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex', feedback }]));
      loadBotConfigs().forEach((bot: any) => registerBot(bot));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const put = (oncallGroup: unknown) => fetch(`http://127.0.0.1:${handle!.port}/api/bot-oncall-group`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ oncallGroup }),
      });
      const response = await put({ enabled: true, chatIds: ['oc_test'] });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ oncallGroup: { enabled: true, chatIds: ['oc_test'] } });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).toMatchObject({ feedback, oncallGroup: { enabled: true, chatIds: ['oc_test'] } });
      expect((await put({ enabled: 'yes' })).status).toBe(400);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].oncallGroup.enabled).toBe(true);
      expect((await put({ enabled: false, chatIds: ['oc_test'] })).status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).toMatchObject({ feedback, oncallGroup: { enabled: false, chatIds: ['oc_test'] } });
    } finally {
      if (previous === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-no-progress-notify', () => {
  it('persists, rejects out-of-range values and clears back to default', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-no-progress-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-no-progress-app';
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex-app' }]));
      loadBotConfigs().forEach((bot: any) => registerBot(bot));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle!.port}`;
      const put = (noProgressNotify: unknown) => fetch(`${base}/api/bot-no-progress-notify`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ noProgressNotify }),
      });

      // set: 200, response and bots.json agree, in-memory registry updated live.
      const saved = await put({ enabled: false, timeoutMs: 300000 });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ ok: true, noProgressNotify: { enabled: false, timeoutMs: 300000 } });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].noProgressNotify)
        .toEqual({ enabled: false, timeoutMs: 300000 });
      expect(getBot(appId).config.noProgressNotify).toEqual({ enabled: false, timeoutMs: 300000 });

      // invalid: out-of-range timeoutMs / unknown field → 400, disk untouched.
      expect((await put({ timeoutMs: 5000 })).status).toBe(400);
      expect((await put({ unknown: 1 })).status).toBe(400);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].noProgressNotify)
        .toEqual({ enabled: false, timeoutMs: 300000 });

      // null: clears back to the built-in default.
      const cleared = await put(null);
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ ok: true, noProgressNotify: null });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].noProgressNotify).toBeUndefined();
      expect(getBot(appId).config.noProgressNotify).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-substitute-mode', () => {
  it('persists only App ID and leaves disk unchanged when any submitted App ID is invalid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-app-id-ipc-'));
    const configPath = join(dir, 'bots.json');
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: 'cli_receiver', larkAppSecret: 'secret', cliId: 'codex' }]));
      loadBotConfigs().forEach(registerBot);
      setLarkAppId('cli_receiver');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const put = (targets: unknown[]) => fetch(`http://127.0.0.1:${handle!.port}/api/bot-substitute-mode`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: true, targets }),
      });
      const saved = await put([{ appId: 'cli_external', openId: 'ou_old', botChatId: 'oc_old' }]);
      expect(saved.status).toBe(200);
      expect((await saved.json()).substituteMode.targets).toEqual([{ appId: 'cli_external' }]);
      const before = readFileSync(configPath, 'utf8');
      const rejected = await put([{ appId: 'cli_external' }, { appId: '' }]);
      expect(rejected.status).toBe(400);
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(loadBotConfigs()[0].substituteMode?.targets).toEqual([{ appId: 'cli_external' }]);
    } finally {
      if (previous === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves reply settings and keyword filters through HTTP, and can clear keywords', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-substitute-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-substitute-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        substituteMode: {
          enabled: false, targets: [{ userId: 'u_alice', name: 'Alice' }],
          replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— owner',
        },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-substitute-mode`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          ignoreMentionsBetweenTargets: true,
          ignoredSenderOpenIds: ['ou_colleague', ' ou_colleague '],
          targets: [{ userId: 'u_alice', name: 'Alice' }],
          disclosure: 'prefix',
          replyMode: 'quote',
          replyAsOwner: true,
          readOnlyTools: true,
          topicGroups: false,
          topicActiveSessionTrigger: false,
          ownerSendSignature: '— owner',
          excludedChats: ['oc_x', ' oc_y ', '', 'oc_x'],
          keywords: [' incident ', 'Oncall', '', 'incident'],
        }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        substituteMode: {
          replyMode: 'quote', replyAsOwner: true, readOnlyTools: true, ownerSendSignature: '— owner',
          excludedChats: ['oc_x', 'oc_y'], keywords: ['incident', 'Oncall'],
        },
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].substituteMode).toMatchObject({
        ignoreMentionsBetweenTargets: true,
        ignoredSenderOpenIds: ['ou_colleague'],
        replyMode: 'quote',
        replyAsOwner: true,
        readOnlyTools: true,
        ownerSendSignature: '— owner',
        excludedChats: ['oc_x', 'oc_y'],
        keywords: ['incident', 'Oncall'],
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].substituteMode).not.toHaveProperty('topicGroups');
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].substituteMode).not.toHaveProperty('topicActiveSessionTrigger');

      // Simulate the dedicated migration landing before a stale browser save.
      // The HTTP route must not forward the old editor's true/signature values.
      const migrated = JSON.parse(readFileSync(configPath, 'utf-8'));
      delete migrated[0].substituteMode.replyAsOwner;
      writeFileSync(configPath, JSON.stringify(migrated, null, 2));

      const cleared = await fetch(`http://127.0.0.1:${handle.port}/api/bot-substitute-mode`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: true, targets: [{ userId: 'u_alice' }], keywords: [],
          replyAsOwner: true, readOnlyTools: false, ownerSendSignature: '— stale',
        }),
      });
      expect(cleared.status).toBe(200);
      const clearedMode = (await cleared.json()).substituteMode;
      expect(clearedMode).not.toHaveProperty('keywords');
      expect(clearedMode).not.toHaveProperty('replyAsOwner');
      expect(clearedMode).toMatchObject({ readOnlyTools: true, ownerSendSignature: '— owner' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].substituteMode).not.toHaveProperty('keywords');
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].substituteMode).not.toHaveProperty('replyAsOwner');
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].substituteMode)
        .toMatchObject({ readOnlyTools: true, ownerSendSignature: '— owner' });
      expect(getBot(appId).config.substituteMode).not.toHaveProperty('keywords');
      expect(getBot(appId).config.substituteMode).not.toHaveProperty('ignoredSenderOpenIds');
      expect(getBot(appId).config.substituteMode).not.toHaveProperty('ignoreMentionsBetweenTargets');
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-agent', () => {
  describe('Codex profile selection (#2036)', () => {
    let dir: string;
    let configPath: string;
    let previousConfig: string | undefined;
    let previousHome: string | undefined;
    const appId = 'test-codex-profile';
    const save = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${handle!.port}/api/bot-agent`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cliId: 'codex', ...body }),
    });
    const disk = () => JSON.parse(readFileSync(configPath, 'utf8'))[0];
    beforeEach(async () => {
      dir = mkdtempSync(join('/tmp', 'botmux-profile-api-'));
      configPath = join(dir, 'bots.json');
      previousConfig = process.env.BOTS_CONFIG;
      previousHome = process.env.CODEX_HOME;
      process.env.BOTS_CONFIG = configPath;
      process.env.CODEX_HOME = dir;
      const bin = join(dir, 'codex-fixture');
      writeFileSync(bin, '#!/bin/sh\ncase "$1" in\n--version) echo "codex-cli 0.134.0";;\n--help) echo "--profile PROFILE";;\n*) exit 91;;\nesac\n', { mode: 0o700 });
      writeFileSync(join(dir, 'withhooks.config.toml'), 'model="fixture"');
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex', cliRuntime: { id: 'fixture', executable: bin }, cliPathOverride: bin }]));
      loadBotConfigs().forEach(c => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    });
    afterEach(() => {
      if (previousConfig === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = previousConfig;
      if (previousHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previousHome;
      rmSync(dir, { recursive: true, force: true });
    });
    it('scans the bound Bot and preserves/clears the server value consistently', async () => {
      const catalog = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-codex-profiles`);
      expect(await catalog.json()).toMatchObject({ larkAppId: appId, source: dir, candidates: [{ name: 'withhooks', available: true }] });
      expect((await save({ codexProfile: 'withhooks' })).status).toBe(200);
      expect(await (await save({ model: 'gpt-6-astra' })).json()).toMatchObject({ codexProfile: 'withhooks' });
      expect(disk().codexProfile).toBe('withhooks');
      expect(getBot(appId).config.codexProfile).toBe('withhooks');
      expect(await (await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`)).json()).toMatchObject({ codexProfile: 'withhooks' });
      expect(await (await save({ codexProfile: null })).json()).toMatchObject({ codexProfile: null });
      // A stale memory value cannot resurrect the server's cleared field.
      getBot(appId).config.codexProfile = 'withhooks';
      expect(await (await save({ model: 'gpt-6-astra' })).json()).toMatchObject({ codexProfile: null });
      expect(disk()).not.toHaveProperty('codexProfile');
      expect(getBot(appId).config.codexProfile).toBeUndefined();
    });
    it('rejects removed/malformed profiles atomically, retaining the old value', async () => {
      await save({ codexProfile: 'withhooks', model: 'before' });
      rmSync(join(dir, 'withhooks.config.toml'));
      const before = readFileSync(configPath, 'utf8');
      expect(await (await save({ model: 'after' })).json()).toMatchObject({ error: 'codex_profile_not_found' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(getBot(appId).config.codexProfile).toBe('withhooks');
      writeFileSync(join(dir, 'withhooks.config.toml'), 'secret="DO_NOT_LEAK');
      const bad = await (await save({ codexProfile: 'withhooks' })).json();
      expect(bad.error).toBe('codex_profile_invalid_toml');
      expect(JSON.stringify(bad)).not.toContain('DO_NOT_LEAK');
      expect((await save({ codexProfile: '' })).status).toBe(200);
    });
    it('rejects a file removed while save capability validation is in flight without partial writes', async () => {
      const before = readFileSync(configPath, 'utf8');
      const marker = join(dir, 'probe-started');
      const release = join(dir, 'probe-release');
      writeFileSync(join(dir, 'codex-fixture'), `#!/bin/sh
case "$1" in
--version) echo 'codex-cli 0.134.0';;
--help) touch '${marker}'; while [ ! -f '${release}' ]; do sleep 0.01; done; echo '--profile PROFILE';;
*) exit 91;;
esac
`, { mode: 0o700 });
      const pending = save({ codexProfile: 'withhooks', model: 'must-not-save' });
      try {
        await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
        rmSync(join(dir, 'withhooks.config.toml'));
      } finally { writeFileSync(release, ''); }
      expect(await (await pending).json()).toMatchObject({ error: 'codex_profile_not_found' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(getBot(appId).config.codexProfile).toBeUndefined();
      expect(getBot(appId).config.model).not.toBe('must-not-save');
    });
    it('requires explicit clearing before incompatible CLI switch and leaves other CLIs unaffected', async () => {
      await save({ codexProfile: 'withhooks' });
      expect((await save({ cliId: 'claude-code' })).status).toBe(400);
      expect(await (await save({ cliId: 'claude-code', codexProfile: null })).json()).toMatchObject({ cliId: 'claude-code', codexProfile: null });
      expect((await save({ cliId: 'claude-code', model: 'sonnet' })).status).toBe(200);
    });
    // 非文本断言：经 esbuild 把 BotAgentSection 打包后交给真实 Chromium 驱动，
    // 断言的是页面交互与网络保存行为，不对读入的组件源码文本做任何断言。
    it.skipIf(process.env.BOTMUX_PROFILE_BROWSER !== '1')('scans, searches, saves, refreshes and clears profiles through real browser controls', async () => {
      const { chromium } = await import('playwright');
      const { build } = await import('esbuild');
      const { createServer } = await import('node:http');
      writeFileSync(join(dir, 'review.config.toml'), 'model=\"fixture\"');
      const bundle = await build({
        stdin: { contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { BotAgentSection } from './src/dashboard/web/bot-defaults-page.tsx';
          const initial = ${JSON.stringify({ larkAppId: appId, cliId: 'codex', cliRuntime: disk().cliRuntime, model: '' })};
          function App() {
            const [bot, setBot] = useState(initial);
            return <main className="bot-defaults-page" style={{maxWidth:900,margin:'30px auto'}}><div className="bd-body">
              <BotAgentSection bot={bot} sessionFallback="codex"
                cliState={{options:[{id:'codex',label:'Codex'}],ttadkModelDefault:'',ttadkModelSuggestions:[]}}
                patchBot={(_, patch) => setBot(current => ({...current, ...patch}))} />
              <pre data-saved-launch>{JSON.stringify({cliId:bot.cliId,codexProfile:bot.codexProfile},null,2)}</pre>
            </div></main>;
          }
          createRoot(document.getElementById('root')).render(<App/>);
        `, resolveDir: process.cwd(), loader: 'tsx' },
        // This fixture serves style.css separately and never renders the plugin market.
        loader: { '.css': 'empty' },
        bundle: true, write: false, platform: 'browser', format: 'esm', minify: true,
      });
      const server = createServer((req, res) => {
        if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.outputFiles[0]!.contents); }
        else if (req.url === '/style.css') { res.setHeader('Content-Type', 'text/css'); res.end(readFileSync('src/dashboard/web/style.css')); }
        else res.end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/app.js"></script>');
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({ executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || undefined, args: ['--no-sandbox'] });
        const page = await browser.newPage({ viewport: { width: 1120, height: 1000 } });
        const requests: Record<string, unknown>[] = [];
        await page.route('**/api/**', async route => {
          if (route.request().method() === 'PUT' && route.request().url().endsWith('/agent')) {
            const body = route.request().postDataJSON();
            requests.push(body);
            const response = await save(body);
            await route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
          } else if (route.request().url().endsWith('/codex-profiles')) {
            const response = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-codex-profiles`);
            await route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
          } else await route.fulfill({ json: { models: [], profiles: [], source: 'static' } });
        });
        await page.goto(`http://127.0.0.1:${(server.address() as any).port}`);
        const picker = page.locator('[data-section="codex-profile"]');
        await picker.locator('[role="status"]').filter({ hasText: /扫描完成|Scan complete/ }).waitFor();
        await page.locator('#bd-menu-codexProfile .sect-sort-trigger').click();
        await page.locator('.sect-sort-pop:visible .sect-sort-search').fill('with');
        await page.locator('.sect-sort-pop:visible [role="option"]').filter({ hasText: /^withhooks$/ }).click();
        await page.locator('[data-action="save-agent"]').click();
        await page.locator('[data-saved-launch]').filter({ hasText: '"codexProfile": "withhooks"' }).waitFor();
        expect(requests[0]).toMatchObject({ codexProfile: 'withhooks' });
        expect(disk().codexProfile).toBe('withhooks');
        expect(getBot(appId).config.codexProfile).toBe('withhooks');
        if (process.env.BOTMUX_PROFILE_SCREENSHOT_DIR) {
          mkdirSync(process.env.BOTMUX_PROFILE_SCREENSHOT_DIR, { recursive: true });
          await page.screenshot({ path: join(process.env.BOTMUX_PROFILE_SCREENSHOT_DIR, 'profile-selected.png'), fullPage: true });
        }
        rmSync(join(dir, 'withhooks.config.toml'));
        await picker.getByRole('button', { name: /刷新候选|Refresh profiles/ }).click();
        await picker.locator('[role="status"]').filter({ hasText: /当前选择不可用|Current selection is unavailable/ }).waitFor();
        expect(await page.locator('input[data-input="codexProfile"]').inputValue()).toBe('withhooks');
        if (process.env.BOTMUX_PROFILE_SCREENSHOT_DIR) {
          await page.screenshot({ path: join(process.env.BOTMUX_PROFILE_SCREENSHOT_DIR, 'profile-missing.png'), fullPage: true });
        }
        await page.locator('#bd-menu-codexProfile .sect-sort-trigger').click();
        await page.locator('.sect-sort-pop:visible .sect-sort-search').fill('');
        await page.locator('.sect-sort-pop:visible [role="option"]').filter({ hasText: /不指定 profile|No profile/ }).click();
        await page.locator('[data-action="save-agent"]').click();
        await page.locator('[data-saved-launch]').filter({ hasText: '"codexProfile": null' }).waitFor();
        expect(disk()).not.toHaveProperty('codexProfile');
        expect(getBot(appId).config.codexProfile).toBeUndefined();
      } finally {
        await browser?.close();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }, 60_000);

    it('freezes new sessions, preserves existing selection through clear/reload and fork inheritance', async () => {
      const oldDir = config.session.dataDir;
      config.session.dataDir = join(dir, 'data');
      sessionStore.init(appId);
      try {
        const plain = sessionStore.createSession('oc_profile', 'om_plain', 'plain', 'group');
        await save({ codexProfile: 'withhooks' });
        const selected = sessionStore.createSession('oc_profile', 'om_selected', 'selected', 'group');
        expect(plain.codexProfile).toBeNull();
        expect(selected).toMatchObject({ codexProfile: 'withhooks', codexProfileHome: dir });
        await save({ codexProfile: null });
        const forked = sessionStore.createSession('oc_fork', 'om_fork', 'fork', 'group', undefined, { inherit: selected });
        expect(forked).toMatchObject({ codexProfile: 'withhooks', codexProfileHome: dir });
        sessionStore.init(appId);
        expect(sessionStore.getSession(selected.sessionId)?.codexProfile).toBe('withhooks');
        expect(sessionStore.getSession(plain.sessionId)?.codexProfile).toBeNull();
      } finally { config.session.dataDir = oldDir; }
    });
  });

  describe('custom wrapper preservation (#2022)', () => {
    let dir: string;
    let configPath: string;
    let previous: string | undefined;
    const appId = 'test-wrapper-preserve';
    const save = (body: Record<string, unknown>) => fetch(`http://127.0.0.1:${handle!.port}/api/bot-agent`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const disk = () => JSON.parse(readFileSync(configPath, 'utf8'))[0];
    async function setup(entry: Record<string, unknown>) {
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', ...entry }]));
      loadBotConfigs().forEach(c => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    }
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'botmux-wrapper-'));
      configPath = join(dir, 'bots.json');
      previous = process.env.BOTS_CONFIG;
      process.env.BOTS_CONFIG = configPath;
    });
    afterEach(() => {
      if (previous === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    });

    it.each([
      ['codex', 'codex', 'codex --profile withhooks'],
      ['claude-code', 'claude-code', 'custom-launcher claude'],
      ['codex', 'aiden-x-codex', 'aiden x codex'],
    ])('preserves %s wrapper on unchanged and model saves', async (cliId, key, wrapperCli) => {
      await setup({ cliId, wrapperCli });
      for (const fields of [{}, { model: 'custom-model' }]) {
        const response = await save({ cliId: key, ...fields });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ cliId, wrapperCli, selectionKey: key, closedMismatchedSessions: 0 });
        expect(disk().wrapperCli).toBe(wrapperCli);
        expect(getBot(appId).config.wrapperCli).toBe(wrapperCli);
        expect(loadBotConfigs()[0]?.wrapperCli).toBe(wrapperCli);
        const readback = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
        expect(await readback.json()).toMatchObject({ wrapperCli });
      }
    });

    it.each([
      [{ cliId: 'codex', replaceCliSelection: true }, 'codex', undefined],
      [{ cliId: 'claude-code' }, 'claude-code', undefined],
      [{ cliId: 'aiden-x-codex' }, 'codex', 'aiden x codex'],
      [{ cliId: 'codex', cliRuntime: null }, 'codex', undefined],
      [{ cliId: 'codex', cliRuntime: { id: 'test', executable: process.execPath } }, 'codex', undefined],
    ])('replaces a custom wrapper for explicit launch choice %j', async (body, cliId, wrapperCli) => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks' });
      const response = await save(body);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ cliId, wrapperCli: wrapperCli ?? null });
      expect(disk().wrapperCli).toBe(wrapperCli);
      expect(getBot(appId).config.wrapperCli).toBe(wrapperCli);
    });

    it('keeps an authoritative launcher clear when an old client omits the field', async () => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile stale' });
      await rmwBotEntry(appId, entry => { delete entry.wrapperCli; return { write: true, result: null }; });
      const response = await save({ cliId: 'codex', model: 'new' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ wrapperCli: null });
      expect(disk()).not.toHaveProperty('wrapperCli');
      expect(getBot(appId).config.wrapperCli).toBeUndefined();
    });

    it('persists, reloads and clears an explicitly configured local launcher', async () => {
      await setup({ cliId: 'codex', model: 'configured-model' });
      const tool = join(dir, 'custom launcher');
      writeFileSync(tool, '#!/bin/sh\nexit 72\n'); chmodSync(tool, 0o755);
      const wrapperCli = `"${tool}" --account "work profile"`;
      const response = await save({ cliId: 'codex', model: 'configured-model', wrapperCli });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ wrapperCli, model: 'configured-model' });
      expect(disk().wrapperCli).toBe(wrapperCli);
      expect(loadBotConfigs()[0]?.wrapperCli).toBe(wrapperCli);
      expect(getBot(appId).config.wrapperCli).toBe(wrapperCli);
      const readback = await fetch(`http://127.0.0.1:${handle!.port}/api/bot-default-oncall`);
      expect(await readback.json()).toMatchObject({ wrapperCli, localLauncherConfigSupported: true });
      await save({ cliId: 'codex', model: 'changed-model' });
      expect(disk().wrapperCli).toBe(wrapperCli);
      const invalid = await save({ cliId: 'codex', wrapperCli: '"unclosed' });
      expect(invalid.status).toBe(400);
      expect(disk().wrapperCli).toBe(wrapperCli);
      const clear = await save({ cliId: 'codex', model: 'changed-model', wrapperCli: null });
      expect(clear.status).toBe(200);
      expect(disk()).not.toHaveProperty('wrapperCli');
      expect(getBot(appId).config.wrapperCli).toBeUndefined();
    });


    it('preserves a legacy path alongside the wrapper and clears both on explicit official selection', async () => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks', cliPathOverride: '/custom/codex' });
      const response = await save({ cliId: 'codex', model: 'new', replaceCliSelection: false });
      expect(await response.json()).toMatchObject({ wrapperCli: 'codex --profile withhooks', cliPathOverride: '/custom/codex' });
      const official = await save({ cliId: 'codex', replaceCliSelection: true });
      expect(await official.json()).toMatchObject({ wrapperCli: null, cliPathOverride: null, cliRuntime: null });
      expect(disk()).not.toHaveProperty('cliPathOverride');
    });

    it.each([
      [{ cliRuntime: { id: 'runtime', executable: process.execPath } }, 'runtime_wrapper_conflict'],
      [{ cliLaunchMode: 'forge-traex' }, 'wrapper_launch_mode_conflict'],
    ])('validates the final locked shape even if disk changed after loading: %j', async (extra, error) => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks' });
      // Simulate an EXTERNAL hand-edit of bots.json under the lock: botmux's own
      // rmwBotEntry can no longer persist a generation the loader rejects, but
      // the save path must still re-validate a disk shape changed out of band.
      const externallyEdited = JSON.parse(readFileSync(configPath, 'utf8')) as any[];
      Object.assign(externallyEdited[0]!, extra);
      writeFileSync(configPath, JSON.stringify(externallyEdited));
      const before = readFileSync(configPath, 'utf8');
      const response = await save({ cliId: 'codex', model: 'new' });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(getBot(appId).config.model).toBeUndefined();
    });

    it('rejects malformed replacement intent without clearing the wrapper', async () => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks' });
      const response = await save({ cliId: 'codex', replaceCliSelection: 'true' });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_replace_cli_selection' });
      expect(disk().wrapperCli).toBe('codex --profile withhooks');
    });

    it('does not hold the global config lock while a shell probe waits, and rejects changed input', async () => {
      const shell = join(dir, 'probe-shell');
      const started = join(dir, 'probe-started');
      const release = join(dir, 'probe-release');
      const launcher = join(dir, 'launcher');
      writeFileSync(launcher, '#!/bin/sh\nexit 0\n'); chmodSync(launcher, 0o755);
      writeFileSync(shell, `#!/bin/sh\ntouch '${started}'\nwhile [ ! -f '${release}' ]; do /bin/sleep 0.02; done\necho '${launcher}'\n`);
      chmodSync(shell, 0o755);
      await setup({ cliId: 'codex', wrapperCli: 'aiden x codex', env: { SHELL: shell, PATH: '/usr/bin:/bin' } });
      const pending = save({ cliId: 'aiden-x-codex', model: 'requested' });
      const deadline = Date.now() + 2_000;
      while (!existsSync(started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      expect(existsSync(started)).toBe(true);
      const begin = Date.now();
      await rmwBotEntry(appId, entry => { entry.env.PATH = '/changed/bin'; return { write: true, result: null }; });
      expect(Date.now() - begin).toBeLessThan(500);
      writeFileSync(release, 'release');
      const response = await pending;
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'agent_probe_changed' });
      expect(disk().env.PATH).toBe('/changed/bin');
      expect(disk()).not.toHaveProperty('model');
    });

    it('keeps runtime version probes outside the config lock and fences an env change', async () => {
      const executable = join(dir, 'custom-runtime');
      const started = join(dir, 'version-started');
      const release = join(dir, 'version-release');
      writeFileSync(executable, `#!/bin/sh\ntouch '${started}'\nwhile [ ! -f '${release}' ]; do /bin/sleep 0.02; done\necho 'runtime 1.2.3'\n`);
      chmodSync(executable, 0o755);
      await setup({ cliId: 'codex', env: { PATH: '/usr/bin:/bin' } });
      const pending = save({ cliId: 'codex', cliRuntime: { id: 'test', executable } });
      const deadline = Date.now() + 2_000;
      while (!existsSync(started) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      expect(existsSync(started)).toBe(true);
      const begin = Date.now();
      await rmwBotEntry(appId, entry => { entry.env.EXTRA = 'changed'; return { write: true, result: null }; });
      expect(Date.now() - begin).toBeLessThan(500);
      writeFileSync(release, 'release');
      const response = await pending;
      expect(response.status).toBe(409);
      expect(disk()).not.toHaveProperty('cliRuntime');
    });

    it('saves an unknown slow-shell runtime without attempting its version probe', async () => {
      const shell = join(dir, 'slow-runtime-shell');
      const executable = join(dir, 'rc-only-runtime');
      const marker = join(dir, 'runtime-executed');
      writeFileSync(executable, `#!/bin/sh\ntouch '${marker}'\necho 'runtime 1.2.3'\n`);
      chmodSync(executable, 0o755);
      writeFileSync(shell, `#!/bin/sh\n/bin/sleep 2\necho '${executable}'\n`);
      chmodSync(shell, 0o755);
      await setup({ cliId: 'codex', env: { SHELL: shell, PATH: '/usr/bin:/bin' } });
      const runtime = { id: 'test', executable: 'rc-only-runtime' };
      const response = await save({ cliId: 'codex', cliRuntime: runtime });
      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty('runtimeProbe');
      expect(disk().cliRuntime).toEqual(runtime);
      expect(existsSync(marker)).toBe(false);
    });

    it('rejects an unavailable absolute runtime without writing the configuration', async () => {
      await setup({ cliId: 'codex' });
      const before = readFileSync(configPath, 'utf8');
      const response = await save({ cliId: 'codex', cliRuntime: { id: 'test', executable: join(dir, 'missing-runtime') } });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'runtime_unavailable' });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    });

    it('saves an available runtime with its verified version', async () => {
      const executable = join(dir, 'available-runtime');
      writeFileSync(executable, '#!/bin/sh\necho "runtime 1.2.3"\n');
      chmodSync(executable, 0o755);
      await setup({ cliId: 'codex' });
      const runtime = { id: 'test', executable };
      const response = await save({ cliId: 'codex', cliRuntime: runtime });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ runtimeProbe: { version: '1.2.3' } });
      expect(disk().cliRuntime).toEqual(runtime);
    });

    it('finds an rc-only wrapper on save without executing the wrapper itself', async () => {
      const shell = join(dir, 'rc-shell');
      const launcher = join(dir, 'rc-only-wrapper');
      const executed = join(dir, 'wrapper-executed');
      writeFileSync(launcher, `#!/bin/sh\ntouch '${executed}'\n`); chmodSync(launcher, 0o755);
      writeFileSync(shell, `#!/bin/sh\necho '${launcher}'\n`); chmodSync(shell, 0o755);
      await setup({ cliId: 'codex', wrapperCli: 'aiden x codex', env: { SHELL: shell, PATH: '/usr/bin:/bin' } });
      const response = await save({ cliId: 'aiden-x-codex' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ agentAvailable: true, requiredCommand: 'aiden' });
      expect(existsSync(executed)).toBe(false);
    });

    it('checks the wrapper executable without running it or its hooks', async () => {
      const marker = join(dir, 'executed');
      const launcher = join(dir, 'launcher');
      writeFileSync(launcher, `#!/bin/sh\ntouch '${marker}'\n`);
      chmodSync(launcher, 0o755);
      await setup({ cliId: 'codex', wrapperCli: `${launcher} --profile withhooks` });
      const response = await save({ cliId: 'codex' });
      expect(await response.json()).toMatchObject({ ok: true, agentAvailable: true, requiredCommand: launcher });
      expect(existsSync(marker)).toBe(false);
      await rmwBotEntry(appId, entry => { entry.wrapperCli = '/missing/wrapper --profile test'; return { write: true, result: null }; });
      const missing = await save({ cliId: 'codex' });
      expect(missing.status).toBe(200);
      expect(await missing.json()).toMatchObject({ agentAvailable: false, requiredCommand: '/missing/wrapper', availabilityWarning: expect.any(String) });
    });

    it.each([
      [{ readIsolation: true }, 'wrapper_read_isolation_conflict'],
      [{ codexAuthSync: 'isolated' }, 'wrapper_isolated_auth_conflict'],
      [{ serviceTier: 'priority' }, 'service_tier_catalog_unavailable'],
    ])('rejects incompatible final wrapper configuration %j atomically', async (extra, error) => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks', ...extra });
      if ('serviceTier' in extra) vi.mocked(validateCodexServiceTier).mockResolvedValueOnce({ ok: false, error: 'catalog_unavailable' });
      const before = readFileSync(configPath, 'utf8');
      const memory = structuredClone(getBot(appId).config);
      const response = await save({ cliId: 'codex', model: 'changed' });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect(getBot(appId).config).toEqual(memory);
    });

    it('saves a wrapper on a sandboxed bot (the wrapper runs inside the sandbox)', async () => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks', sandbox: true });
      const response = await save({ cliId: 'codex', model: 'changed' });
      expect(response.status).toBe(200);
      expect(getBot(appId).config).toMatchObject({ wrapperCli: 'codex --profile withhooks', sandbox: true, model: 'changed' });
    });


    // Opt-in browser integration: real React controls and real HTTP IPC writer;
    // only unrelated catalog endpoints and the Dashboard proxy hop are stubbed.
    // 非文本断言：真实 style.css 只是交给浏览器渲染，断言的是控件交互与 IPC 写入结果。
    it.skipIf(process.env.BOTMUX_WRAPPER_BROWSER !== '1')('saves and explicitly replaces a wrapper through real browser controls', async () => {
      const { chromium } = await import('playwright');
      const { build } = await import('esbuild');
      const { createServer } = await import('node:http');
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks', model: 'gpt-6.1-sol' });
      const bundle = await build({
        stdin: { contents: `
          import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { BotAgentSection } from './src/dashboard/web/bot-defaults-page.tsx';
          const initial = ${JSON.stringify({ larkAppId: appId, cliId: 'codex', wrapperCli: 'codex --profile withhooks', model: 'gpt-6.1-sol' })};
          function App() {
            const [bot, setBot] = useState(initial);
            return <main style={{maxWidth:900,margin:'30px auto'}}>
              <BotAgentSection bot={bot} sessionFallback="codex"
                cliState={{options:[{id:'codex',label:'Codex'}],ttadkModelDefault:'',ttadkModelSuggestions:[]}}
                patchBot={(_, patch) => setBot(current => ({...current, ...patch}))} />
              <pre data-saved-launch>{JSON.stringify({cliId:bot.cliId,wrapperCli:bot.wrapperCli},null,2)}</pre>
            </main>;
          }
          createRoot(document.getElementById('root')).render(<App/>);
        `, resolveDir: process.cwd(), loader: 'tsx' },
        // This isolated control fixture never renders the plugin market.
        loader: { '.css': 'empty' },
        bundle: true, write: false, platform: 'browser', format: 'esm', minify: true,
      });
      const server = createServer((req, res) => {
        if (req.url === '/app.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(bundle.outputFiles[0]!.contents); }
        else if (req.url === '/style.css') { res.setHeader('Content-Type', 'text/css'); res.end(readFileSync('src/dashboard/web/style.css')); }
        else res.end('<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><div id="root"></div><script type="module" src="/app.js"></script>');
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
      try {
        browser = await chromium.launch({ executablePath: process.env.BOTMUX_TEST_BROWSER_EXECUTABLE || undefined, args: ['--no-sandbox'] });
        const page = await browser.newPage({ viewport: { width: 1120, height: 1000 } });
        const requests: Record<string, unknown>[] = [];
        await page.route('**/api/**', async route => {
          if (route.request().method() === 'PUT' && route.request().url().endsWith('/agent')) {
            const body = route.request().postDataJSON();
            requests.push(body);
            const response = await save(body);
            await route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() });
          } else await route.fulfill({ json: { models: [], profiles: [], source: 'static' } });
        });
        await page.goto(`http://127.0.0.1:${(server.address() as any).port}`);
        await page.locator('[data-action="save-agent"]').click();
        await page.locator('[data-agent-status]').filter({ hasText: '✓' }).waitFor();
        expect(requests[0]).not.toHaveProperty('replaceCliSelection');
        expect(disk().wrapperCli).toBe('codex --profile withhooks');
        expect(await page.locator('[data-codex-runtime]').count()).toBe(0);
        if (process.env.BOTMUX_WRAPPER_SCREENSHOT_DIR) {
          mkdirSync(process.env.BOTMUX_WRAPPER_SCREENSHOT_DIR, { recursive: true });
          await page.screenshot({ path: join(process.env.BOTMUX_WRAPPER_SCREENSHOT_DIR, 'wrapper-preserved.png'), fullPage: true });
        }
        await page.locator('#bd-menu-agentCliId .sect-sort-trigger').click();
        await page.locator('.sect-sort-pop:visible [role="option"][data-selected]').click();
        await page.locator('[data-codex-runtime]').waitFor();
        await page.locator('[data-action="save-agent"]').click();
        await page.locator('[data-saved-launch]').filter({ hasText: '"wrapperCli": null' }).waitFor();
        expect(requests[1]).toMatchObject({ cliId: 'codex', replaceCliSelection: true });
        expect(disk()).not.toHaveProperty('wrapperCli');
        expect(getBot(appId).config.wrapperCli).toBeUndefined();
        if (process.env.BOTMUX_WRAPPER_SCREENSHOT_DIR) {
          await page.screenshot({ path: join(process.env.BOTMUX_WRAPPER_SCREENSHOT_DIR, 'wrapper-replaced.png'), fullPage: true });
        }
      } finally {
        await browser?.close();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }, 60_000);

    it('preserves the RPC exclusion after a model-only save', async () => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks', codexRpcInput: true, backendType: 'tmux' });
      expect((await save({ cliId: 'codex', model: 'new' })).status).toBe(200);
      const init = { ...getBot(appId).config, prompt: 'test' } as any;
      expect(codexRpcEligible(init)).toBe(false);
      expect(codexRpcEligible({ ...init, wrapperCli: undefined })).toBe(true);
    });

    it('keeps matching live and restored sessions, and closes them only on an explicit same-key switch', async () => {
      await setup({ cliId: 'codex', wrapperCli: 'codex --profile withhooks' });
      const previousDataDir = config.session.dataDir;
      config.session.dataDir = join(dir, 'data');
      sessionStore.init(appId);
      const registry = new Map();
      const sessions = ['live', 'restored'].map(kind => {
        const session = sessionStore.createSession(`oc_${kind}`, `om_${kind}`, kind, 'group');
        Object.assign(session, { larkAppId: appId, cliId: 'codex', wrapperCli: 'codex --profile withhooks', agentFrozen: true });
        sessionStore.updateSession(session);
        registry.set(sessionKey(session.rootMessageId, appId), {
          session, worker: null, workerPort: null, workerToken: null,
          larkAppId: appId, chatId: session.chatId, chatType: 'group', scope: 'thread',
          spawnedAt: Date.now(), cliVersion: 'test', lastMessageAt: Date.now(), hasHistory: true,
        });
        return session;
      });
      workerPool.setActiveSessionsRegistry(registry);
      try {
        const unchanged = await save({ cliId: 'codex', model: 'new' });
        expect(await unchanged.json()).toMatchObject({ ok: true, closedMismatchedSessions: 0 });
        for (const session of sessions) expect(sessionStore.getSession(session.sessionId)?.status).toBe('active');
        const changed = await save({ cliId: 'codex', replaceCliSelection: true });
        expect(await changed.json()).toMatchObject({ ok: true, closedMismatchedSessions: 2 });
        for (const session of sessions) expect(sessionStore.getSession(session.sessionId)?.status).toBe('closed');
      } finally {
        workerPool.setActiveSessionsRegistry(new Map());
        config.session.dataDir = previousDataDir;
        sessionStore.init('test-app');
      }
    });
  });

  it('persists, reloads and clears Kimi K3 effort, rejecting unsupported levels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-kimi-effort-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-kimi-effort';
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'kimi', model: 'kimi-code/k3-256k' }]));
      loadBotConfigs().forEach(c => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const save = (reasoningEffort: string) => fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'kimi', model: 'kimi-code/k3-256k', reasoningEffort }),
      });
      const response = await save('max');
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ reasoningEffort: 'max' });
      expect(loadBotConfigs()[0]?.reasoningEffort).toBe('max');
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ reasoningEffort: 'max' });
      expect((await save('medium')).status).toBe(400);
      expect(loadBotConfigs()[0]?.reasoningEffort).toBe('max');
      expect((await save('')).status).toBe(200);
      expect(loadBotConfigs()[0]?.reasoningEffort).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists codex serviceTier, keeps explicit default, and clears it on unsupported CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-service-tier-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-codex-service-tier';
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex' }]));
      loadBotConfigs().forEach(c => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const save = (body: Record<string, unknown>) => fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      const saved = await save({ cliId: 'codex', model: '', serviceTier: 'priority' });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ ok: true, serviceTier: 'priority' });
      expect(loadBotConfigs()[0]?.serviceTier).toBe('priority');
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ serviceTier: 'priority' });

      const invalid = await save({ cliId: 'codex', model: '', serviceTier: 'fast' });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: 'invalid_service_tier' });
      expect(loadBotConfigs()[0]?.serviceTier).toBe('priority');

      const explicitDefault = await save({ cliId: 'codex', model: '', serviceTier: 'default' });
      expect(explicitDefault.status).toBe(200);
      expect(await explicitDefault.json()).toMatchObject({ serviceTier: 'default' });
      expect(loadBotConfigs()[0]?.serviceTier).toBe('default');

      const cleared = await save({ cliId: 'codex', model: '', serviceTier: null });
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ serviceTier: null });
      expect(loadBotConfigs()[0]?.serviceTier).toBeUndefined();

      const restored = await save({ cliId: 'codex', model: '', serviceTier: 'priority' });
      expect(restored.status).toBe(200);
      expect(await restored.json()).toMatchObject({ serviceTier: 'priority' });
      expect(loadBotConfigs()[0]?.serviceTier).toBe('priority');

      vi.mocked(validateCodexServiceTier).mockResolvedValueOnce({ ok: false, error: 'not_supported_by_model' });
      const unsupportedModel = await save({ cliId: 'codex', model: 'gpt-6-astra', serviceTier: 'priority' });
      expect(unsupportedModel.status).toBe(400);
      expect(await unsupportedModel.json()).toMatchObject({ error: 'service_tier_not_supported_by_model' });
      expect(loadBotConfigs()[0]?.serviceTier).toBe('priority');

      vi.mocked(validateCodexServiceTier).mockResolvedValueOnce({ ok: false, error: 'catalog_unavailable' });
      const changedModel = await save({ cliId: 'codex', model: 'gpt-6-astra' });
      expect(changedModel.status).toBe(400);
      expect(await changedModel.json()).toMatchObject({ error: 'service_tier_catalog_unavailable' });
      expect(loadBotConfigs()[0]?.serviceTier).toBe('priority');
      expect(loadBotConfigs()[0]?.model).toBeUndefined();

      const switched = await save({ cliId: 'claude-code', model: '' });
      expect(switched.status).toBe(200);
      expect(await switched.json()).toMatchObject({ serviceTier: null });
      expect(loadBotConfigs()[0]?.serviceTier).toBeUndefined();
      expect(await (await fetch(`${base}/api/bot-default-oncall`)).json()).toMatchObject({ serviceTier: null });
    } finally {
      if (previous === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects switching a sandboxed bot to Forge x TraeX', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-forge-sandbox-conflict-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-forge-sandbox-conflict-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'traex',
        sandbox: true,
      }], null, 2));
      loadBotConfigs().forEach((config: any) => registerBot(config));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'forge-x-traex', model: 'GPT-5.6-Sol' }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'launch_mode_sandbox_conflict' });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).toMatchObject({
        cliId: 'traex',
        sandbox: true,
      });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].cliLaunchMode).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['zero injection', { promptInjection: 'none' }, 'zero_prompt_unsupported'],
    ['reply forwarding', { replyDelivery: 'transcript' }, 'reply_delivery_unsupported'],
  ])('rejects a scratch CLI switch that would break %s without writing to disk', async (_name, preference, error) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-scratch-cli-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-scratch-cli-switch-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        ...preference,
        sandbox: 'scratch',
      }], null, 2));
      const before = readFileSync(configPath, 'utf8');
      loadBotConfigs().forEach((config: any) => registerBot(config));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'cursor' }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, error });
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects switching a read-isolated bot to Forge x TraeX instead of clearing readIsolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-forge-read-isolation-conflict-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-forge-read-isolation-conflict-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'traex',
        readIsolation: true,
      }], null, 2));
      loadBotConfigs().forEach((config: any) => registerBot(config));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'forge-x-traex', model: 'GPT-5.6-Sol' }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'launch_mode_sandbox_conflict' });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).toMatchObject({
        cliId: 'traex',
        readIsolation: true,
      });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].cliLaunchMode).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects enabling sandbox for an existing Forge x TraeX bot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-forge-enable-sandbox-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-forge-enable-sandbox-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'traex',
        cliLaunchMode: 'forge-traex',
      }], null, 2));
      loadBotConfigs().forEach((config: any) => registerBot(config));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-sandbox`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'launch_mode_sandbox_conflict' });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].sandbox).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves an invalid policy marker when an old client omits the field', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-native-subagent-invalid-preserve-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-native-subagent-invalid-preserve-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const malformedPolicy = { reasoningEffort: { mode: 'custom', value: 'impossible' } };
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'traex',
        nativeSubagentRuntime: malformedPolicy,
      }]));
      loadBotConfigs().forEach((config: any) => registerBot(config));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'GPT-5.5' }),
      });

      expect(response.status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].nativeSubagentRuntime).toEqual(malformedPolicy);
      expect(getBot(appId).config.nativeSubagentRuntime).toBeUndefined();
      expect(getBot(appId).nativeSubagentRuntimeState).toEqual({ status: 'invalid' });
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('projects and atomically replaces, preserves, clears, validates, and drops the Trae native-subagent policy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-native-subagent-agent-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-native-subagent-agent-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const initialPolicy = {
      model: { mode: 'custom', value: 'GPT-5.4' },
      reasoningEffort: { mode: 'custom', value: 'high' },
    };
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'traex',
        model: 'GPT-5.5',
        nativeSubagentRuntime: initialPolicy,
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.nativeSubagentRuntime).toEqual(initialPolicy);

      const replacement = {
        model: { mode: 'custom', value: ' GPT-5.6-Sol ' },
        reasoningEffort: { mode: 'custom', value: 'ultra' },
      };
      const replace = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'GPT-5.5', nativeSubagentRuntime: replacement }),
      });
      expect(replace.status).toBe(200);
      const canonical = {
        model: { mode: 'custom', value: 'GPT-5.6-Sol' },
        reasoningEffort: { mode: 'custom', value: 'ultra' },
      };
      expect(await replace.json()).toMatchObject({ nativeSubagentRuntime: canonical });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].nativeSubagentRuntime).toEqual(canonical);
      expect(getBot(appId).config.nativeSubagentRuntime).toEqual(canonical);
      expect(getBot(appId).nativeSubagentRuntimeState).toEqual({ status: 'valid', policy: canonical });

      const preserve = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'GPT-5.5' }),
      });
      expect(await preserve.json()).toMatchObject({ nativeSubagentRuntime: canonical });

      const invalid = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'traex', model: 'GPT-5.5',
          nativeSubagentRuntime: { model: { mode: 'custom', value: '' } },
        }),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: 'invalid_native_subagent_runtime' });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].nativeSubagentRuntime).toEqual(canonical);
      expect(getBot(appId).nativeSubagentRuntimeState).toEqual({ status: 'valid', policy: canonical });

      const incompatible = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'traex', model: 'GPT-5.5',
          nativeSubagentRuntime: {
            model: { mode: 'custom', value: 'DeepSeek-V4-Pro' },
            reasoningEffort: { mode: 'custom', value: 'ultra' },
          },
        }),
      });
      expect(incompatible.status).toBe(400);
      expect(await incompatible.json()).toMatchObject({ error: 'invalid_native_subagent_runtime' });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].nativeSubagentRuntime).toEqual(canonical);

      const empty = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'GPT-5.5', nativeSubagentRuntime: {} }),
      });
      expect(await empty.json()).toMatchObject({ nativeSubagentRuntime: null });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('nativeSubagentRuntime');
      expect(getBot(appId).nativeSubagentRuntimeState).toEqual({ status: 'absent' });

      const restore = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'GPT-5.5', nativeSubagentRuntime: initialPolicy }),
      });
      expect(restore.status).toBe(200);
      const clear = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'GPT-5.5', nativeSubagentRuntime: null }),
      });
      expect(await clear.json()).toMatchObject({ nativeSubagentRuntime: null });
      expect(getBot(appId).config.nativeSubagentRuntime).toBeUndefined();
      expect(getBot(appId).nativeSubagentRuntimeState).toEqual({ status: 'absent' });

      await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'GPT-5.5', nativeSubagentRuntime: initialPolicy }),
      });
      const switchAway = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'claude-code', model: '' }),
      });
      expect(await switchAway.json()).toMatchObject({ nativeSubagentRuntime: null });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('nativeSubagentRuntime');
      expect(getBot(appId).config.nativeSubagentRuntime).toBeUndefined();
      expect(getBot(appId).nativeSubagentRuntimeState).toEqual({ status: 'absent' });
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores a malformed native-subagent policy and deletes the stale policy when switching away from TraeX', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-native-subagent-switch-away-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-native-subagent-switch-away-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'traex',
        nativeSubagentRuntime: { model: { mode: 'inherit' } },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'claude-code',
          model: '',
          nativeSubagentRuntime: { model: { mode: 'custom', value: '' } },
        }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ nativeSubagentRuntime: null });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('nativeSubagentRuntime');
      expect(getBot(appId).config.nativeSubagentRuntime).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updates cli selection and model through bots.json and live config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'traex',
        model: 'old-model',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const invalid = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: 'gpt-5.4', reasoningEffort: 'ultra' }),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: 'reasoning_effort_not_supported_by_model' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'ttadk-x-codex', model: 'kimi-k2.5', reasoningEffort: 'xhigh' }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        cliId: 'codex',
        wrapperCli: 'ttadk codex',
        model: 'kimi-k2.5',
        reasoningEffort: 'xhigh',
        selectionKey: 'ttadk-x-codex',
      });
      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored).toMatchObject({
        cliId: 'codex',
        wrapperCli: 'ttadk codex',
        model: 'kimi-k2.5',
        reasoningEffort: 'xhigh',
      });

      const sol = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'ttadk-x-codex', model: 'gpt-5.6-sol', reasoningEffort: 'ultra' }),
      });
      expect(sol.status).toBe(200);

      // Simulate a stale in-memory snapshot while the locked bots.json entry
      // already contains the newer ultra value. Validation must use the entry
      // read inside rmwBotEntry, not this stale live config.
      getBot(appId).config.reasoningEffort = 'xhigh';

      const omittedEffort = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'ttadk-x-codex', model: 'gpt-5.4' }),
      });
      expect(omittedEffort.status).toBe(400);
      expect(await omittedEffort.json()).toMatchObject({ error: 'reasoning_effort_not_supported_by_model' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({
        model: 'gpt-5.6-sol',
        reasoningEffort: 'ultra',
      });
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists TraeX reasoning effort and validates it against TraeX levels', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-traex-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-traex-agent-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'traex',
        model: 'DeepSeek-V4-Pro',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const ok = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'DeepSeek-V4-Pro', reasoningEffort: 'medium' }),
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({
        ok: true,
        cliId: 'traex',
        model: 'DeepSeek-V4-Pro',
        reasoningEffort: 'medium',
        selectionKey: 'traex',
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({
        cliId: 'traex',
        model: 'DeepSeek-V4-Pro',
        reasoningEffort: 'medium',
      });

      const maxVariant = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'traex',
          model: 'DeepSeek-V4-Pro',
          reasoningEffort: 'medium',
          modelBackendVariant: 'max',
        }),
      });
      expect(maxVariant.status).toBe(200);
      expect(await maxVariant.json()).toMatchObject({ modelBackendVariant: 'max' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ modelBackendVariant: 'max' });

      const invalidVariant = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'traex',
          model: 'DeepSeek-V4-Pro',
          reasoningEffort: 'medium',
          modelBackendVariant: 'turbo',
        }),
      });
      expect(invalidVariant.status).toBe(400);
      expect(await invalidVariant.json()).toMatchObject({ error: 'invalid_model_backend_variant' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ modelBackendVariant: 'max' });

      const clearVariant = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'traex',
          model: 'DeepSeek-V4-Pro',
          reasoningEffort: 'medium',
          modelBackendVariant: '',
        }),
      });
      expect(clearVariant.status).toBe(200);
      expect(await clearVariant.json()).toMatchObject({ modelBackendVariant: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].modelBackendVariant).toBeUndefined();

      const unsupported = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'DeepSeek-V4-Pro', reasoningEffort: 'max' }),
      });
      expect(unsupported.status).toBe(400);
      expect(await unsupported.json()).toMatchObject({ error: 'reasoning_effort_not_supported_by_model' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({
        model: 'DeepSeek-V4-Pro',
        reasoningEffort: 'medium',
      });

      await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'traex',
          model: 'DeepSeek-V4-Pro',
          reasoningEffort: 'medium',
          modelBackendVariant: 'standard',
        }),
      });
      const switched = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: 'gpt-5.4', reasoningEffort: 'high' }),
      });
      expect(switched.status).toBe(200);
      expect(await switched.json()).toMatchObject({ cliId: 'codex', modelBackendVariant: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].modelBackendVariant).toBeUndefined();

      const nonTraexPayload = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'codex',
          model: 'gpt-5.4',
          reasoningEffort: 'high',
          modelBackendVariant: 'stale-legacy-value',
        }),
      });
      expect(nonTraexPayload.status).toBe(200);
      expect(await nonTraexPayload.json()).toMatchObject({ cliId: 'codex', modelBackendVariant: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].modelBackendVariant).toBeUndefined();

      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        model: 'gpt-5.4',
        reasoningEffort: 'high',
        modelBackendVariant: 'max',
      }], null, 2));
      const migrated = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'traex', model: 'DeepSeek-V4-Pro', reasoningEffort: 'medium' }),
      });
      expect(migrated.status).toBe(200);
      expect(await migrated.json()).toMatchObject({ cliId: 'traex', modelBackendVariant: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].modelBackendVariant).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists Remote Runner model variant and reasoning effort for provider start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-remote-runner-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-remote-runner-agent-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'remote-runner',
        backendType: 'remote-runner',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          cliId: 'remote-runner',
          model: 'GPT-5.6-Sol',
          modelBackendVariant: 'max',
          reasoningEffort: 'xhigh',
        }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        cliId: 'remote-runner',
        model: 'GPT-5.6-Sol',
        modelBackendVariant: 'max',
        reasoningEffort: 'xhigh',
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({
        cliId: 'remote-runner',
        backendType: 'remote-runner',
        model: 'GPT-5.6-Sol',
        modelBackendVariant: 'max',
        reasoningEffort: 'xhigh',
      });
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['dsh', 'minimax'])('persists, validates and clears the %s turn timeout through bots.json', async cliId => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-tt-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-tt-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId,
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-agent`;

      // Reject non-positive / non-integer values.
      const bad = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId, model: '', turnTimeoutMs: 0 }),
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ error: 'invalid_turn_timeout_ms' });

      // Reject values above the arm-able bound (would overflow Node setTimeout).
      const over = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId, model: '', turnTimeoutMs: 2_147_483_648 }),
      });
      expect(over.status).toBe(400);
      expect(await over.json()).toMatchObject({ error: 'invalid_turn_timeout_ms' });

      // A legal non-whole-minute value is accepted and stored verbatim.
      const oddMs = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId, model: '', turnTimeoutMs: 90_001 }),
      });
      expect(oddMs.status).toBe(200);
      expect(await oddMs.json()).toMatchObject({ ok: true, turnTimeoutMs: 90_001 });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ turnTimeoutMs: 90_001 });

      // Set a valid timeout → stored on the bot + echoed back.
      const set = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId, model: '', turnTimeoutMs: 1_800_000 }),
      });
      expect(set.status).toBe(200);
      expect(await set.json()).toMatchObject({ ok: true, cliId, turnTimeoutMs: 1_800_000 });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ turnTimeoutMs: 1_800_000 });
      expect(getBot(appId).config.turnTimeoutMs).toBe(1_800_000);

      // Unrelated saves must preserve a configured budget, including exact ms.
      const preserved = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId, model: '' }),
      });
      expect(await preserved.json()).toMatchObject({ turnTimeoutMs: 1_800_000 });
      expect(loadBotConfigs().find((c: any) => c.larkAppId === appId)?.turnTimeoutMs).toBe(1_800_000);

      // Empty string clears it (revert to runner default).
      const cleared = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId, model: '', turnTimeoutMs: '' }),
      });
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ ok: true, turnTimeoutMs: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].turnTimeoutMs).toBeUndefined();
      expect(getBot(appId).config.turnTimeoutMs).toBeUndefined();

      // Set it again, then switch to an unsupported CLI → drops the field.
      await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId, model: '', turnTimeoutMs: 900_000 }),
      });
      const switched = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'claude-code', model: '' }),
      });
      expect(switched.status).toBe(200);
      expect(await switched.json()).toMatchObject({ cliId: 'claude-code', turnTimeoutMs: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].turnTimeoutMs).toBeUndefined();
      expect(getBot(appId).config.turnTimeoutMs).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists, validates and clears the dsh runtime variant through bots.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-dshrt-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-dshrt-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'dsh',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-agent`;

      // Reject unknown runtime values.
      const bad = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshRuntime: 'bogus' }),
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toMatchObject({ error: 'invalid_dsh_runtime' });

      // Set tui → stored on the dsh bot + echoed back.
      const setTui = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshRuntime: 'tui' }),
      });
      expect(setTui.status).toBe(200);
      expect(await setTui.json()).toMatchObject({ ok: true, cliId: 'dsh', dshRuntime: 'tui' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({ dshRuntime: 'tui' });
      expect(getBot(appId).config.dshRuntime).toBe('tui');

      // Switch back to official.
      const setOfficial = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshRuntime: 'official' }),
      });
      expect(setOfficial.status).toBe(200);
      expect(await setOfficial.json()).toMatchObject({ ok: true, dshRuntime: 'official' });
      expect(getBot(appId).config.dshRuntime).toBe('official');

      // Empty string clears it (revert to default = official).
      const cleared = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshRuntime: '' }),
      });
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ ok: true, dshRuntime: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].dshRuntime).toBeUndefined();

      // Set tui, then switch away from dsh → non-dsh CLI drops the field.
      await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshRuntime: 'tui' }),
      });
      const switched = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'claude-code', model: '' }),
      });
      expect(switched.status).toBe(200);
      expect(await switched.json()).toMatchObject({ cliId: 'claude-code', dshRuntime: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].dshRuntime).toBeUndefined();
      expect(getBot(appId).config.dshRuntime).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists, validates, cold-reads and clears dshProfile through bots.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-dsh-profile-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-dsh-profile-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'dsh',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-agent`;

      const invalid = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshProfile: '../outside' }),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: 'invalid_dsh_profile' });

      const saved = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshProfile: '  custom-profile_1  ' }),
      });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ ok: true, dshProfile: 'custom-profile_1' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].dshProfile).toBe('custom-profile_1');
      expect(getBot(appId).config.dshProfile).toBe('custom-profile_1');
      expect(botRegistry.loadBotConfigAtIndex(0).dshProfile).toBe('custom-profile_1');

      // Old clients omit the field; retain the configured profile on dsh.
      const preserved = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '' }),
      });
      expect(preserved.status).toBe(200);
      expect(await preserved.json()).toMatchObject({ dshProfile: 'custom-profile_1' });

      const cleared = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshProfile: '   ' }),
      });
      expect(cleared.status).toBe(200);
      expect(await cleared.json()).toMatchObject({ dshProfile: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].dshProfile).toBeUndefined();
      expect(getBot(appId).config.dshProfile).toBeUndefined();

      await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'dsh', model: '', dshProfile: 'custom' }),
      });
      const switched = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'claude-code', model: '' }),
      });
      expect(switched.status).toBe(200);
      expect(await switched.json()).toMatchObject({ dshProfile: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].dshProfile).toBeUndefined();
      expect(getBot(appId).config.dshProfile).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an unsettled Codex App session before config/readIsolation mutation or close', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-pending-ipc-'));
    const dataDir = join(dir, 'data');
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-pending-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = config.session.dataDir;
    try {
      process.env.BOTS_CONFIG = configPath;
      config.session.dataDir = dataDir;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex-app',
        model: 'old-model',
        readIsolation: true,
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      sessionStore.init(appId);
      const session = sessionStore.createSession('oc_pending', 'om_pending', 'Pending', 'group');
      session.larkAppId = appId;
      session.cliId = 'codex-app';
      session.codexAppDispatchLedger = [{
        dispatchId: 'dispatch-pending', turnId: 'turn-pending',
        state: 'prepared', content: 'prompt', deliverySink: 'lark',
      }];
      sessionStore.updateSession(session);
      const send = vi.fn();
      const registry = new Map([[sessionKey(session.rootMessageId, appId), {
        session,
        worker: { killed: false, send },
        workerPort: 1,
        workerToken: 'token',
        larkAppId: appId,
        chatId: session.chatId,
        chatType: 'group',
        scope: 'thread',
        spawnedAt: Date.now(),
        cliVersion: 'test',
        lastMessageAt: Date.now(),
        hasHistory: true,
      } as any]]);
      workerPool.setActiveSessionsRegistry(registry);
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const beforeFile = readFileSync(configPath, 'utf8');
      const beforeLive = structuredClone(getBot(appId).config);
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'ttadk-x-codex', model: 'new-model' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        ok: false,
        error: 'codex_app_dispatch_pending',
        blockingSessions: [{
          sessionId: session.sessionId,
          cliId: 'codex-app',
          title: 'Pending',
          reasons: ['codex_app_dispatch'],
        }],
      });
      expect(readFileSync(configPath, 'utf8')).toBe(beforeFile);
      expect(getBot(appId).config).toEqual(beforeLive);
      expect(sessionStore.getSession(session.sessionId)).toMatchObject({
        status: 'active',
        codexAppDispatchLedger: [{ dispatchId: 'dispatch-pending' }],
      });
      expect(registry.has(sessionKey(session.rootMessageId, appId))).toBe(true);
      expect(send).not.toHaveBeenCalled();
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      config.session.dataDir = prevDataDir;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports non-Codex pending work with a backend-neutral error and actionable sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-generic-pending-ipc-'));
    const dataDir = join(dir, 'data');
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-generic-pending-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = config.session.dataDir;
    try {
      process.env.BOTS_CONFIG = configPath;
      config.session.dataDir = dataDir;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'traex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      sessionStore.init(appId);
      const session = sessionStore.createSession(
        'oc_generic_pending',
        'om_generic_pending',
        'Generic pending',
        'group',
      );
      session.larkAppId = appId;
      session.cliId = 'traex';
      session.queued = true;
      session.pendingRepoSetup = { mode: 'picker', prompt: 'OPENING_N' };
      sessionStore.updateSession(session);
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: '' }),
      });

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        ok: false,
        error: 'session_mutation_pending',
        blockingSessions: [{
          sessionId: session.sessionId,
          cliId: 'traex',
          title: 'Generic pending',
          reasons: ['queued_todo', 'repository_setup'],
        }],
      });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].cliId).toBe('traex');
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      config.session.dataDir = prevDataDir;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the hot-switch mismatch close after a settled Codex App ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-settled-ipc-'));
    const dataDir = join(dir, 'data');
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-settled-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = config.session.dataDir;
    try {
      process.env.BOTS_CONFIG = configPath;
      config.session.dataDir = dataDir;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex-app',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      sessionStore.init(appId);
      const session = sessionStore.createSession('oc_settled', 'om_settled', 'Settled', 'group');
      session.larkAppId = appId;
      session.cliId = 'codex-app';
      session.codexAppDispatchLedger = [];
      sessionStore.updateSession(session);
      const registry = new Map([[sessionKey(session.rootMessageId, appId), {
        session, worker: null, workerPort: null, workerToken: null,
        larkAppId: appId, chatId: session.chatId, chatType: 'group', scope: 'thread',
        spawnedAt: Date.now(), cliVersion: 'test', lastMessageAt: Date.now(),
        hasHistory: true,
      } as any]]);
      workerPool.setActiveSessionsRegistry(registry);
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: '' }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, closedMismatchedSessions: 1 });
      expect(sessionStore.getSession(session.sessionId)?.status).toBe('closed');
      expect(registry.has(sessionKey(session.rootMessageId, appId))).toBe(false);
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      config.session.dataDir = prevDataDir;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists a validated Codex-compatible runtime and reports its own version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-runtime-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-runtime-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const cliRuntime = {
        id: 'vendor-codex',
        displayName: 'Vendor Codex',
        executable: process.execPath,
        update: { provider: 'self' },
      };
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: 'custom-model', cliRuntime }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        cliId: 'codex',
        cliRuntime,
        runtimeProbe: { updateProvider: 'self' },
      });
      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored).toMatchObject({ cliId: 'codex', cliRuntime });
      expect(stored.cliPathOverride).toBe(cliRuntime.executable);
      expect(getBot(appId).config).toMatchObject({
        cliRuntime,
        // Parsed/live config keeps the executable shadow for existing adapters.
        cliPathOverride: process.execPath,
      });
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves a runtime for old same-selection clients and clears it only when explicit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-runtime-compat-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-runtime-compat-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const cliRuntime = {
      id: 'vendor-codex',
      displayName: 'Vendor Codex',
      executable: process.execPath,
      update: { provider: 'none' },
    };
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        cliRuntime,
        cliPathOverride: cliRuntime.executable,
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-agent`;

      const oldClientSave = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: 'new-model' }),
      });
      expect(oldClientSave.status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({
        cliRuntime,
        cliPathOverride: cliRuntime.executable,
      });

      const explicitOfficial = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: 'new-model', cliRuntime: null }),
      });
      expect(explicitOfficial.status).toBe(200);
      expect(await explicitOfficial.json()).toMatchObject({ cliRuntime: null });
      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored).not.toHaveProperty('cliRuntime');
      expect(stored).not.toHaveProperty('cliPathOverride');
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns and preserves a legacy CLI path when a model-only client omits cliRuntime', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-runtime-legacy-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-runtime-legacy-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        cliPathOverride: process.execPath,
        model: 'old-model',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial).toMatchObject({
        cliId: 'codex',
        cliRuntime: null,
        cliPathOverride: process.execPath,
      });

      const modelSave = await fetch(`${base}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: 'new-model' }),
      });
      expect(modelSave.status).toBe(200);
      expect(await modelSave.json()).toMatchObject({
        cliRuntime: null,
        cliPathOverride: process.execPath,
        model: 'new-model',
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).toMatchObject({
        cliPathOverride: process.execPath,
        model: 'new-model',
      });
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a custom runtime for non-Codex or wrapper selections', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-runtime-reject-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-runtime-reject-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const cliRuntime = { id: 'vendor-codex', executable: process.execPath };
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-agent`;

      const nonCodex = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'claude-code', cliRuntime }),
      });
      expect(nonCodex.status).toBe(400);
      expect(await nonCodex.json()).toMatchObject({ error: 'runtime_requires_codex' });

      const wrapper = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'ttadk-x-codex', cliRuntime }),
      });
      expect(wrapper.status).toBe(400);
      expect(await wrapper.json()).toMatchObject({ error: 'runtime_wrapper_conflict' });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0]).not.toHaveProperty('cliRuntime');
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-riff config safety (finding H)', () => {
  async function withRiffBot(fn: (base: string, configPath: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-riff-cfg-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-riff-cfg-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'riff',
        backendType: 'riff',
        riff: {
          baseUrl: 'https://riff-old.example',
          agent: 'aiden',
          templateId: 'tpl-1',
          jwt: 'SECRET-JWT',
          env: { API_KEY: 'SECRET-ENV' },
          logLevel: 'verbose',
          // sandboxCluster 现在可编辑；旧 dashboard 保存省略时仍须兼容保留。
          sandboxCluster: 'boe',
          // 已移出 UI 的字段：UI 保存省略时旧值必须原样保留。
          injectStatusLines: false,
        },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      await fn(`http://127.0.0.1:${handle.port}`, configPath);
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('preserves hidden fields and an old-client sandbox selection on save, then redacts the response', async () => {
    await withRiffBot(async (base, configPath) => {
      const res = await fetch(`${base}/api/bot-riff`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ riff: JSON.stringify({ baseUrl: 'https://riff-new.example', reasoningEffort: 'high' }) }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      // 响应绝不携带明文 secret
      expect(String(body.riff)).not.toContain('SECRET-JWT');
      expect(String(body.riff)).not.toContain('SECRET-ENV');
      // 落盘：UI 字段更新、隐藏字段原样保留
      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0].riff;
      expect(stored).toMatchObject({
        baseUrl: 'https://riff-new.example',
        reasoningEffort: 'high',
        // 旧 dashboard 未回写 agent 时兼容保留原值。
        agent: 'aiden',
        templateId: 'tpl-1',
        jwt: 'SECRET-JWT',
        env: { API_KEY: 'SECRET-ENV' },
        logLevel: 'verbose',
        // 旧 dashboard 未回写 sandboxCluster 时兼容保留原选择。
        sandboxCluster: 'boe',
        // UI 已不回写 injectStatusLines——存量值按隐藏字段保留。
        injectStatusLines: false,
      });
    });
  });

  it('updates agent (codex/claude) and rejects unsupported values', async () => {
    await withRiffBot(async (base, configPath) => {
      const toClaude = await fetch(`${base}/api/bot-riff`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ riff: JSON.stringify({ baseUrl: 'https://riff-new.example', agent: 'claude' }) }),
      });
      expect(toClaude.status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].riff.agent).toBe('claude');

      const toCodex = await fetch(`${base}/api/bot-riff`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ riff: JSON.stringify({ baseUrl: 'https://riff-new.example', agent: 'codex' }) }),
      });
      expect(toCodex.status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].riff.agent).toBe('codex');

      for (const bad of ['aiden', 'bogus', '']) {
        const invalid = await fetch(`${base}/api/bot-riff`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ riff: JSON.stringify({ baseUrl: 'https://riff-new.example', agent: bad }) }),
        });
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toMatchObject({ ok: false, error: 'invalid_agent' });
      }
    });
  });

  it('updates sandboxCluster and rejects unsupported values', async () => {
    await withRiffBot(async (base, configPath) => {
      const update = await fetch(`${base}/api/bot-riff`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ riff: JSON.stringify({ baseUrl: 'https://riff-new.example', sandboxCluster: 'cn' }) }),
      });
      expect(update.status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].riff.sandboxCluster).toBe('cn');

      const invalid = await fetch(`${base}/api/bot-riff`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ riff: JSON.stringify({ baseUrl: 'https://riff-new.example', sandboxCluster: 'sg' }) }),
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ ok: false, error: 'invalid_sandbox_cluster' });
    });
  });

  it('rejects a save without a valid http(s) baseUrl', async () => {
    await withRiffBot(async (base) => {
      const res = await fetch(`${base}/api/bot-riff`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ riff: JSON.stringify({ agent: 'codex' }) }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ ok: false, error: 'invalid_base_url' });
    });
  });

  it('bot-defaults response never contains riff jwt/env', async () => {
    await withRiffBot(async (base) => {
      const res = await fetch(`${base}/api/bot-default-oncall`);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain('SECRET-JWT');
      expect(text).not.toContain('SECRET-ENV');
    });
  });
});

describe('PUT /api/bot-agent riff backend pairing', () => {
  it('reports a mismatch close that left a REMOTE session behind', async () => {
    // mojo / riff sessions live off-box: the local row can close while the remote
    // one survives. Flattening that into "closed N" loses the only handle an
    // operator has for cleanup, so the route must forward residual/failed too.
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-residual-'));
    const dataDir = join(dir, 'data');
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-residual';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevDataDir = config.session.dataDir;
    try {
      process.env.BOTS_CONFIG = configPath;
      config.session.dataDir = dataDir;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      sessionStore.init(appId);

      // A live session frozen on the old agent, so the sweep has something to do.
      const session = sessionStore.createSession('oc_res', 'om_res', 'residual', 'group');
      session.larkAppId = appId;
      session.cliId = 'claude-code';
      session.agentFrozen = true;
      sessionStore.updateSession(session);
      workerPool.setActiveSessionsRegistry(new Map([[sessionKey(session.rootMessageId, appId), {
        session, worker: null, workerPort: null, workerToken: null,
        larkAppId: appId, chatId: session.chatId, chatType: 'group', scope: 'thread',
        spawnedAt: Date.now(), cliVersion: 'test', lastMessageAt: Date.now(),
        hasHistory: true,
      } as any]]));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: '' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();

      // All three counters must be present — not just the closed count.
      expect(body).toMatchObject({ closedMismatchedSessions: 1 });
      expect(body, 'residual must be reported alongside the count')
        .toHaveProperty('closedMismatchedResidual');
      expect(body, 'a refused close must be reportable too')
        .toHaveProperty('closedMismatchedFailed');
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      sessionStore.init('test-app');
      config.session.dataDir = prevDataDir;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-pairs backendType=mojo when switching TO mojo', async () => {
    // The pairing must be driven by "is this a remote CLI", not by a hardcoded
    // 'riff'. mojo runs off-box and its resolvedBin is the empty string, so a bot
    // left on the default pty backend cannot spawn at all.
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-mojo-pair-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-mojo-pair';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'mojo', model: '' }),
      });
      expect(res.status).toBe(200);

      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored.cliId).toBe('mojo');
      expect(stored.backendType, 'mojo must be paired with the mojo backend').toBe('mojo');
      const { getBot } = await import('../src/bot-registry.js');
      expect(getBot(appId).config.backendType).toBe('mojo');
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears the auto-paired backendType=mojo when switching back to a local CLI', async () => {
    // Symmetric to the riff case: the clear branch must also test "is remote",
    // otherwise a mojo-paired bot keeps backendType=mojo after moving to codex and
    // every turn is dispatched as a remote mojo turn.
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-mojo-unpair-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-mojo-unpair';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'mojo',
        backendType: 'mojo',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: '' }),
      });
      expect(res.status).toBe(200);

      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored.cliId).toBe('codex');
      expect(stored.backendType, 'the remote pairing must be cleared').toBeUndefined();
      const { getBot } = await import('../src/bot-registry.js');
      expect(getBot(appId).config.backendType).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clears the auto-paired backendType=riff when switching back to a non-riff CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-riff-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-riff-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'riff',
        backendType: 'riff',
        riff: { baseUrl: 'https://riff.example' },
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: '' }),
      });
      expect(res.status).toBe(200);

      // riff→codex：自动配对的 backendType 必须清掉，否则 Codex adapter 会跑在
      // RiffBackend 上（PTY 分块输入被当成一串 riff 任务）。
      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored.cliId).toBe('codex');
      expect(stored.backendType).toBeUndefined();
      const { getBot } = await import('../src/bot-registry.js');
      expect(getBot(appId).config.backendType).toBeUndefined();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns freshly resolved sandbox fields after switching from a remote to a local CLI', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-sandbox-refresh-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-sandbox-refresh';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    const prevSandbox = process.env.BOTMUX_SANDBOX;
    try {
      process.env.BOTS_CONFIG = configPath;
      process.env.BOTMUX_SANDBOX = 'scratch';
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'riff',
        backendType: 'riff',
        riff: { baseUrl: 'https://riff.example' },
        sandbox: true,
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const before = await (await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`)).json();
      expect(before).toMatchObject({
        localSandboxApplies: false, effectiveSandboxMode: 'off', sandboxEnvForce: 'scratch',
      });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: '' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        cliId: 'codex',
        localSandboxApplies: true, effectiveSandboxMode: 'scratch', sandboxEnvForce: 'scratch',
      });
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      if (prevSandbox === undefined) delete process.env.BOTMUX_SANDBOX;
      else process.env.BOTMUX_SANDBOX = prevSandbox;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a manual non-riff backend override when switching CLIs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-agent-tmux-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-agent-tmux-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
        backendType: 'tmux',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await fetch(`http://127.0.0.1:${handle.port}/api/bot-agent`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cliId: 'codex', model: '' }),
      });
      expect(res.status).toBe(200);
      const stored = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
      expect(stored.backendType).toBe('tmux');
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-rename', () => {
  async function withRenameServer(fn: (base: string, configPath: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-rename-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-rename-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      await fn(`http://127.0.0.1:${handle.port}`, configPath);
    } finally {
      setBotRenamer(null);
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('renames via the wired Open Platform renamer (mode=feishu, no displayName written)', async () => {
    await withRenameServer(async (base, configPath) => {
      const seen: string[] = [];
      setBotRenamer(async (name) => { seen.push(name); return { ok: true, name }; });

      const res = await fetch(`${base}/api/bot-rename`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '  新名字  ' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, mode: 'feishu' });
      expect(seen).toEqual(['新名字']); // trimmed before hitting the renamer
      // Feishu rename succeeded → no local alias persisted by the route.
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].displayName).toBeUndefined();
    });
  });

  it('falls back to the local displayName with a warning when the renamer fails', async () => {
    await withRenameServer(async (base, configPath) => {
      setBotRenamer(async () => ({ ok: false, reason: 'no_session', message: 'run botmux setup' }));

      const res = await fetch(`${base}/api/bot-rename`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '小助手' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        mode: 'local',
        warning: 'no_session',
        message: 'run botmux setup',
      });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].displayName).toBe('小助手');

      // The local alias surfaces on the bot-defaults GET.
      const get = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(get).toMatchObject({ displayName: '小助手' });
    });
  });

  it.each([null, 'Existing alias'])('preserves remote success and reports local sync failure with alias %j', async displayName => {
    await withRenameServer(async (base, configPath) => {
      const before = readFileSync(configPath, 'utf8');
      const localSyncError = 'Remote rename succeeded; local configuration still needs repair.';
      setBotRenamer(async name => ({ ok: true, name, displayName, localSyncError }));

      const response = await fetch(`${base}/api/bot-rename`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'New name' }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        mode: 'feishu',
        botName: displayName || 'New name',
        larkBotName: 'New name',
        displayName,
        localSyncError,
      });
      // The remote publish already succeeded. Never execute the local-only
      // fallback, which would overwrite the alias and claim the remote failed.
      expect(readFileSync(configPath, 'utf8')).toBe(before);
    });
  });

  it('rejects empty and over-long names without calling the renamer', async () => {
    await withRenameServer(async (base, configPath) => {
      let called = 0;
      setBotRenamer(async (name) => { called++; return { ok: true, name }; });

      const empty = await fetch(`${base}/api/bot-rename`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '   ' }),
      });
      expect(empty.status).toBe(400);
      expect(await empty.json()).toMatchObject({ ok: false, error: 'name_required' });

      const long = await fetch(`${base}/api/bot-rename`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'x'.repeat(65) }),
      });
      expect(long.status).toBe(400);
      expect(await long.json()).toMatchObject({ ok: false, error: 'too_long' });

      expect(called).toBe(0);
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].displayName).toBeUndefined();
    });
  });
});

describe('PUT /api/bot-avatar', () => {
  async function withAvatarServer(fn: (base: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-avatar-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-avatar-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      await fn(`http://127.0.0.1:${handle.port}`);
    } finally {
      setBotAvatarChanger(null);
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('decodes the (data-URL) base64 body and returns the changer outcome', async () => {
    await withAvatarServer(async (base) => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
      const seen: Buffer[] = [];
      setBotAvatarChanger(async (image) => {
        seen.push(image);
        return { ok: true, avatarUrl: 'https://cdn.example/new-avatar', versionId: 'v-9' };
      });

      const res = await fetch(`${base}/api/bot-avatar`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageBase64: `data:image/png;base64,${png.toString('base64')}` }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, avatarUrl: 'https://cdn.example/new-avatar', versionId: 'v-9' });
      expect(seen).toHaveLength(1);
      expect(seen[0].equals(png)).toBe(true); // data URL 前缀被剥掉、按 base64 解码
    });
  });

  it('maps changer failures to 502 (feishu-side) / 400 (invalid_image) with the structured reason', async () => {
    await withAvatarServer(async (base) => {
      setBotAvatarChanger(async () => ({ ok: false, reason: 'no_session', message: 'run botmux setup' }));
      const feishuFail = await fetch(`${base}/api/bot-avatar`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageBase64: Buffer.from('x').toString('base64') }),
      });
      expect(feishuFail.status).toBe(502);
      expect(await feishuFail.json()).toMatchObject({ ok: false, error: 'no_session', message: 'run botmux setup' });

      setBotAvatarChanger(async () => ({ ok: false, reason: 'invalid_image', message: 'not a png' }));
      const badImage = await fetch(`${base}/api/bot-avatar`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageBase64: Buffer.from('x').toString('base64') }),
      });
      expect(badImage.status).toBe(400);
      expect(await badImage.json()).toMatchObject({ ok: false, error: 'invalid_image' });
    });
  });

  it('rejects missing/oversized payloads without calling the changer, and 501s when unwired', async () => {
    await withAvatarServer(async (base) => {
      let called = 0;
      setBotAvatarChanger(async () => { called++; return { ok: true, avatarUrl: 'u' }; });

      const missing = await fetch(`${base}/api/bot-avatar`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(missing.status).toBe(400);
      expect(await missing.json()).toMatchObject({ ok: false, error: 'image_required' });

      // JSON 顶层为 null：属性访问前必须收窄，返回 400 而不是 500。
      const nullBody = await fetch(`${base}/api/bot-avatar`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: 'null',
      });
      expect(nullBody.status).toBe(400);
      expect(await nullBody.json()).toMatchObject({ ok: false, error: 'image_required' });

      const huge = await fetch(`${base}/api/bot-avatar`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageBase64: 'A'.repeat(3_000_001) }),
      });
      expect(huge.status).toBe(413);
      expect(await huge.json()).toMatchObject({ ok: false, error: 'image_too_large' });

      expect(called).toBe(0);

      setBotAvatarChanger(null);
      const unwired = await fetch(`${base}/api/bot-avatar`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ imageBase64: Buffer.from('x').toString('base64') }),
      });
      expect(unwired.status).toBe(501);
      expect(await unwired.json()).toMatchObject({ ok: false, error: 'avatar_not_wired' });
    });
  });
});

describe('GET/PUT /api/bot-description', () => {
  async function withDescriptionServer(fn: (base: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-description-ipc-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-description-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'claude-code',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      await fn(`http://127.0.0.1:${handle.port}`);
    } finally {
      setBotDescriptionManager(null);
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('reads and updates descriptions through the registered manager', async () => {
    await withDescriptionServer(async base => {
      const updates: Array<Record<string, string>> = [];
      setBotDescriptionManager({
        read: async () => ({
          ok: true, primaryLang: 'zh_cn',
          languages: [{ lang: 'zh_cn', description: '中文' }, { lang: 'en_us', description: 'English' }],
        }),
        update: async descriptions => {
          updates.push(descriptions);
          return { ok: true, primaryLang: 'zh_cn', descriptions, versionId: 'v-1' };
        },
      });
      expect(await (await fetch(`${base}/api/bot-description`)).json()).toMatchObject({
        ok: true, primaryLang: 'zh_cn',
      });
      const saved = await fetch(`${base}/api/bot-description`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ descriptions: { zh_cn: ' 新中文 ', en_us: ' New English ' } }),
      });
      expect(saved.status).toBe(200);
      expect(updates).toEqual([{ zh_cn: '新中文', en_us: 'New English' }]);
    });
  });

  it.each([
    ['languages_changed', 409],
    ['description_required', 400],
    ['description_too_long', 400],
    ['invalid_descriptions', 400],
    ['no_session', 502],
    ['session_expired', 502],
    ['no_access', 502],
    ['unsupported_brand', 502],
    ['api_error', 502],
  ] as const)('maps manager failure %s to HTTP %i', async (reason, status) => {
    await withDescriptionServer(async base => {
      setBotDescriptionManager({
        read: async () => ({ ok: false, reason: 'api_error', message: 'read failed' }),
        update: async () => ({ ok: false, reason, message: 'update failed' }),
      });
      const response = await fetch(`${base}/api/bot-description`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ descriptions: { zh_cn: '中文' } }),
      });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ ok: false, error: reason });
    });
  });

  it.each([
    ['null', 'invalid_body'],
    ['[]', 'invalid_body'],
    [JSON.stringify({ descriptions: { zh_cn: '' } }), 'description_required'],
    [JSON.stringify({ descriptions: { bad: 'x' } }), 'invalid_descriptions'],
    [JSON.stringify({ descriptions: { zh_cn: 'x' }, extra: true }), 'invalid_body'],
  ] as const)('rejects malformed input without calling the manager', async (body, error) => {
    await withDescriptionServer(async base => {
      let updates = 0;
      setBotDescriptionManager({
        read: async () => ({ ok: false, reason: 'api_error', message: 'unused' }),
        update: async descriptions => { updates += 1; return { ok: true, primaryLang: 'zh_cn', descriptions }; },
      });
      const response = await fetch(`${base}/api/bot-description`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body,
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, error });
      expect(updates).toBe(0);
    });
  });

  it('bounds PUT bodies and rejects malformed JSON', async () => {
    await withDescriptionServer(async base => {
      setBotDescriptionManager({
        read: async () => ({ ok: false, reason: 'api_error', message: 'unused' }),
        update: async descriptions => ({ ok: true, primaryLang: 'zh_cn', descriptions }),
      });
      const oversized = await fetch(`${base}/api/bot-description`, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ descriptions: { zh_cn: 'x'.repeat(64 * 1024) } }),
      });
      expect(oversized.status).toBe(413);
      expect(await oversized.json()).toMatchObject({ ok: false, error: 'body_too_large' });
      const malformed = await fetch(`${base}/api/bot-description`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{',
      });
      expect(malformed.status).toBe(400);
      expect(await malformed.json()).toMatchObject({ ok: false, error: 'invalid_json' });
    });
  });

  it('returns 501 when no description manager is registered', async () => {
    await withDescriptionServer(async base => {
      setBotDescriptionManager(null);
      for (const method of ['GET', 'PUT'] as const) {
        const response = await fetch(`${base}/api/bot-description`, {
          method,
          headers: method === 'PUT' ? { 'content-type': 'application/json' } : undefined,
          body: method === 'PUT' ? JSON.stringify({ descriptions: { zh_cn: '中文' } }) : undefined,
        });
        expect(response.status).toBe(501);
      }
    });
  });

  it('passes through successful and failed reads', async () => {
    await withDescriptionServer(async base => {
      setBotDescriptionManager({
        read: async () => ({
          ok: true, primaryLang: 'zh_cn',
          languages: [{ lang: 'zh_cn', description: '中文' }],
        }),
        update: async descriptions => ({ ok: true, primaryLang: 'zh_cn', descriptions }),
      });
      expect(await (await fetch(`${base}/api/bot-description`)).json()).toMatchObject({ ok: true });
      setBotDescriptionManager({
        read: async () => ({ ok: false, reason: 'no_access', message: 'denied' }),
        update: async descriptions => ({ ok: true, primaryLang: 'zh_cn', descriptions }),
      });
      const failed = await fetch(`${base}/api/bot-description`);
      expect(failed.status).toBe(502);
      expect(await failed.json()).toMatchObject({ ok: false, error: 'no_access' });
    });
  });
});

describe('GET /api/groups (Phase B)', () => {
  const defaultGroupChatPolicy = (chatId: string) => ({
    chatId,
    override: null,
    botDefault: null,
    resolved: {
      humans: { effective: 'restricted', source: 'default', override: null, botDefault: 'restricted' },
      bots: { effective: 'restricted', source: 'default', override: null, botDefault: 'restricted' },
      botRounds: {
        effective: { mode: 'unlimited', maxRounds: 10 },
        source: 'default',
        override: null,
        botDefault: { mode: 'unlimited', maxRounds: 10 },
      },
      hasAnyOverride: false,
    },
    isSessionGroup: false,
    legacyWholeChatGranted: false,
    isOncallChat: false,
    botLoopBreaker: { enabled: true, limit: 100 },
  });

  it('returns 503 when larkAppId not set', async () => {
    setLarkAppId('');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups`);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe('larkAppId_not_set');
  });

  it('lists chats from groups-store when larkAppId set', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(groupsStore, 'listChats').mockResolvedValue([
      { chatId: 'oc_1', name: 'team' },
    ]);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups`);
    expect(res.status).toBe(200);
    const body = await res.json();
    // Each chat now carries an `oncallChat` enrichment (null when unbound)
    // so the dashboard matrix can render toggle state without a second
    // round-trip. With no bot registered for 'test-app' the lookup falls
    // back to undefined → null in the response.
    // `firstSeenAt` is the per-bot creation-order proxy added so the
    // dashboard can sort newly-added chats to the top. In this test the
    // store hasn't been init()'d (no daemon), so the value degrades to
    // null instead of failing the request — see chat-first-seen-store.
    // `hasMessageListener` lets the roles tree mark bots with active listener
    // configs without issuing one request per chat.
    expect(body.chats).toEqual([{
      chatId: 'oc_1',
      name: 'team',
      oncallChat: null,
      serialInput: false,
      idleClose: { enabled: false, duration: 1, unit: 'days' },
      replyMode: { override: null, default: 'chat-topic', effective: 'chat-topic', inherited: true },
      groupChatPolicy: defaultGroupChatPolicy('oc_1'),
      mentionMode: 'always',
      firstSeenAt: null,
      hasRole: false,
      hasMessageListener: false,
      hasMessageListenerConfig: false,
      observedBotNames: [],
      pinStreamingCardMasterEnabled: false,
      pinStreamingCardChatEnabled: true,
      pinStreamingCardEffectiveEnabled: false,
      streamingCardMasterEnabled: true,
      streamingCardChatEnabled: true,
      streamingCardEffectiveEnabled: true,
    }]);
    spy.mockRestore();
  });

  it('projects pin streaming card row booleans when the bot master switch is off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-groups-pin-master-off-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'groups-pin-master-off-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      const spy = vi.spyOn(groupsStore, 'listChats').mockResolvedValue([
        { chatId: 'oc_master_off', name: 'master off' },
      ]);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await requestJson(handle.port, '/api/groups');
      expect(res.status).toBe(200);
      expect(res.json.chats).toEqual([{
        chatId: 'oc_master_off',
        name: 'master off',
        agentCliId: 'codex',
        oncallChat: null,
        serialInput: false,
        idleClose: { enabled: false, duration: 1, unit: 'days' },
        replyMode: { override: null, default: 'chat-topic', effective: 'chat-topic', inherited: true },
        groupChatPolicy: defaultGroupChatPolicy('oc_master_off'),
        mentionMode: 'always',
        firstSeenAt: null,
        hasRole: false,
        hasMessageListener: false,
        hasMessageListenerConfig: false,
        observedBotNames: [],
        pinStreamingCardMasterEnabled: false,
        pinStreamingCardChatEnabled: true,
        pinStreamingCardEffectiveEnabled: false,
        streamingCardMasterEnabled: true,
        streamingCardChatEnabled: true,
        streamingCardEffectiveEnabled: true,
      }]);
      spy.mockRestore();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('projects pin streaming card row booleans when the bot master switch is off and this chat is negatively overridden', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-groups-pin-master-off-chat-off-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'groups-pin-master-off-chat-off-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        noPinStreamingCardChats: ['oc_master_off_chat_off'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      const spy = vi.spyOn(groupsStore, 'listChats').mockResolvedValue([
        { chatId: 'oc_master_off_chat_off', name: 'master off chat off' },
      ]);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await requestJson(handle.port, '/api/groups');
      expect(res.status).toBe(200);
      expect(res.json.chats).toEqual([{
        chatId: 'oc_master_off_chat_off',
        name: 'master off chat off',
        agentCliId: 'codex',
        oncallChat: null,
        serialInput: false,
        idleClose: { enabled: false, duration: 1, unit: 'days' },
        replyMode: { override: null, default: 'chat-topic', effective: 'chat-topic', inherited: true },
        groupChatPolicy: defaultGroupChatPolicy('oc_master_off_chat_off'),
        mentionMode: 'always',
        firstSeenAt: null,
        hasRole: false,
        hasMessageListener: false,
        hasMessageListenerConfig: false,
        observedBotNames: [],
        pinStreamingCardMasterEnabled: false,
        pinStreamingCardChatEnabled: false,
        pinStreamingCardEffectiveEnabled: false,
        streamingCardMasterEnabled: true,
        streamingCardChatEnabled: true,
        streamingCardEffectiveEnabled: true,
      }]);
      spy.mockRestore();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails open when bot config lookup throws after groups listing succeeds', async () => {
    setLarkAppId('test-app');
    const listSpy = vi.spyOn(groupsStore, 'listChats').mockResolvedValue([
      { chatId: 'oc_config_missing', name: 'config missing' },
    ]);
    const getBotSpy = vi.spyOn(botRegistry, 'getBot').mockImplementation(() => {
      throw new Error('bot lookup unavailable');
    });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await requestJson(handle.port, '/api/groups');
      expect(res.status).toBe(200);
      expect(res.json.chats).toEqual([{
        chatId: 'oc_config_missing',
        name: 'config missing',
        oncallChat: null,
        serialInput: false,
        idleClose: { enabled: false, duration: 1, unit: 'days' },
        replyMode: { override: null, default: 'chat-topic', effective: 'chat-topic', inherited: true },
        groupChatPolicy: defaultGroupChatPolicy('oc_config_missing'),
        mentionMode: 'always',
        firstSeenAt: null,
        hasRole: false,
        hasMessageListener: false,
        hasMessageListenerConfig: false,
        observedBotNames: [],
        pinStreamingCardMasterEnabled: false,
        pinStreamingCardChatEnabled: true,
        pinStreamingCardEffectiveEnabled: false,
        streamingCardMasterEnabled: true,
        streamingCardChatEnabled: true,
        streamingCardEffectiveEnabled: true,
      }]);
    } finally {
      getBotSpy.mockRestore();
      listSpy.mockRestore();
    }
  });

  it('projects pin streaming card row booleans from bot master switch and per-chat override', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-groups-pin-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'groups-pin-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId,
        larkAppSecret: 'secret',
        cliId: 'codex',
        pinStreamingCard: true,
        noPinStreamingCardChats: ['oc_master_on_chat_off'],
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      const spy = vi.spyOn(groupsStore, 'listChats').mockResolvedValue([
        { chatId: 'oc_master_off', name: 'master off' },
        { chatId: 'oc_master_on_chat_off', name: 'chat off' },
        { chatId: 'oc_master_on_chat_on', name: 'chat on' },
      ]);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await requestJson(handle.port, '/api/groups');
      expect(res.status).toBe(200);
      const body = res.json;
      expect(body.chats).toEqual([
        {
          chatId: 'oc_master_off',
          name: 'master off',
          agentCliId: 'codex',
          oncallChat: null,
          serialInput: false,
          idleClose: { enabled: false, duration: 1, unit: 'days' },
          replyMode: { override: null, default: 'chat-topic', effective: 'chat-topic', inherited: true },
          groupChatPolicy: defaultGroupChatPolicy('oc_master_off'),
          mentionMode: 'always',
          firstSeenAt: null,
          hasRole: false,
          hasMessageListener: false,
          hasMessageListenerConfig: false,
          observedBotNames: [],
          pinStreamingCardMasterEnabled: true,
          pinStreamingCardChatEnabled: true,
          pinStreamingCardEffectiveEnabled: true,
          streamingCardMasterEnabled: true,
          streamingCardChatEnabled: true,
          streamingCardEffectiveEnabled: true,
        },
        {
          chatId: 'oc_master_on_chat_off',
          name: 'chat off',
          agentCliId: 'codex',
          oncallChat: null,
          serialInput: false,
          idleClose: { enabled: false, duration: 1, unit: 'days' },
          replyMode: { override: null, default: 'chat-topic', effective: 'chat-topic', inherited: true },
          groupChatPolicy: defaultGroupChatPolicy('oc_master_on_chat_off'),
          mentionMode: 'always',
          firstSeenAt: null,
          hasRole: false,
          hasMessageListener: false,
          hasMessageListenerConfig: false,
          observedBotNames: [],
          pinStreamingCardMasterEnabled: true,
          pinStreamingCardChatEnabled: false,
          pinStreamingCardEffectiveEnabled: false,
          streamingCardMasterEnabled: true,
          streamingCardChatEnabled: true,
          streamingCardEffectiveEnabled: true,
        },
        {
          chatId: 'oc_master_on_chat_on',
          name: 'chat on',
          agentCliId: 'codex',
          oncallChat: null,
          serialInput: false,
          idleClose: { enabled: false, duration: 1, unit: 'days' },
          replyMode: { override: null, default: 'chat-topic', effective: 'chat-topic', inherited: true },
          groupChatPolicy: defaultGroupChatPolicy('oc_master_on_chat_on'),
          mentionMode: 'always',
          firstSeenAt: null,
          hasRole: false,
          hasMessageListener: false,
          hasMessageListenerConfig: false,
          observedBotNames: [],
          pinStreamingCardMasterEnabled: true,
          pinStreamingCardChatEnabled: true,
          pinStreamingCardEffectiveEnabled: true,
          streamingCardMasterEnabled: true,
          streamingCardChatEnabled: true,
          streamingCardEffectiveEnabled: true,
        },
      ]);
      spy.mockRestore();
    } finally {
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GET /api/groups/:chatId/members-display', () => {
  // 机器人视角的成员列表含 bot 自己；精确授权拒绝把 receiver 当 subject，
  // 所以必须把这一行标出来，前端才能不把它列为可授权对象。
  it('flags only the viewing bot\'s own row as self', async () => {
    registerBot({ larkAppId: 'cli_members_self', larkAppSecret: 'secret', cliId: 'codex', workingDir: process.cwd() });
    getBot('cli_members_self').botOpenId = 'ou_self_bot';
    setLarkAppId('cli_members_self');
    const spy = vi.spyOn(groupsStore, 'listChatMemberDisplays').mockResolvedValue([
      { openId: 'ou_person', name: 'Person', memberType: 'unknown' },
      { openId: 'ou_self_bot', name: 'Self Bot', memberType: 'bot' },
      { openId: 'ou_peer_bot', name: 'Peer Bot', memberType: 'bot' },
    ]);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/oc_members_self/members-display`);
      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledWith('cli_members_self', 'oc_members_self', config.chatBotDiscovery.listBotsApiTimeoutMs);
      expect((await res.json()).members).toEqual([
        { openId: 'ou_person', name: 'Person', memberType: 'unknown' },
        { openId: 'ou_self_bot', name: 'Self Bot', memberType: 'bot', self: true },
        { openId: 'ou_peer_bot', name: 'Peer Bot', memberType: 'bot' },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('flags nothing while the bot\'s own open_id is not known yet', async () => {
    registerBot({ larkAppId: 'cli_members_noid', larkAppSecret: 'secret', cliId: 'codex', workingDir: process.cwd() });
    setLarkAppId('cli_members_noid');
    const rows = [
      { openId: 'ou_person', name: 'Person', memberType: 'user' as const },
      { openId: 'ou_some_bot', name: 'Some Bot', memberType: 'bot' as const },
    ];
    const spy = vi.spyOn(groupsStore, 'listChatMemberDisplays').mockResolvedValue(rows);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/oc_members_noid/members-display`);
      expect(res.status).toBe(200);
      expect((await res.json()).members).toEqual(rows);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('PUT /api/chat-pin-streaming-card/:chatId', () => {
  it('forwards the per-chat pin override and returns the accepted state', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(pinStreamingCardModeStore, 'setChatStreamingCardPin')
      .mockResolvedValue({ ok: true, changed: true });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await requestJson(handle.port, '/api/chat-pin-streaming-card/oc_1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: false }),
      });

      expect(res.status).toBe(200);
      expect(res.json).toEqual({ ok: true, enabled: false, changed: true });
      expect(spy).toHaveBeenCalledWith('test-app', 'oc_1', false);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects malformed request bodies with 400', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(pinStreamingCardModeStore, 'setChatStreamingCardPin');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await requestJson(handle.port, '/api/chat-pin-streaming-card/oc_1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: 'nope' }),
      });

      expect(res.status).toBe(400);
      expect(res.json).toEqual({ ok: false, error: 'invalid_enabled' });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('maps store failures to 500', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(pinStreamingCardModeStore, 'setChatStreamingCardPin')
      .mockResolvedValue({ ok: false, reason: 'write_failed' });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await requestJson(handle.port, '/api/chat-pin-streaming-card/oc_1', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });

      expect(res.status).toBe(500);
      expect(res.json).toEqual({ ok: false, error: 'write_failed' });
      expect(spy).toHaveBeenCalledWith('test-app', 'oc_1', true);
    } finally {
      spy.mockRestore();
    }
  });

  it('maps bot_not_registered store failures to 404', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(pinStreamingCardModeStore, 'setChatStreamingCardPin')
      .mockResolvedValue({ ok: false, reason: 'bot_not_registered' });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });

      const res = await requestJson(handle.port, '/api/chat-pin-streaming-card/oc_404', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });

      expect(res.status).toBe(404);
      expect(res.json).toEqual({ ok: false, error: 'bot_not_registered' });
      expect(spy).toHaveBeenCalledWith('test-app', 'oc_404', true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('PUT/DELETE /api/oncall/:chatId', () => {
  it('rejects PUT without workingDir', async () => {
    setLarkAppId('test-app');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/oncall/oc_1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('workingDir_required');
  });

  it('rejects PUT with non-existent path', async () => {
    setLarkAppId('test-app');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/oncall/oc_1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workingDir: '/nonexistent/path/xyz' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/目录不存在/);
  });

  it('returns 503 when larkAppId not set (DELETE)', async () => {
    setLarkAppId('');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/oncall/oc_1`, { method: 'DELETE' });
    expect(res.status).toBe(503);
  });

  it('PUT happy path forwards to bindOncall and echoes resolvedPath', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(oncallStore, 'bindOncall').mockResolvedValue({
      ok: true,
      entry: { chatId: 'oc_1', workingDir: '/tmp' },
      created: true,
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/oncall/oc_1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workingDir: '/tmp' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.created).toBe(true);
    expect(body.entry).toEqual({ chatId: 'oc_1', workingDir: '/tmp' });
    expect(body.resolvedPath).toBe('/tmp');
    expect(spy).toHaveBeenCalledWith('test-app', 'oc_1', '/tmp');
    spy.mockRestore();
  });

  it('DELETE happy path forwards to unbindOncall', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(oncallStore, 'unbindOncall').mockResolvedValue({ ok: true, wasBound: true });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/oncall/oc_1`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.wasBound).toBe(true);
    expect(spy).toHaveBeenCalledWith('test-app', 'oc_1');
    spy.mockRestore();
  });

  it('DELETE is idempotent — succeeds even when chat was not bound, and surfaces wasBound=false', async () => {
    // Updated semantics: unbind on a not-bound chat is no longer an error,
    // because unbindOncall always writes a tombstone into
    // defaultOncallAutoboundChats so the auto-bind judge won't reinstate
    // the chat. The route reflects that with 200 + wasBound:false.
    setLarkAppId('test-app');
    const spy = vi.spyOn(oncallStore, 'unbindOncall').mockResolvedValue({
      ok: true,
      wasBound: false,
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/oncall/oc_1`, {
      method: 'DELETE',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.wasBound).toBe(false);
    spy.mockRestore();
  });
});

describe('POST /api/groups/:chatId/add-bots (Phase B)', () => {
  it('rejects bad body', async () => {
    setLarkAppId('test-app');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/oc_1/add-bots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it('forwards to groups-store and returns per-id result', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(groupsStore, 'addBotToChat').mockResolvedValue([
      { id: 'cli_X', ok: true },
      { id: 'cli_Y', ok: false, error: 'invalid_id' },
    ]);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/oc_1/add-bots`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ larkAppIds: ['cli_X', 'cli_Y'] }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.result).toEqual([
      { id: 'cli_X', ok: true },
      { id: 'cli_Y', ok: false, error: 'invalid_id' },
    ]);
    spy.mockRestore();
  });
});

describe('POST /api/groups/create', () => {
  it('forwards bindWorkingDir after validating it is an existing directory', async () => {
    setLarkAppId('test-app');
    const spy = vi.spyOn(oncallStore, 'bindOncall').mockResolvedValue({
      ok: true,
      entry: { chatId: 'oc_new', workingDir: process.cwd() },
      created: true,
    });
    const createSpy = vi.spyOn(groupsStore, 'createChat').mockResolvedValue({
      chatId: 'oc_new',
      invalidBotIds: [],
      invalidUserIds: [],
    });
    const addSpy = vi.spyOn(groupsStore, 'addBotToChat').mockResolvedValue([
      { id: 'cli_X', ok: true },
    ]);
    const linkSpy = vi.spyOn(groupsStore, 'getChatShareLink').mockResolvedValue({
      ok: true,
      shareLink: 'https://example.test/chat',
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ larkAppIds: ['test-app', 'cli_X'], bindWorkingDir: process.cwd() }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.bindResolvedPath).toBe(process.cwd());
    expect(body.oncallBindings).toEqual([
      { larkAppId: 'test-app', ok: true, created: true },
      { larkAppId: 'cli_X', ok: true, created: true },
    ]);
    expect(createSpy).toHaveBeenCalledWith('test-app', {
      name: undefined,
      botIds: [],
      userIds: [],
    });
    expect(addSpy).toHaveBeenCalledWith('test-app', 'oc_new', ['cli_X']);
    expect(spy).toHaveBeenCalledWith('test-app', 'oc_new', process.cwd());
    expect(spy).toHaveBeenCalledWith('cli_X', 'oc_new', process.cwd());
    addSpy.mockRestore();
    spy.mockRestore();
    createSpy.mockRestore();
    linkSpy.mockRestore();
  });

  it('optional topic-group mode and bot collaboration: passed through when sent, refused when malformed', async () => {
    setLarkAppId('test-app');
    const createSpy = vi.spyOn(groupsStore, 'createChat').mockResolvedValue({ chatId: 'oc_topic', invalidBotIds: [], invalidUserIds: [] });
    const addSpy = vi.spyOn(groupsStore, 'addBotToChat').mockResolvedValue([{ id: 'cli_X', ok: true }]);
    const linkSpy = vi.spyOn(groupsStore, 'getChatShareLink').mockResolvedValue({ ok: true, shareLink: 'https://example.test/chat' });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const post = (body: unknown) => fetch(`http://127.0.0.1:${handle!.port}/api/groups/create`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    expect((await post({ larkAppIds: ['test-app'], chatMode: 'thread' })).status).toBe(400);
    expect((await post({ larkAppIds: ['test-app'], botCollaboration: 'yes' })).status).toBe(400);
    expect(createSpy).not.toHaveBeenCalled();

    const plain = await (await post({ larkAppIds: ['test-app', 'cli_X'] })).json();
    expect(createSpy).toHaveBeenLastCalledWith('test-app', { name: undefined, botIds: [], userIds: [], chatMode: undefined });
    expect('collaborationError' in plain).toBe(false);

    const topic = await (await post({ larkAppIds: ['test-app', 'cli_X'], chatMode: 'topic', botCollaboration: true })).json();
    expect(createSpy).toHaveBeenLastCalledWith('test-app', expect.objectContaining({ chatMode: 'topic' }));
    // The grant matrix ran for the joined bots (no host secret / daemon here,
    // so it reports its error; without the flag the key is absent).
    expect(typeof topic.collaborationError).toBe('string');
    addSpy.mockRestore();
    createSpy.mockRestore();
    linkSpy.mockRestore();
  });

  it('rejects missing bindWorkingDir before creating the group', async () => {
    setLarkAppId('test-app');
    const createSpy = vi.spyOn(groupsStore, 'createChat').mockResolvedValue({
      chatId: 'oc_should_not_create',
      invalidBotIds: [],
      invalidUserIds: [],
    });
    const addSpy = vi.spyOn(groupsStore, 'addBotToChat').mockResolvedValue([]);
    const bindSpy = vi.spyOn(oncallStore, 'bindOncall').mockResolvedValue({
      ok: true,
      entry: { chatId: 'oc_should_not_bind', workingDir: process.cwd() },
      created: true,
    });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ larkAppIds: ['test-app'], bindWorkingDir: '/definitely/not/a/real/botmux/path' }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ accepted: false });
    expect(createSpy).not.toHaveBeenCalled();
    expect(addSpy).not.toHaveBeenCalled();
    expect(bindSpy).not.toHaveBeenCalled();
    bindSpy.mockRestore();
    addSpy.mockRestore();
    createSpy.mockRestore();
  });

  it('returns the created chat id without accepted:false when a later step fails', async () => {
    setLarkAppId('test-app');
    const createSpy = vi.spyOn(groupsStore, 'createChat').mockResolvedValue({
      chatId: 'oc_created_before_failure',
      invalidBotIds: [],
      invalidUserIds: [],
    });
    const linkSpy = vi.spyOn(groupsStore, 'getChatShareLink').mockRejectedValue(new Error('share link unavailable'));
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ larkAppIds: ['test-app'] }),
      });
      expect(res.status).toBe(502);
      const body = await res.json();
      expect(body).toMatchObject({ ok: false, chatId: 'oc_created_before_failure' });
      expect(body).not.toHaveProperty('accepted');
    } finally {
      linkSpy.mockRestore();
      createSpy.mockRestore();
    }
  });
});

/** Point the machine config at a throwaway file with the owner notice off. */
function withGroupOwnerNoticeOff(): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-owner-notice-'));
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(dir, 'config.json'));
  invalidateGlobalConfigCache();
  setGroupOwnerNoticeEnabled(false);
  return () => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(dir, { recursive: true, force: true });
  };
}

describe('groupOwnerNotice off on the Dashboard group routes', () => {
  it('create: invites, transfers and binds as usual but posts no owner notice', async () => {
    const restore = withGroupOwnerNoticeOff();
    setLarkAppId('test-app');
    const createSpy = vi.spyOn(groupsStore, 'createChat').mockResolvedValue({ chatId: 'oc_quiet', invalidBotIds: [], invalidUserIds: [] });
    const addSpy = vi.spyOn(groupsStore, 'addBotToChat').mockResolvedValue([{ id: 'cli_X', ok: true }]);
    const linkSpy = vi.spyOn(groupsStore, 'getChatShareLink').mockResolvedValue({ ok: true, shareLink: 'https://example.test/chat' });
    const transferSpy = vi.spyOn(groupsStore, 'transferChatOwner').mockResolvedValue({ ok: true });
    const sendSpy = vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_should_not_send');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          larkAppIds: ['test-app', 'cli_X'],
          userOpenIds: ['ou_operator'],
          transferOwnerTo: 'ou_operator',
          notifyOwnerOpenId: 'ou_operator',
        }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true, chatId: 'oc_quiet', ownerTransferredTo: 'ou_operator', notifyMessageId: null, notifyError: null,
      });
      expect(createSpy).toHaveBeenCalledWith('test-app', expect.objectContaining({ userIds: ['ou_operator'] }));
      expect(transferSpy).toHaveBeenCalledWith('test-app', 'oc_quiet', 'ou_operator');
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
      transferSpy.mockRestore();
      linkSpy.mockRestore();
      addSpy.mockRestore();
      createSpy.mockRestore();
      restore();
    }
  });

  it('transfer-owner: completes the deferred team-group hand-over without the bare @', async () => {
    const restore = withGroupOwnerNoticeOff();
    setLarkAppId('test-app');
    const transferSpy = vi.spyOn(groupsStore, 'transferChatOwner').mockResolvedValue({ ok: true });
    const sendSpy = vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_should_not_send');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/transfer-owner`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_team', ownerUnionId: 'on_operator' }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true, ownerTransferredTo: 'on_operator', transferError: null, notifyMessageId: null, notifyError: null,
      });
      expect(transferSpy).toHaveBeenCalledWith('test-app', 'oc_team', 'on_operator', 'union_id');
      expect(sendSpy).not.toHaveBeenCalled();
    } finally {
      sendSpy.mockRestore();
      transferSpy.mockRestore();
      restore();
    }
  });
});

describe('POST /api/groups/transfer-owner', () => {
  it('completes a deferred transfer by union_id and notifies the new owner', async () => {
    setLarkAppId('test-app');
    const transferSpy = vi.spyOn(groupsStore, 'transferChatOwner').mockResolvedValue({ ok: true });
    const notifySpy = vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_owner');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/transfer-owner`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: 'oc_new', ownerUnionId: 'on_operator' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      ok: true,
      ownerTransferredTo: 'on_operator',
      transferError: null,
      notifyMessageId: 'om_owner',
    });
    expect(transferSpy).toHaveBeenCalledWith('test-app', 'oc_new', 'on_operator', 'union_id');
    expect(notifySpy).toHaveBeenCalledWith(
      'test-app', 'oc_new', '<at user_id="on_operator"></at>', 'text',
    );
    notifySpy.mockRestore();
    transferSpy.mockRestore();
  });

  it('rejects malformed chat or union ids before calling Feishu', async () => {
    setLarkAppId('test-app');
    const transferSpy = vi.spyOn(groupsStore, 'transferChatOwner').mockResolvedValue({ ok: true });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/groups/transfer-owner`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chatId: 'bad', ownerUnionId: 'ou_wrong_scope' }),
    });
    expect(res.status).toBe(400);
    expect(transferSpy).not.toHaveBeenCalled();
    transferSpy.mockRestore();
  });
});

describe('role profile IPC routes', () => {
  it('previews message listener matches from recent chat history', async () => {
    setLarkAppId('cli_listener');
    registerBot({
      larkAppId: 'cli_listener',
      larkAppSecret: 'secret',
      cliId: 'codex',
    });
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockImplementation(async (_larkAppId, _chatId, options) => {
      expect(options?.pageSize).toBe(50);
      expect(options?.stopAfter?.({ create_time: String(now - 24 * 60 * 60 * 1000 - 60_000) }, 1)).toBe(true);
      expect(options?.stopAfter?.({ create_time: String(now - 24 * 60 * 60 * 1000 + 60_000) }, 1)).toBe(false);
      return [
        {
          message_id: 'om_ignore',
          create_time: String(now - 10_000),
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'ignore' }) },
          sender: { id: 'ou_other', sender_type: 'user', sender_name: 'Other' },
        },
        {
          message_id: 'om_match',
          create_time: String(now - 5_000),
          msg_type: 'text',
          body: { content: JSON.stringify({ text: 'CPU 告警' }) },
          sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
        },
      ];
    });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 50,
          listener: {
            enabled: true,
            prompt: '分析告警',
            senderPolicy: {
              mode: 'include_only',
              includeSenderOpenIds: ['ou_allowed'],
              includeSenderTypes: ['user'],
            },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
          },
        }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        ok: true,
        requestedLimit: 20,
        matches: [{
          messageId: 'om_match',
          messageText: 'CPU 告警',
          senderOpenId: 'ou_allowed',
          senderName: '张三',
          senderType: 'user',
        }],
      });
      expect(historySpy).toHaveBeenCalledWith('cli_listener', 'oc_alerts', expect.any(Object));
    } finally {
      historySpy.mockRestore();
    }
  });

  // Regression: the preview builder used to hand-copy the submitted listener
  // field by field and silently omitted contentPolicy, so preview ran with "no
  // content filter" and reported EVERY message as a match — a false positive
  // that contradicts what the saved listener actually does at runtime.
  it.each([
    { contentPolicy: { includeKeywords: ['告警'] }, rejectedText: '今天天气不错', cliId: 'codex' },
    { contentPolicy: { includeKeywords: ['告警'], excludeKeywords: ['测试'] }, rejectedText: '测试 CPU 告警 500', cliId: 'codex' },
    { contentPolicy: { excludeKeywords: ['测试'] }, rejectedText: '测试 CPU 告警 500', cliId: 'claude-code' },
  ])('applies the submitted contentPolicy keyword filter in preview: $contentPolicy', async ({ contentPolicy, rejectedText, cliId }) => {
    setLarkAppId('cli_listener');
    registerBot({
      larkAppId: 'cli_listener',
      larkAppSecret: 'secret',
      cliId,
    });
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([
      {
        message_id: 'om_no_keyword',
        create_time: String(now - 10_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: rejectedText }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
      {
        message_id: 'om_keyword',
        create_time: String(now - 5_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: 'CPU 告警 500' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
    ]);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 50,
          listener: {
            enabled: true,
            prompt: '分析告警',
            senderPolicy: { mode: 'all_except_excluded' },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
            contentPolicy,
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // Only the keyword message matches; the other one must be filtered out.
      expect(body.matches.map((match: any) => match.messageId)).toEqual(['om_keyword']);
    } finally {
      historySpy.mockRestore();
    }
  });

  it('honours matchMode all in preview', async () => {
    setLarkAppId('cli_listener');
    registerBot({
      larkAppId: 'cli_listener',
      larkAppSecret: 'secret',
      cliId: 'codex',
    });
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([
      {
        message_id: 'om_partial',
        create_time: String(now - 10_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: 'CPU 告警' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
      {
        message_id: 'om_both',
        create_time: String(now - 5_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: 'CPU 告警 500' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
    ]);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 50,
          listener: {
            enabled: true,
            prompt: '分析告警',
            senderPolicy: { mode: 'all_except_excluded' },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
            contentPolicy: { includeKeywords: ['告警', '500'], matchMode: 'all' },
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.matches.map((match: any) => match.messageId)).toEqual(['om_both']);
    } finally {
      historySpy.mockRestore();
    }
  });

  // Regression: preview must work on an OFF draft. The preview builder reuses
  // the save path's messageListenerConfigFromUpdate, which faithfully carries
  // `enabled:false` through — but findMessageListenerForChat requires
  // `enabled===true`, so without the explicit `enabled:true` override the whole
  // preview would silently collapse to zero matches. The dashboard always posts
  // enabled:true (validateListenerForPreview forces it), so only a direct HTTP
  // caller previewing a disabled draft exercises this path — which is exactly
  // why it needs a test rather than being left to the UI's good behaviour.
  it('previews a disabled draft listener (enabled:false is overridden for preview)', async () => {
    setLarkAppId('cli_listener');
    registerBot({
      larkAppId: 'cli_listener',
      larkAppSecret: 'secret',
      cliId: 'codex',
    });
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([
      {
        message_id: 'om_draft_skip',
        create_time: String(now - 10_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: '今天天气不错' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
      {
        message_id: 'om_draft_hit',
        create_time: String(now - 5_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: 'CPU 告警 500' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
    ]);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 50,
          listener: {
            // An off draft: the operator is still tuning it and has not enabled
            // it yet, but must still be able to preview what it would match.
            enabled: false,
            prompt: '分析告警',
            senderPolicy: { mode: 'all_except_excluded' },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
            contentPolicy: { includeKeywords: ['告警'] },
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // The draft still previews, and still honours its own contentPolicy.
      expect(body.matches.map((match: any) => match.messageId)).toEqual(['om_draft_hit']);
    } finally {
      historySpy.mockRestore();
    }
  });

  it('preflight preview returns only a verdict for the latest candidate in the bound chat', async () => {
    const appId = 'cli_preflight_preview';
    const chatId = 'oc_preflight_preview';
    setLarkAppId(appId);
    sessionStore.init(appId);
    registerBot({ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex', workingDir: process.cwd() });
    const messages = ['om_older', 'om_latest'].map((message_id, index) => ({
      chat_id: chatId, message_id, msg_type: 'post', create_time: String(Date.now() - 4000 + index * 1000),
      body: { content: JSON.stringify({ title: '', content: [[{ tag: 'img', image_key: `img_${index}` }]] }) },
      sender: { id: 'ou_allowed', sender_type: 'user' },
    }));
    const history = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue(messages);
    const detail = vi.spyOn(larkClient, 'getMessageDetail').mockResolvedValue({ items: [messages[1]] });
    const intake = await import('../src/services/message-listener-preflight.js');
    const classify = vi.spyOn(intake, 'classifyListenerMessage').mockResolvedValue({ decision: 'deny', elapsedMs: 37 });
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/message-listeners/${chatId}/preflight-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ listener: {
          enabled: true,
          prompt: 'Formal processing',
          preflight: { enabled: true, prompt: 'Check for a valid bug report' },
          senderPolicy: { mode: 'all_except_excluded' },
          messagePolicy: { includeMsgTypes: ['post'] },
        } }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true, requestedLimit: 1, matches: [], preflight: { decision: 'deny', elapsedMs: 37 },
      });
      expect(detail).toHaveBeenCalledOnce();
      expect(detail.mock.calls[0]?.[1]).toBe('om_latest');
      expect(classify).toHaveBeenCalledOnce();
      expect(classify.mock.calls[0]?.[2]).toMatchObject({
        messageId: 'om_latest', rawContent: messages[1]?.body.content,
      });
      expect(classify.mock.calls[0]?.[3]).toEqual({ preview: true });
    } finally {
      classify.mockRestore();
      detail.mockRestore();
      history.mockRestore();
    }
  });

  it('runs message listener preview through the visible listener reply path', async () => {
    setLarkAppId('cli_listener_run');
    sessionStore.init('cli_listener_run');
    registerBot({
      larkAppId: 'cli_listener_run',
      larkAppSecret: 'secret',
      cliId: 'codex',
      workingDir: process.cwd(),
    });
    const activeSessions = new Map<string, any>();
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([
      {
        message_id: 'om_match_run',
        create_time: String(now - 5_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: 'CPU 告警' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
    ]);
    const inChatSpy = vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
    const chatModeSpy = vi.spyOn(larkClient, 'getChatMode').mockResolvedValue('topic');
    const messageChatSpy = vi.spyOn(larkClient, 'getMessageChatId').mockResolvedValue('oc_alerts');
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    try {
      workerPool.setActiveSessionsRegistry(activeSessions);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/run-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 5,
          listener: {
            enabled: true,
            prompt: '分析告警',
            senderPolicy: {
              mode: 'include_only',
              includeSenderOpenIds: ['ou_allowed'],
              includeSenderTypes: ['user'],
            },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok, JSON.stringify(body.results)).toBe(true);
      expect(body.runId).toMatch(/^mlrp_/);
      expect(body.matches).toHaveLength(1);
      expect(body.matches[0].messageId).toBe('om_match_run');
      expect(body.matches[0].messageText).toBe('CPU 告警');
      expect(body.results).toHaveLength(1);
      expect(body.results[0]).toMatchObject({
        messageId: 'om_match_run',
        ok: true,
        action: 'queued',
        state: 'triggered',
      });
      expect(body.results[0].runId).toMatch(/^mlrp_/);
      expect(body.results[0].triggerId).toMatch(/^mlrp_turn_/);
      expect(body.results[0].runId).toBe(body.runId);
      expect(messageChatSpy).toHaveBeenCalledWith('cli_listener_run', 'om_match_run');
      expect(forkSpy).toHaveBeenCalledTimes(1);
      expect(forkSpy.mock.calls[0][2]).toMatch(/^mlrp_turn_/);
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      forkSpy.mockRestore();
      messageChatSpy.mockRestore();
      chatModeSpy.mockRestore();
      inChatSpy.mockRestore();
      historySpy.mockRestore();
    }
  });

  it('keeps unverified preview history out of human creator identity', async () => {
    setLarkAppId('cli_listener_run');
    sessionStore.init('cli_listener_run');
    registerBot({
      larkAppId: 'cli_listener_run',
      larkAppSecret: 'secret',
      cliId: 'codex',
      workingDir: process.cwd(),
      executionConcurrency: { enabled: true },
    });
    const activeSessions = new Map<string, any>();
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([
      {
        message_id: 'om_match_run',
        create_time: String(now - 5_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: 'CPU 告警' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
    ]);
    const inChatSpy = vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
    const chatModeSpy = vi.spyOn(larkClient, 'getChatMode').mockResolvedValue('topic');
    const messageChatSpy = vi.spyOn(larkClient, 'getMessageChatId').mockResolvedValue('oc_alerts');
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => true);
    try {
      workerPool.setActiveSessionsRegistry(activeSessions);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/run-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 5,
          listener: {
            enabled: true,
            prompt: '分析告警',
            senderPolicy: {
              mode: 'include_only',
              includeSenderOpenIds: ['ou_allowed'],
              includeSenderTypes: ['user'],
            },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok, JSON.stringify(body.results)).toBe(true);
      expect(body.runId).toMatch(/^mlrp_/);
      expect(body.matches).toHaveLength(1);
      expect(body.matches[0].messageId).toBe('om_match_run');
      expect(body.matches[0].messageText).toBe('CPU 告警');
      expect(body.results).toHaveLength(1);
      expect(body.results[0]).toMatchObject({
        messageId: 'om_match_run',
        ok: true,
        action: 'queued',
        state: 'triggered',
      });
      expect(body.results[0].runId).toMatch(/^mlrp_/);
      expect(body.results[0].triggerId).toMatch(/^mlrp_turn_/);
      expect(body.results[0].runId).toBe(body.runId);
      expect(messageChatSpy).toHaveBeenCalledWith('cli_listener_run', 'om_match_run');
      expect(forkSpy).toHaveBeenCalledTimes(1);
      expect(forkSpy.mock.calls[0][2]).toMatch(/^mlrp_turn_/);
      const created = forkSpy.mock.calls[0][0].session;
      // A service-selected preview has no authenticated birth event. Its
      // historical human is context only: retain the explicit capped alarm
      // rather than inventing a Dashboard-to-person identity bridge.
      expect(created.creatorOpenId).toBeUndefined();
      expect(created.creatorBirth).toMatchObject({ kind: 'unattributed', alarm: 'run_preview_history_is_not_birth_event' });
      const persisted = sessionStore.getSession(created.sessionId);
      expect(persisted?.creatorOpenId).toBeUndefined();
      expect(persisted?.creatorBirth).toEqual(created.creatorBirth);
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      forkSpy.mockRestore();
      messageChatSpy.mockRestore();
      chatModeSpy.mockRestore();
      inChatSpy.mockRestore();
      historySpy.mockRestore();
    }
  });

  it('isolates silent run-preview tasks and preserves completion before trigger returns', async () => {
    const appId = 'cli_listener_silent_run';
    setLarkAppId(appId);
    sessionStore.init(appId);
    registerBot({ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex', workingDir: process.cwd() });
    const activeSessions = new Map<string, any>();
    const existing = { session: { sessionId: 'human_session' }, busy: false };
    activeSessions.set(sessionKey('om_silent_source', appId), existing);
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([{
      message_id: 'om_silent_source', create_time: String(Date.now() - 5_000), msg_type: 'text',
      body: { content: JSON.stringify({ text: 'CPU alert' }) }, sender: { id: 'ou_sender', sender_type: 'user' },
    }]);
    const inChatSpy = vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
    const chatModeSpy = vi.spyOn(larkClient, 'getChatMode').mockResolvedValue('topic');
    const messageChatSpy = vi.spyOn(larkClient, 'getMessageChatId').mockResolvedValue('oc_alerts');
    const topicSpy = vi.spyOn(larkClient, 'sendMessage');
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation((ds, input, turnId) => {
      expect(ds.session).toMatchObject({
        chatId: 'oc_alerts', rootMessageId: `ml:${turnId}`,
        messageListenerRun: { sourceMessageId: 'om_silent_source', replyMode: 'none' },
        messageListenerAutoClose: true,
      });
      expect(JSON.stringify(input)).toContain('CPU alert');
      expect(JSON.stringify(input)).toContain('execute existing task');
      expect(markMessageListenerRunPreviewRunning(turnId!)).not.toBeNull();
      expect(markMessageListenerRunPreviewCompleted(turnId!)).not.toBeNull();
      return true;
    });
    try {
      workerPool.setActiveSessionsRegistry(activeSessions);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/run-preview`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ limit: 1, listener: {
          enabled: true, prompt: 'execute existing task', replyPolicy: { mode: 'none' },
          autoCloseAfterCompletion: true, messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
        } }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.results[0].ok, body.results[0].error).toBe(true);
      expect(body.results[0]).toMatchObject({ state: 'completed', ok: true, action: 'queued' });
      expect(body.results[0].replyMessageId).toBeUndefined();
      expect(activeSessions.get(sessionKey('om_silent_source', appId))).toBe(existing);
      expect(forkSpy).toHaveBeenCalledTimes(1);
      expect(topicSpy).not.toHaveBeenCalled();
      const status = await fetch(`${base}/api/message-listeners/oc_alerts/run-preview/${body.runId}`);
      expect(await status.json()).toMatchObject({ results: [{ state: 'completed', ok: true }] });
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      forkSpy.mockRestore(); topicSpy.mockRestore(); messageChatSpy.mockRestore();
      chatModeSpy.mockRestore(); inChatSpy.mockRestore(); historySpy.mockRestore();
    }
  });

  it.each(['ou_this_bot', 'ou_peer'])('does not fork a run-preview for a direct bot mention or silent peer handoff (%s)', async recipient => {
    setLarkAppId('cli_listener_run');
    registerBot({
      larkAppId: 'cli_listener_run',
      larkAppSecret: 'secret',
      cliId: 'codex',
      workingDir: process.cwd(),
      substituteMode: { enabled: true, targets: [{ openId: 'ou_allowed' }, { openId: 'ou_peer' }], ignoreMentionsBetweenTargets: true },
    });
    getBot('cli_listener_run').botOpenId = 'ou_this_bot';
    const activeSessions = new Map<string, any>();
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([
      {
        message_id: 'om_mention_run',
        create_time: String(now - 5_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: '@_user_1 CPU 告警' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
        // REST message-list shape: mention id is a bare string + id_type (not
        // the WS object form) — this is what listChatMessagesUntil returns.
        mentions: [{ key: '@_user_1', id: recipient, id_type: 'open_id', name: 'bot' }],
      },
    ]);
    const inChatSpy = vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
    const chatModeSpy = vi.spyOn(larkClient, 'getChatMode').mockResolvedValue('topic');
    const messageChatSpy = vi.spyOn(larkClient, 'getMessageChatId').mockResolvedValue('oc_alerts');
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    try {
      workerPool.setActiveSessionsRegistry(activeSessions);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/run-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 5,
          listener: {
            enabled: true,
            prompt: '分析告警',
            senderPolicy: {
              mode: 'include_only',
              includeSenderOpenIds: ['ou_allowed'],
              includeSenderTypes: ['user'],
            },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.matches).toEqual([]);
      expect(body.results).toEqual([]);
      // The explicit @mention hands off to normal routing → no session spawned.
      expect(forkSpy).not.toHaveBeenCalled();
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      forkSpy.mockRestore();
      messageChatSpy.mockRestore();
      chatModeSpy.mockRestore();
      inChatSpy.mockRestore();
      historySpy.mockRestore();
    }
  });

  // Regression: run-preview spawns REAL turns off the matches, so dropping
  // contentPolicy did not merely misreport — it forked sessions (and burned
  // model calls) for messages the saved listener would never wake on.
  it.each([
    { includeKeywords: ['告警'] },
    { excludeKeywords: ['中午'] },
  ])('does not fork a run-preview session for a message the contentPolicy filters out: %j', async contentPolicy => {
    setLarkAppId('cli_listener_run');
    registerBot({
      larkAppId: 'cli_listener_run',
      larkAppSecret: 'secret',
      cliId: 'codex',
      workingDir: process.cwd(),
    });
    const activeSessions = new Map<string, any>();
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([
      {
        message_id: 'om_off_topic',
        create_time: String(now - 5_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: '中午吃什么' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
    ]);
    const inChatSpy = vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
    const chatModeSpy = vi.spyOn(larkClient, 'getChatMode').mockResolvedValue('topic');
    const messageChatSpy = vi.spyOn(larkClient, 'getMessageChatId').mockResolvedValue('oc_alerts');
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    try {
      workerPool.setActiveSessionsRegistry(activeSessions);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const res = await fetch(`${base}/api/message-listeners/oc_alerts/run-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 5,
          listener: {
            enabled: true,
            prompt: '分析告警',
            senderPolicy: { mode: 'all_except_excluded' },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
            contentPolicy,
          },
        }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.matches).toEqual([]);
      expect(body.results).toEqual([]);
      expect(forkSpy).not.toHaveBeenCalled();
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      forkSpy.mockRestore();
      messageChatSpy.mockRestore();
      chatModeSpy.mockRestore();
      inChatSpy.mockRestore();
      historySpy.mockRestore();
    }
  });

  it('reports message listener run preview reply lifecycle by run id', async () => {
    setLarkAppId('cli_listener_status');
    sessionStore.init('cli_listener_status');
    registerBot({
      larkAppId: 'cli_listener_status',
      larkAppSecret: 'secret',
      cliId: 'codex',
      workingDir: process.cwd(),
    });
    const activeSessions = new Map<string, any>();
    const now = Date.now();
    const historySpy = vi.spyOn(larkClient, 'listChatMessagesUntil').mockResolvedValue([
      {
        message_id: 'om_match_status',
        create_time: String(now - 5_000),
        msg_type: 'text',
        body: { content: JSON.stringify({ text: 'CPU 告警' }) },
        sender: { id: 'ou_allowed', sender_type: 'user', sender_name: '张三' },
      },
    ]);
    const inChatSpy = vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
    const chatModeSpy = vi.spyOn(larkClient, 'getChatMode').mockResolvedValue('topic');
    const messageChatSpy = vi.spyOn(larkClient, 'getMessageChatId').mockResolvedValue('oc_alerts');
    const forkSpy = vi.spyOn(workerPool, 'forkWorker').mockImplementation(() => {});
    try {
      workerPool.setActiveSessionsRegistry(activeSessions);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const runRes = await fetch(`${base}/api/message-listeners/oc_alerts/run-preview`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 5,
          listener: {
            enabled: true,
            prompt: '分析告警',
            senderPolicy: {
              mode: 'include_only',
              includeSenderOpenIds: ['ou_allowed'],
              includeSenderTypes: ['user'],
            },
            messagePolicy: { includeMsgTypes: ['text'], scope: 'top_level' },
          },
        }),
      });
      expect(runRes.status).toBe(200);
      const runBody = await runRes.json();
      const triggerId = runBody.results[0].triggerId;

      markMessageListenerRunPreviewReplied(triggerId, {
        sessionId: runBody.results[0].sessionId,
        replyMessageId: 'om_reply_status',
      });

      const statusRes = await fetch(`${base}/api/message-listeners/oc_alerts/run-preview/${runBody.runId}`);
      expect(statusRes.status).toBe(200);
      expect(await statusRes.json()).toMatchObject({
        ok: true,
        runId: runBody.runId,
        results: [{
          messageId: 'om_match_status',
          ok: true,
          state: 'replied',
          triggerId,
          replyMessageId: 'om_reply_status',
        }],
      });
    } finally {
      workerPool.setActiveSessionsRegistry(new Map());
      forkSpy.mockRestore();
      messageChatSpy.mockRestore();
      chatModeSpy.mockRestore();
      inChatSpy.mockRestore();
      historySpy.mockRestore();
    }
  });

  it('returns multiple role snapshots in one daemon request', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-role-batch-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    try {
      process.env.SESSION_DATA_DIR = dataDir;
      config.session.dataDir = dataDir;
      setLarkAppId('cli_profile');
      writeRoleFile('cli_profile', 'oc_explicit', '# Explicit role');
      writeTeamRoleFile('cli_profile', '# Team fallback');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const batch = await fetch(`${base}/api/roles/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatIds: ['oc_explicit', 'oc_fallback', 'oc_explicit'] }),
      });
      expect(batch.status).toBe(200);
      expect((await batch.json()).roles).toMatchObject([
        {
          chatId: 'oc_explicit',
          content: '# Explicit role',
          hasRole: true,
          effectiveContent: '# Explicit role',
          effectiveSource: 'chat',
        },
        {
          chatId: 'oc_fallback',
          content: null,
          hasRole: false,
          effectiveContent: '# Team fallback',
          effectiveSource: 'team',
        },
      ]);

      const invalid = await fetch(`${base}/api/roles/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatIds: ['../escape'] }),
      });
      expect(invalid.status).toBe(400);
      expect((await invalid.json()).error).toBe('invalid_chat_id');
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('returns effective team role metadata for dashboard save-as-profile flows', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-role-effective-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    try {
      process.env.SESSION_DATA_DIR = dataDir;
      config.session.dataDir = dataDir;
      setLarkAppId('cli_profile');
      writeTeamRoleFile('cli_profile', '# Default reviewer\nUse concise bullets.');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const role = await fetch(`${base}/api/roles/oc_effective`);
      expect(role.status).toBe(200);
      expect(await role.json()).toMatchObject({
        chatId: 'oc_effective',
        content: null,
        hasRole: false,
        effectiveContent: '# Default reviewer\nUse concise bullets.',
        effectiveSource: 'team',
        hasEffectiveRole: true,
      });
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('round-trips and deletes the dispatch completion switch per bot + chat', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-role-dispatch-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    try {
      process.env.SESSION_DATA_DIR = dataDir;
      config.session.dataDir = dataDir;
      setLarkAppId('cli_source');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const roleUrl = `${base}/api/roles/oc_dispatch`;
      const metaPath = join(dataDir, 'roles', 'cli_source', 'oc_dispatch.meta.json');

      const initial = await fetch(roleUrl);
      expect(await initial.json()).toMatchObject({
        chatId: 'oc_dispatch',
        dispatchCompletionEnabled: false,
      });

      const enabled = await fetch(roleUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '# Dispatcher', injectMode: 'once', dispatchCompletionEnabled: true }),
      });
      expect(enabled.status).toBe(200);
      expect(await (await fetch(roleUrl)).json()).toMatchObject({
        injectMode: 'once',
        dispatchCompletionEnabled: true,
      });

      const disabled = await fetch(roleUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dispatchCompletionEnabled: false }),
      });
      expect(disabled.status).toBe(200);
      expect(await (await fetch(roleUrl)).json()).toMatchObject({
        injectMode: 'once',
        dispatchCompletionEnabled: false,
      });

      const compact = await fetch(roleUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ injectMode: 'compact' }),
      });
      expect(await compact.json()).toMatchObject({ ok: true, changed: false });
      expect(await (await fetch(roleUrl)).json()).toMatchObject({ injectMode: 'compact', content: '# Dispatcher' });

      await fetch(roleUrl, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dispatchCompletionEnabled: true }),
      });
      expect(existsSync(metaPath)).toBe(true);
      const deleted = await fetch(roleUrl, { method: 'DELETE' });
      expect(deleted.status).toBe(200);
      expect(existsSync(metaPath)).toBe(false);
      expect(await (await fetch(roleUrl)).json()).toMatchObject({
        content: null,
        injectMode: 'every',
        dispatchCompletionEnabled: false,
      });
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects wrong-daemon role profile mutations', async () => {
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-role-profile-ipc-'));
    config.session.dataDir = dataDir;
    setLarkAppId('cli_profile');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const saveWrong = await fetch(`${base}/api/role-profiles/collab-main/cli_other`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '# Other daemon' }),
      });
      expect(saveWrong.status).toBe(403);
      expect((await saveWrong.json()).error).toBe('wrong_daemon');

      const deleteWrong = await fetch(`${base}/api/role-profiles/collab-main/cli_other`, { method: 'DELETE' });
      expect(deleteWrong.status).toBe(403);
      expect((await deleteWrong.json()).error).toBe('wrong_daemon');

      const applyWrong = await fetch(`${base}/api/role-profiles/collab-main/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_role', larkAppId: 'cli_other' }),
      });
      expect(applyWrong.status).toBe(403);
      expect((await applyWrong.json()).error).toBe('wrong_daemon');
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects invalid chat ids before role/profile writes', async () => {
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-role-profile-ipc-'));
    config.session.dataDir = dataDir;
    setLarkAppId('cli_profile');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const roleWrite = await fetch(`${base}/api/roles/not-a-chat`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '# Bad chat' }),
      });
      expect(roleWrite.status).toBe(400);
      expect((await roleWrite.json()).error).toBe('invalid_chat_id');

      const apply = await fetch(`${base}/api/role-profiles/collab-main/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: '../escape', larkAppId: 'cli_profile' }),
      });
      expect(apply.status).toBe(400);
      expect((await apply.json()).error).toBe('invalid_chat_id');
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects encoded traversal profile ids before touching storage', async () => {
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-role-profile-ipc-'));
    config.session.dataDir = dataDir;
    setLarkAppId('cli_profile');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/role-profiles/%2E%2E/cli_profile`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: 'bad' }),
      });
      expect([400, 404]).toContain(res.status);
      expect(res.status).not.toBe(200);
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('stores a profile entry and materializes it into a chat role', async () => {
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-role-profile-ipc-'));
    config.session.dataDir = dataDir;
    setLarkAppId('cli_profile');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const save = await fetch(`${base}/api/role-profiles/collab-main/cli_profile`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '# Reviewer\nBe strict.' }),
      });
      expect(save.status).toBe(200);
      expect((await save.json()).ok).toBe(true);

      const list = await fetch(`${base}/api/role-profiles`);
      expect(list.status).toBe(200);
      expect((await list.json()).profiles).toMatchObject([
        { profileId: 'collab-main', entryCount: 1, hasCurrentBotEntry: true },
      ]);

      const preview = await fetch(`${base}/api/role-profiles/collab-main/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_role', larkAppId: 'cli_profile', preview: true }),
      });
      expect(preview.status).toBe(200);
      expect(await preview.json()).toMatchObject({
        ok: true,
        preview: true,
        changed: false,
        wouldOverwrite: false,
        wouldRefuse: false,
        content: '# Reviewer\nBe strict.',
      });

      writeTeamRoleFile('cli_profile', '# Default');
      writeRoleComposition('cli_profile', 'oc_role', 'append', '# Supplement');
      const refused = await fetch(`${base}/api/role-profiles/collab-main/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_role', larkAppId: 'cli_profile' }),
      });
      expect(refused.status).toBe(409);

      const apply = await fetch(`${base}/api/role-profiles/collab-main/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_role', larkAppId: 'cli_profile', force: true }),
      });
      expect(apply.status).toBe(200);
      expect((await apply.json()).changed).toBe(true);

      const role = await fetch(`${base}/api/roles/oc_role`);
      expect(role.status).toBe(200);
      expect(await role.json()).toMatchObject({
        chatId: 'oc_role',
        content: '# Reviewer\nBe strict.',
        hasRole: true,
        compositionMode: 'replace',
        effectiveContent: '# Reviewer\nBe strict.',
      });
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('stores explicit empty profile entries and applies them as no chat role', async () => {
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-role-profile-ipc-'));
    config.session.dataDir = dataDir;
    setLarkAppId('cli_profile');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const save = await fetch(`${base}/api/role-profiles/collab-empty/cli_profile`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '', allowEmpty: true }),
      });
      expect(save.status).toBe(200);
      expect(await save.json()).toMatchObject({ ok: true, byteLength: 0 });

      const entry = await fetch(`${base}/api/role-profiles/collab-empty/cli_profile`);
      expect(await entry.json()).toMatchObject({
        profileId: 'collab-empty',
        larkAppId: 'cli_profile',
        content: '',
        byteLength: 0,
        hasEntry: true,
      });

      const list = await fetch(`${base}/api/role-profiles`);
      expect((await list.json()).profiles).toMatchObject([
        { profileId: 'collab-empty', entryCount: 1, hasCurrentBotEntry: true },
      ]);

      const applyNoExisting = await fetch(`${base}/api/role-profiles/collab-empty/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_empty', larkAppId: 'cli_profile' }),
      });
      expect(applyNoExisting.status).toBe(200);
      expect(await applyNoExisting.json()).toMatchObject({ ok: true, changed: false, deleted: false });

      const roleWrite = await fetch(`${base}/api/roles/oc_empty`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '# Existing role' }),
      });
      expect(roleWrite.status).toBe(200);

      const applyRefused = await fetch(`${base}/api/role-profiles/collab-empty/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_empty', larkAppId: 'cli_profile' }),
      });
      expect(applyRefused.status).toBe(409);
      expect((await applyRefused.json()).error).toBe('chat_role_exists');

      const applyForce = await fetch(`${base}/api/role-profiles/collab-empty/apply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chatId: 'oc_empty', larkAppId: 'cli_profile', force: true }),
      });
      expect(applyForce.status).toBe(200);
      expect(await applyForce.json()).toMatchObject({ ok: true, changed: true, deleted: true });

      const role = await fetch(`${base}/api/roles/oc_empty`);
      expect(await role.json()).toMatchObject({ chatId: 'oc_empty', content: null, hasRole: false });
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('reports `changed` so the dashboard only invalidates on real hasRole mutations', async () => {
    // The groups-matrix snapshot keys off `changed` to avoid busting its 30s
    // cache on no-op writes. A content PUT / real DELETE flip hasRole
    // (changed:true); an injectMode-only PUT and a delete-not-found do NOT
    // (changed:false) — otherwise the common inject-mode toggle would punch
    // through the cache and re-fan-out across every daemon.
    const prevDataDir = process.env.SESSION_DATA_DIR;
    const prevConfigDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-role-changed-ipc-'));
    config.session.dataDir = dataDir;
    setLarkAppId('cli_profile');
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      // Content PUT writes the role file → changed:true.
      const putContent = await fetch(`${base}/api/roles/oc_changed`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '# Role\nhello' }),
      });
      expect(putContent.status).toBe(200);
      expect(await putContent.json()).toMatchObject({ ok: true, changed: true });

      // injectMode-only PUT touches just the .meta.json sidecar → changed:false.
      const putMode = await fetch(`${base}/api/roles/oc_changed`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ injectMode: 'once' }),
      });
      expect(putMode.status).toBe(200);
      expect(await putMode.json()).toMatchObject({ ok: true, changed: false });

      // DELETE that removed the existing file → changed:true.
      const delExisting = await fetch(`${base}/api/roles/oc_changed`, { method: 'DELETE' });
      expect(delExisting.status).toBe(200);
      expect(await delExisting.json()).toMatchObject({ ok: true, existed: true, changed: true });

      // DELETE with nothing to remove → changed:false.
      const delMissing = await fetch(`${base}/api/roles/oc_changed`, { method: 'DELETE' });
      expect(delMissing.status).toBe(200);
      expect(await delMissing.json()).toMatchObject({ ok: true, existed: false, changed: false });
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      config.session.dataDir = prevConfigDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('core-only public routes + readiness barrier (behavioral)', () => {
  afterEach(async () => {
    __testOnly_resetCoreOnlyReadiness();
    if (handle) { await handle.close(); handle = null; }
  });

  it('recovers a committed final answer on a cold trigger-result poll', async () => {
    const previousDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'async-result-repair-'));
    config.session.dataDir = dataDir;
    const ref = { appId: 'cli_repair', sessionId: 'repair-session' };
    setLarkAppId(ref.appId);
    setIpcAuthSecret(TEST_IPC_SECRET);
    const session = vi.spyOn(sessionStore, 'getSession').mockReturnValue({
      sessionId: ref.sessionId, larkAppId: ref.appId, status: 'active',
    } as Session);
    try {
      const contracts = sessionContractStore(dataDir, ref.appId);
      contracts.ensure(ref);
      const admit = (turnId: string, attempt?: number) => {
        asyncTriggerStore.recordPending(ref.sessionId, turnId, 1000, ref.appId);
        return contracts.admitExecution(ref, turnId, attempt).ref;
      };
      const done = admit('done', 1);
      const ambiguous = admit('retry', 1);
      contracts.admitExecution(ref, 'retry', 2);
      asyncTriggerStore.recordPending(ref.sessionId, 'parked', 1000, ref.appId);
      asyncTriggerStore.recordSteerParked(ref.sessionId, 'parked', 'done', 1100, ref.appId);
      const partial = admit('partial');
      for (const execution of [done, ambiguous, partial]) {
        contracts.apply(ref, { type: 'execution_output', execution,
          output: { availability: 'available', content: execution.turnId + ' answer',
            completeness: execution === partial ? 'partial' : 'final' } });
        contracts.apply(ref, { type: 'execution_terminal', execution, status: 'succeeded', evidence: 'native_terminal' });
      }
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = '/api/sessions/repair-session/trigger-result';
      const poll = async (turnId: string) => {
        const response = await fetch(`http://127.0.0.1:${handle!.port}${path}?triggerId=${turnId}`, {
          headers: trustedHostHeaders('GET', path, handle!.port),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      for (const turnId of ['retry', 'partial']) expect(await poll(turnId)).toMatchObject({ state: 'running' });
      expect(await poll('parked')).toMatchObject({ state: 'completed', output: { content: 'done answer' } });
      const result = await poll('done');
      expect(result).toMatchObject({ state: 'completed', triggerId: 'done', output: { content: 'done answer' } });
      expect(asyncTriggerStore.lookupStrict(ref.sessionId, 'done')?.result).toMatchObject({
        status: 'completed', content: 'done answer', createdAt: 1000,
      });
      expect(await poll('done')).toEqual(result);
      expect(asyncTriggerStore.lookupStrict(ref.sessionId)?.triggerId).toBe('partial');
    } finally {
      session.mockRestore();
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.each(['fresh', 'turn'] as const)('recovers a canonical primary %s answer on a cold poll without a lease', async kind => {
    const previousDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), `async-primary-${kind}-repair-`));
    config.session.dataDir = dataDir;
    const ref = { appId: `cli_primary_${kind}_repair`, sessionId: `primary-${kind}-repair-session` };
    const turnId = `${kind}-committed-turn`;
    const canonicalContent = `canonical ${kind} answer`;
    const workflowTurnId = `${kind}-workflow-turn`;
    const workflowContent = `canonical ${kind} workflow answer`;
    setLarkAppId(ref.appId);
    setIpcAuthSecret(TEST_IPC_SECRET);
    const contracts = sessionContractStore(dataDir, ref.appId);
    contracts.ensure(ref);
    if (kind === 'turn') {
      const previous = contracts.admitExecution(ref, 'previous-committed-turn').ref;
      contracts.apply(ref, { type: 'execution_output', execution: previous,
        output: { availability: 'available', content: 'previous answer', completeness: 'final' } });
      contracts.apply(ref, { type: 'execution_terminal', execution: previous, status: 'succeeded', evidence: 'native_terminal' });
    }
    // This is the local Session mirror left behind when the old process exited
    // after the canonical commit but before updating its in-memory checkpoint.
    const staleSessionSnapshot = contracts.snapshot(ref);
    for (const [id, content] of [[turnId, canonicalContent], [workflowTurnId, workflowContent]] as const) {
      const execution = contracts.admitExecution(ref, id).ref;
      contracts.apply(ref, { type: 'execution_output', execution,
        output: { availability: 'available', content, completeness: 'final' } });
      contracts.apply(ref, { type: 'execution_terminal', execution, status: 'succeeded', evidence: 'native_terminal' });
    }
    const canonicalSnapshot = contracts.snapshot(ref);
    // A primary recovery must not substitute divergent local execution rows.
    for (const [id, content] of [[turnId, canonicalContent], [workflowTurnId, workflowContent]] as const) {
      const execution = contracts.admitExecution(ref, id).ref;
      contracts.apply(ref, { type: 'execution_output', execution,
        output: { availability: 'available', content: content.replace('canonical', 'local'), completeness: 'final' } });
    }

    const baseSession = {
      sessionId: ref.sessionId, larkAppId: ref.appId, status: 'active', chatId: `oc_primary_${kind}`,
      rootMessageId: `om_primary_${kind}`, scope: 'thread', chatType: 'group', title: `${kind} primary repair`,
      createdAt: new Date(1000).toISOString(),
    } as const;
    const coordinator = new SqliteDurableCoordinationStore(join(dataDir, 'primary.sqlite'));
    const facade = createDurableSessionFacade({ store: coordinator, ownerId: `old-${kind}` });
    const session = vi.spyOn(sessionStore, 'getSession').mockReturnValue({
      ...baseSession, sessionRuntimeContract: staleSessionSnapshot,
    } as Session);
    try {
      await admitDurableLarkSession({ facade,
        message: { eventType: 'lark.im.message.receive_v1', eventId: `im.message.receive_v1:${ref.appId}:om_primary_${kind}`,
          partitionKey: `lark-message-routing:${ref.appId}:oc_primary_${kind}`, larkAppId: ref.appId,
          messageId: `om_primary_${kind}`, attempts: 1, data: {} },
        session: { ...baseSession, sessionRuntimeContract: canonicalSnapshot } as Session });
      registerSessionContractPrimary(ref.appId, facade, () => {}, coordinator);
      const canonical = canonicalPrimarySession(await coordinator.readSession(
        sessionKey(storedSessionAnchorId(baseSession), ref.appId)));
      const committed = canonical?.sessionRuntimeContract?.tables.entities
        .map(row => JSON.parse(String(row.value)))
        .find(value => value.ref?.turnId === turnId);
      expect(committed).toMatchObject({ phase: 'succeeded', output: { content: canonicalContent } });

      // No fresh idempotencyKey or turnIdempotencyKey lease exists: polling is
      // the only path that can recover these committed answers.
      asyncTriggerStore.recordPending(ref.sessionId, turnId, 1000, ref.appId);
      asyncTriggerStore.recordPending(ref.sessionId, workflowTurnId, 1001, ref.appId);

      // The synchronous workflow poller must schedule its own canonical repair;
      // do not let an earlier HTTP poll mask the old bypass.
      expect(productionWorkflowDraftClarifier().result(ref.sessionId, workflowTurnId))
        .toMatchObject({ state: 'running' });
      await vi.waitFor(() => {
        expect(productionWorkflowDraftClarifier().result(ref.sessionId, workflowTurnId))
          .toMatchObject({ state: 'completed', content: workflowContent });
      }, { timeout: 2000, interval: 10 });

      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = `/api/sessions/${ref.sessionId}/trigger-result`;
      const poll = async () => {
        const response = await fetch(`http://127.0.0.1:${handle!.port}${path}?triggerId=${turnId}`, {
          headers: trustedHostHeaders('GET', path, handle!.port),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      const result = await poll();
      expect(result).toMatchObject({ state: 'completed', triggerId: turnId, output: { content: canonicalContent } });
      expect(asyncTriggerStore.lookupStrict(ref.sessionId, turnId)?.result).toMatchObject({
        status: 'completed', content: canonicalContent, createdAt: 1000,
      });
      expect(await poll()).toEqual(result);
    } finally {
      session.mockRestore();
      config.session.dataDir = previousDataDir;
      await facade.stop();
      await coordinator.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('recovers completed-empty only for a deliberate empty final output', async () => {
    const previousDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'async-empty-final-repair-'));
    config.session.dataDir = dataDir;
    const ref = { appId: 'cli_empty_final_repair', sessionId: 'empty-final-repair-session' };
    setLarkAppId(ref.appId);
    setIpcAuthSecret(TEST_IPC_SECRET);
    const contracts = sessionContractStore(dataDir, ref.appId);
    contracts.ensure(ref);
    for (const [turnId, availability] of [['empty', 'empty'], ['unavailable', 'unavailable']] as const) {
      const execution = contracts.admitExecution(ref, turnId).ref;
      contracts.apply(ref, { type: 'execution_output', execution,
        output: { availability, content: '', completeness: 'final' } });
      contracts.apply(ref, { type: 'execution_terminal', execution, status: 'succeeded', evidence: 'native_terminal' });
      asyncTriggerStore.recordPending(ref.sessionId, turnId, 1000, ref.appId);
    }
    const session = vi.spyOn(sessionStore, 'getSession').mockReturnValue({
      sessionId: ref.sessionId, larkAppId: ref.appId, status: 'active',
    } as Session);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = `/api/sessions/${ref.sessionId}/trigger-result`;
      const poll = async (turnId: string) => {
        const response = await fetch(`http://127.0.0.1:${handle!.port}${path}?triggerId=${turnId}`, {
          headers: trustedHostHeaders('GET', path, handle!.port),
        });
        expect(response.status).toBe(200);
        return response.json();
      };
      expect(await poll('empty')).toMatchObject({ state: 'completed', output: { content: '' } });
      expect(asyncTriggerStore.lookupStrict(ref.sessionId, 'empty')?.result).toMatchObject({
        status: 'completed', content: '',
      });
      expect(await poll('unavailable')).toMatchObject({ state: 'running' });
    } finally {
      session.mockRestore();
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('supersedes exact pending triggers through authenticated IPC and converges the next poll', async () => {
    const previousDataDir = config.session.dataDir;
    const dataDir = mkdtempSync(join(tmpdir(), 'supersede-ipc-'));
    config.session.dataDir = dataDir;
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('cli_supersede');
    const results = new Map([['old', { status: 'pending', createdAt: 1000 }]]);
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 'supersede-session', chatId: 'oc_test', larkAppId: 'cli_supersede', status: 'active' },
      asyncTriggerResults: results,
    } as any);
    try {
      asyncTriggerStore.recordPending('supersede-session', 'old', 1000, 'cli_supersede');
      asyncTriggerStore.recordPending('supersede-session', 'new', 2000, 'cli_supersede');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const base = `http://127.0.0.1:${handle.port}/api/sessions/supersede-session/trigger-result`;
      const post = (predecessorTriggerId = 'old') => fetch(`${base}/supersede`, {
        method: 'POST', headers: { ...trustedHostHeaders('POST', '/api/sessions/supersede-session/trigger-result/supersede', handle!.port), 'Content-Type': 'application/json' },
        body: JSON.stringify({ predecessorTriggerId, successorTriggerId: 'new' }),
      });
      let response = await post();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'successor_not_completed' });
      asyncTriggerStore.recordCompleted('supersede-session', 'new', 'done', 3000, 'cli_supersede');
      response = await post();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ state: 'superseded', alreadyTerminal: false });
      expect(results.has('old')).toBe(false);
      response = await post();
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ alreadyTerminal: true });
      const poll = await fetch(`${base}?triggerId=old`, { headers: trustedHostHeaders('GET', '/api/sessions/supersede-session/trigger-result', handle!.port) });
      expect(poll.status).toBe(200);
      expect(await poll.json()).toMatchObject({ state: 'failed' });
      response = await post('missing');
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'predecessor_not_pending' });
    } finally {
      findSpy.mockRestore();
      config.session.dataDir = previousDataDir;
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('allowlists trigger/trigger-result/insight/exact-interrupt (no HMAC), everything else still 401', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    setCoreOnlyReady(); // past the readiness barrier for this case
    const base = `http://127.0.0.1:${handle.port}`;
    // Allowlisted (no auth header) → must NOT be 401 (reaches handler: 400 bad-shape / 200 / 404).
    const trig = await fetch(`${base}/api/trigger`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(trig.status).not.toBe(401);
    const actorBody = JSON.stringify({
      actor: 'owner', source: { type: 'webhook' },
      target: { kind: 'turn', botId: 'local_smoke', sessionId: 'fixture-session' },
      instruction: 'Continue the tests',
      envelope: { sourceName: 'Example client', format: 'text', trusted: false },
    });
    const actorHeaders = { 'content-type': 'application/json' };
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const publicActor = await fetch(`${base}/api/trigger`, { method: 'POST', headers: actorHeaders, body: actorBody });
      expect(publicActor.status).toBe(403);
      expect(await publicActor.json()).toMatchObject({ errorCode: 'actor_not_allowed' });
      const unsigned = await fetch(`${base}/api/trigger/owner`, { method: 'POST', headers: actorHeaders, body: actorBody });
      expect(unsigned.status).toBe(401);
      const signed = await fetch(`${base}/api/trigger/owner`, {
        method: 'POST',
        headers: { ...actorHeaders, ...trustedHostHeaders('POST', '/api/trigger/owner', handle!.port) },
        body: actorBody,
      });
      expect(signed.status).toBe(403);
      expect(await signed.json()).toMatchObject({ errorCode: 'owner_unresolved' });
      const unionBody = JSON.stringify({ ...JSON.parse(actorBody), actorUnionId: 'on_fixture_owner' });
      const unsignedUnion = await fetch(`${base}/api/trigger/owner-union`, { method: 'POST', headers: actorHeaders, body: unionBody });
      expect(unsignedUnion.status).toBe(401);
      const signedUnion = (body: string) => fetch(`${base}/api/trigger/owner-union`, {
        method: 'POST',
        headers: { ...actorHeaders, ...trustedHostHeaders('POST', '/api/trigger/owner-union', handle!.port) },
        body,
      });
      const withoutUnion = await signedUnion(actorBody);
      expect(withoutUnion.status).toBe(403);
      expect(await withoutUnion.json()).toMatchObject({ errorCode: 'actor_not_allowed' });
      const withUnion = await signedUnion(unionBody);
      expect(withUnion.status).toBe(403);
      expect(await withUnion.json()).toMatchObject({ errorCode: 'owner_unresolved' });
      const publicUnion = await fetch(`${base}/api/trigger`, { method: 'POST', headers: actorHeaders, body: unionBody });
      expect(publicUnion.status).toBe(403);
      expect(await publicUnion.json()).toMatchObject({ errorCode: 'actor_not_allowed' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
    const tr = await fetch(`${base}/api/sessions/nope/trigger-result`);
    expect(tr.status).not.toBe(401);
    const ins = await fetch(`${base}/api/sessions/nope/insight?detail=conversation`);
    expect(ins.status).not.toBe(401);
    const interrupt = await fetch(`${base}/api/sessions/nope/turns/trg/interrupt`, { method: 'POST' });
    expect(interrupt.status).not.toBe(401);
    // NOT allowlisted (no auth header) → 401.
    const supersede = await fetch(`${base}/api/sessions/nope/trigger-result/supersede`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(supersede.status).toBe(401);
    expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
    expect((await fetch(`${base}/api/asks/pending`)).status).toBe(401);
    // /api/asks/answer is deliberately excluded from the allowlist → 401.
    expect((await fetch(`${base}/api/asks/answer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"askId":"x","selections":[]}' })).status).toBe(401);
  });

  const workingDirTriggerBody = JSON.stringify({
    source: { type: 'webhook' },
    target: { kind: 'turn', botId: 'local_smoke', sessionId: 'fixture-session' },
    instruction: 'Run the analysis',
    envelope: { sourceName: 'Example client', format: 'text', trusted: false },
    options: { workingDir: '/tmp' },
  });

  it('refuses options.workingDir on the unauthenticated core-only public trigger route', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    setCoreOnlyReady();
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: workingDirTriggerBody,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ errorCode: 'working_dir_not_allowed' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it('lets a trusted-host trigger carry options.workingDir past the gate into session routing', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...trustedHostHeaders('POST', '/api/trigger/host', handle.port) },
        body: workingDirTriggerBody,
      });
      // Past the gate the request reaches session routing; this fixture has no
      // registered bot, so routing itself fails there.
      expect(response.status).not.toBe(403);
      expect(await response.json()).not.toMatchObject({ errorCode: 'working_dir_not_allowed' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it.each([
    { header: '1', admitted: true },
    { header: undefined, admitted: false },
  ])('admits options.workingDir on the connector-agent route only with the webhook working-directory header ($header)', async ({ header, admitted }) => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger/webhook-agent`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...trustedHostHeaders('POST', '/api/trigger/webhook-agent', handle.port),
          ...(header ? { [WEBHOOK_WORKING_DIR_HEADER]: header } : {}),
        },
        body: JSON.stringify({
          trigger: { ...JSON.parse(workingDirTriggerBody), source: { type: 'webhook', connectorId: 'conn_workdir' } },
          agent: { kind: 'cli', selectionKey: 'codex' },
        }),
      });
      if (admitted) {
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ errorCode: 'trigger_failed', error: 'Bot not registered: local_smoke' });
      } else {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ errorCode: 'working_dir_not_allowed' });
      }
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it.each([
    { header: '1', admitted: true },
    { header: undefined, admitted: false },
  ])('admits the versioned webhook working-directory route only with its trusted marker ($header)', async ({ header, admitted }) => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    const path = '/api/trigger/webhook-working-dir';
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...trustedHostHeaders('POST', path, handle.port),
          ...(header ? { [WEBHOOK_WORKING_DIR_HEADER]: header } : {}),
        },
        body: JSON.stringify({
          trigger: JSON.parse(workingDirTriggerBody),
          webhookWorkingDir: { deferred: true, root: '/tmp' },
        }),
      });
      if (admitted) {
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ errorCode: 'trigger_failed', error: 'Bot not registered: local_smoke' });
      } else {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ errorCode: 'working_dir_not_allowed' });
      }
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it.each([
    { header: '1', expected: 400 },
    { header: undefined, expected: 403 },
  ])('requires the trusted marker and never treats an explicit null deferred candidate as absent ($header)', async ({ header, expected }) => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    registerBot({ larkAppId: 'local_smoke', larkAppSecret: 'fixture', cliId: 'codex', workingDir: process.cwd() });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    const path = '/api/trigger/webhook-working-dir';
    const trigger = JSON.parse(workingDirTriggerBody);
    delete trigger.options.workingDir;
    trigger.source = { type: 'webhook', connectorId: 'conn_workdir' };
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...trustedHostHeaders('POST', path, handle.port),
          ...(header ? { [WEBHOOK_WORKING_DIR_HEADER]: header } : {}),
        },
        body: JSON.stringify({
          trigger,
          agent: { kind: 'cli', selectionKey: 'codex' },
          webhookWorkingDir: { deferred: true, root: '/tmp', candidate: null },
        }),
      });
      expect(response.status).toBe(expected);
      expect(await response.json()).toMatchObject(expected === 400
        ? { errorCode: 'bad_request', error: 'workingDir must be an absolute path' }
        : { errorCode: 'working_dir_not_allowed' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it.each([
    { header: '1', admitted: true },
    { header: undefined, admitted: false },
  ])('admits options.workingDir on the verified-user route only with the webhook working-directory header ($header)', async ({ header, admitted }) => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    const path = '/api/trigger/webhook-user';
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...trustedHostHeaders('POST', path, handle.port),
          ...(header ? { [WEBHOOK_WORKING_DIR_HEADER]: header } : {}),
        },
        body: JSON.stringify({
          ...JSON.parse(workingDirTriggerBody),
          runAs: 'person@example.com',
          source: { type: 'webhook', connectorId: 'conn_workdir' },
          envelope: { format: 'botmux.webhook.v1', sourceName: 'fixture', trusted: false },
        }),
      });
      if (admitted) {
        expect(response.status).toBe(500);
        expect(await response.json()).toMatchObject({ errorCode: 'trigger_failed', error: 'Bot not registered: local_smoke' });
      } else {
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ errorCode: 'working_dir_not_allowed' });
      }
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it('ignores the webhook working-directory header on the unauthenticated core-only trigger route', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    setCoreOnlyReady();
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [WEBHOOK_WORKING_DIR_HEADER]: '1' },
        body: workingDirTriggerBody,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ errorCode: 'working_dir_not_allowed' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  const runAsTriggerBody = JSON.stringify({
    runAs: 'ou_person',
    source: { type: 'webhook' },
    target: { kind: 'turn', botId: 'local_smoke', sessionId: 'fixture-session' },
    instruction: 'Run the analysis',
    envelope: { sourceName: 'Example client', format: 'text', trusted: false },
  });

  const envTriggerBody = JSON.stringify({
    source: { type: 'webhook' },
    target: { kind: 'turn', botId: 'local_smoke' },
    instruction: 'Run the analysis',
    envelope: { sourceName: 'Example client', format: 'text', trusted: false },
    options: { asyncReturnSessionId: true, env: { PROVIDER_API_KEY: 'fixture-credential', PROVIDER_REGION: 'example' } },
  });

  it('refuses runAs on the unauthenticated core-only public trigger route', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    setCoreOnlyReady();
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: runAsTriggerBody,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ errorCode: 'run_as_not_allowed' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it('lets a trusted-host trigger carry runAs past the gate into session routing', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...trustedHostHeaders('POST', '/api/trigger/host', handle.port) },
        body: runAsTriggerBody,
      });
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ errorCode: 'trigger_failed', error: 'Bot not registered: local_smoke' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it.each([
    ['workingDir', workingDirTriggerBody, 'working_dir_not_allowed'],
    ['runAs', runAsTriggerBody, 'run_as_not_allowed'],
    ['env', envTriggerBody, 'trigger_env_not_allowed'],
  ] as const)('rejects %s on the legacy ordinary route even with a trusted-host signature', async (_field, body, errorCode) => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...trustedHostHeaders('POST', '/api/trigger', handle.port) },
        body,
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ errorCode });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it('rejects an invalid options.env map on the trusted-host trigger route with 400', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...trustedHostHeaders('POST', '/api/trigger/host', handle.port) },
        body: JSON.stringify({
          source: { type: 'webhook' },
          target: { kind: 'turn', botId: 'local_smoke' },
          instruction: 'Run the analysis',
          envelope: { sourceName: 'Example client', format: 'text', trusted: false },
          options: { asyncReturnSessionId: true, env: { CODEX_HOME: '/invalid' } },
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ errorCode: 'bad_request' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it.each([
    ['unresolved', 'run_as_unresolved'],
    ['not_allowed', 'run_as_not_allowed'],
  ] as const)('answers 403 %s when the trusted-host runAs admission refuses the person', async (reason, errorCode) => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    registerBot({ larkAppId: 'local_smoke', larkAppSecret: 'fixture', cliId: 'codex', workingDir: process.cwd() });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const admission = vi.spyOn(runAsModule, 'resolveRunAs').mockResolvedValue({ ok: false, reason });
    const inChat = vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
    const previousSessions = workerPool.getActiveSessionsRegistry();
    const ds: any = { larkAppId: 'local_smoke', chatId: 'oc_runas_chat', chatType: 'group', scope: 'thread',
      session: { sessionId: 'runas-session', status: 'active', chatId: 'oc_runas_chat' } };
    workerPool.setActiveSessionsRegistry(new Map([['oc_runas_chat:thread', ds]]));
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger/host`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...trustedHostHeaders('POST', '/api/trigger/host', handle.port) },
        body: JSON.stringify({ ...JSON.parse(runAsTriggerBody), target: { kind: 'turn', botId: 'local_smoke', sessionId: 'runas-session' } }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ errorCode });
      expect(admission).toHaveBeenCalledWith('local_smoke', 'oc_runas_chat', 'ou_person');
    } finally {
      admission.mockRestore();
      inChat.mockRestore();
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it.each([
    { endpoint: 'webhook-user', scope: '["oc_runas_chat"]', signed: true, expected: 403, identityOnly: true, errorCode: 'run_as_unresolved' },
    { endpoint: 'webhook-user', scope: undefined, signed: true, expected: 403, identityOnly: false, errorCode: 'run_as_not_allowed' },
    { endpoint: 'host', scope: '[]', signed: true, expected: 403, identityOnly: false, errorCode: 'run_as_not_allowed' },
    { endpoint: 'webhook-user', scope: '[]', signed: false, expected: 401, identityOnly: false, errorCode: undefined },
    { endpoint: 'webhook-user', scope: '[1]', signed: true, expected: 400, identityOnly: false, errorCode: 'bad_request' },
    { endpoint: 'webhook-user', scope: '["oc_elsewhere"]', signed: true, expected: 403, identityOnly: false, errorCode: 'chat_not_allowed' },
  ])('keeps connector admission on the authenticated scoped webhook route ($endpoint, $scope, $signed)', async ({ endpoint, scope, signed, expected, identityOnly, errorCode }) => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    registerBot({ larkAppId: 'local_smoke', larkAppSecret: 'fixture', cliId: 'codex', workingDir: process.cwd() });
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    const ordinary = vi.spyOn(runAsModule, 'resolveRunAs').mockResolvedValue({ ok: false, reason: 'not_allowed' });
    const webhook = vi.spyOn(runAsModule, 'resolveWebhookUserIdentity').mockResolvedValue({ ok: false, reason: 'unresolved' });
    const inChat = vi.spyOn(groupsStore, 'botInChat').mockResolvedValue(true);
    const previousSessions = workerPool.getActiveSessionsRegistry();
    const ds: any = { larkAppId: 'local_smoke', chatId: 'oc_runas_chat', chatType: 'group', scope: 'thread',
      session: { sessionId: 'runas-session', status: 'active', chatId: 'oc_runas_chat' } };
    workerPool.setActiveSessionsRegistry(new Map([['oc_runas_chat:thread', ds]]));
    const path = `/api/trigger/${endpoint}`;
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
        method: 'POST', headers: {
          'content-type': 'application/json',
          ...(signed ? trustedHostHeaders('POST', path, handle.port) : {}),
          ...(scope === undefined ? {} : { 'x-botmux-daemon-webhook-chat-scope': scope }),
        },
        body: JSON.stringify({ ...JSON.parse(runAsTriggerBody), source: { type: 'webhook', connectorId: 'conn_verified' },
          envelope: { format: 'botmux.webhook.v1', sourceName: 'fixture', trusted: false },
          target: { kind: 'turn', botId: 'local_smoke', sessionId: 'runas-session' } }),
      });
      expect(response.status).toBe(expected);
      const result = await response.json();
      if (errorCode) expect(result).toMatchObject({ errorCode });
      else expect(result).toMatchObject({ error: 'unauthorized' });
      if (identityOnly) {
        expect(webhook).toHaveBeenCalledWith('local_smoke', 'ou_person');
        expect(ordinary).not.toHaveBeenCalled();
      } else {
        expect(webhook).not.toHaveBeenCalled();
        if (errorCode === 'run_as_not_allowed') expect(ordinary).toHaveBeenCalledTimes(1);
        else expect(ordinary).not.toHaveBeenCalled();
      }
    } finally {
      ordinary.mockRestore(); webhook.mockRestore(); inChat.mockRestore();
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it('rejects an unsigned owner IPC request before owner resolution without outer auth', async () => {
    setLarkAppId('cli_owner_without_outer_auth');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const previousSessions = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map());
    try {
      const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger/owner`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          actor: 'owner', source: { type: 'webhook' },
          target: { kind: 'turn', botId: 'cli_owner_without_outer_auth', sessionId: 'fixture-session' },
          instruction: 'Continue the tests',
          envelope: { sourceName: 'Example client', format: 'text', trusted: false },
        }),
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ errorCode: 'actor_not_allowed' });
    } finally {
      workerPool.setActiveSessionsRegistry(previousSessions ?? new Map());
    }
  });

  it('readiness barrier: control routes AND /healthz return 503 until ready, without a healthz pre-check', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    armCoreOnlyReadinessGate(); // armed, NOT ready
    const base = `http://127.0.0.1:${handle.port}`;
    // Directly hit a control route WITHOUT probing /healthz first — must be 503.
    const early = await fetch(`${base}/api/trigger`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(early.status).toBe(503);
    expect((await early.json()).status).toBe('starting');
    // /healthz also reports starting.
    const h = await fetch(`${base}/healthz`);
    expect(h.status).toBe(503);
    expect((await h.json()).status).toBe('starting');
    // After release: healthz 200 and the control route reaches its handler (not 503).
    setCoreOnlyReady();
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    const afterReady = await fetch(`${base}/api/trigger`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(afterReady.status).not.toBe(503);
  });

  it('does NOT gate a normal (non-core-only) server: /healthz is unconditional 200', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' }); // no coreOnlyPublicRoutes
    // Even if some other test armed the gate, a server without coreOnlyPublicRoutes
    // never 503s its control routes (they require HMAC anyway); /healthz stays 200
    // because the gate is only consulted for the core-only public surface.
    const res = await fetch(`http://127.0.0.1:${handle.port}/healthz`);
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  // Form C: trigger-result carries a read-only web-terminal URL while a live
  // worker terminal exists, so an async caller (riff's task-runner) can open
  // the visible CLI TUI in the sandbox browser.
  it('trigger-result exposes readOnlyUrl + viewToken when a live worker terminal is up (core-only)', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    setCoreOnlyReady();
    const prevCoreOnly = process.env.BOTMUX_CORE_ONLY;
    process.env.BOTMUX_CORE_ONLY = '1';
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-term', chatId: 'http_async_x', larkAppId: 'local_smoke', status: 'open' },
      chatId: 'http_async_x',
      larkAppId: 'local_smoke',
      workerPort: 4321,
      workerToken: 'write-tok',
      workerViewToken: 'view-cap-abc',
      workerCardViewToken: 'card-view-cap-abc',
      asyncTriggerResults: new Map(),
    } as any);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-term/trigger-result`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(typeof body.readOnlyUrl).toBe('string');
      // Carries the read capability inline, NOT the write token.
      expect(body.readOnlyUrl).toContain('viewToken=view-cap-abc');
      expect(body.readOnlyUrl).not.toContain('card-view-cap-abc');
      expect(body.readOnlyUrl).not.toContain('write-tok');
      expect(body.viewToken).toBe('view-cap-abc');
    } finally {
      if (prevCoreOnly === undefined) delete process.env.BOTMUX_CORE_ONLY;
      else process.env.BOTMUX_CORE_ONLY = prevCoreOnly;
      findSpy.mockRestore();
    }
  });

  // codex review concern #1: the readOnlyUrl/viewToken attach must be gated to
  // core-only. On a normal/mixed fleet trigger-result must NEVER mint a terminal
  // read-capability into the poll response — even with a live worker terminal —
  // or an HMAC-authed trigger caller would gain a view token the route never
  // historically handed out (tokens are minted only on explicit /write-link).
  it('trigger-result does NOT expose readOnlyUrl on a NON-core-only fleet even with a live worker terminal', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    const prevCoreOnly = process.env.BOTMUX_CORE_ONLY;
    delete process.env.BOTMUX_CORE_ONLY; // normal fleet
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-fleet', chatId: 'oc_real_chat', larkAppId: 'local_smoke', status: 'open' },
      chatId: 'oc_real_chat',
      larkAppId: 'local_smoke',
      workerPort: 4321,               // live worker terminal present …
      workerToken: 'write-tok',
      workerViewToken: 'view-cap-abc',
      asyncTriggerResults: new Map(),
    } as any);
    // Normal fleet: default server (no coreOnlyPublicRoutes) — trigger-result
    // is HMAC-gated; authorize with the same unbound token the write-link tests
    // use so the request reaches the handler.
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-fleet/trigger-result`, { headers: tokenAuthHeaders() });
      expect(res.status).toBe(200);
      const body = await res.json();
      // … but NO terminal capability is leaked into the poll response.
      expect(body.readOnlyUrl).toBeUndefined();
      expect(body.viewToken).toBeUndefined();
    } finally {
      if (prevCoreOnly === undefined) delete process.env.BOTMUX_CORE_ONLY;
      else process.env.BOTMUX_CORE_ONLY = prevCoreOnly;
      findSpy.mockRestore();
    }
  });

  it('trigger-result omits readOnlyUrl when the live session has no worker terminal yet (core-only)', async () => {
    setIpcAuthSecret(TEST_IPC_SECRET);
    setLarkAppId('local_smoke');
    setCoreOnlyReady();
    const prevCoreOnly = process.env.BOTMUX_CORE_ONLY;
    process.env.BOTMUX_CORE_ONLY = '1';
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue({
      session: { sessionId: 's-noterm', chatId: 'http_async_y', larkAppId: 'local_smoke', status: 'open' },
      chatId: 'http_async_y',
      larkAppId: 'local_smoke',
      workerPort: null,          // worker web server not up yet
      workerViewToken: null,
      asyncTriggerResults: new Map(),
    } as any);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true, coreOnlyPublicRoutes: true });
    try {
      const res = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/s-noterm/trigger-result`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.readOnlyUrl).toBeUndefined();
      expect(body.viewToken).toBeUndefined();
    } finally {
      if (prevCoreOnly === undefined) delete process.env.BOTMUX_CORE_ONLY;
      else process.env.BOTMUX_CORE_ONLY = prevCoreOnly;
      findSpy.mockRestore();
    }
  });
});

describe('group default model configuration', () => {
  it('validates, saves, reads back and clears the exact group on the current bot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'group-model-ipc-'));
    const configPath = join(dir, 'bots.json');
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: 'app-models', larkAppSecret: 'test', cliId: 'codex', serviceTier: 'priority' }]));
      loadBotConfigs().forEach(c => registerBot(c));
      setLarkAppId('app-models');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const put = (body: unknown) => fetch(`http://127.0.0.1:${handle!.port}/api/group-default-models/oc_model`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const models = { codex: { model: 'gpt-5.6-sol', reasoningEffort: 'ultra' }, 'claude-code': 'sonnet' };
      const saved = await put(models);
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({ ok: true, models });
      expect(getBot('app-models').config.groupDefaultModels?.oc_model?.codex).toEqual(models.codex);
      expect(getBot('app-models').config.cliId).toBe('codex');
      const list = vi.spyOn(groupsStore, 'listChats').mockResolvedValue([{ chatId: 'oc_model', name: 'Example', chatMode: 'topic' }] as any);
      const chats = await (await fetch(`http://127.0.0.1:${handle.port}/api/groups`)).json();
      expect(chats.chats[0].defaultModels).toEqual(models);
      expect(chats.chats[0].agentCliId).toBe('codex');
      expect(chats.chats[0].agentServiceTier).toBe('priority');
      list.mockRestore();
      const before = readFileSync(configPath, 'utf8');
      expect((await put({ opencode: 'flash' })).status).toBe(400);
      expect((await put(null)).status).toBe(400);
      expect((await put({codex:{model:'gpt-5.5',reasoningEffort:'ultra'}})).status).toBe(400);
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect((await put({})).status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].groupDefaultModels).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps a group Codex serviceTier catalog rejection to 400 and leaves config untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'group-tier-ipc-'));
    const configPath = join(dir, 'bots.json');
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: 'app-group-tier', larkAppSecret: 'test', cliId: 'codex' }]));
      loadBotConfigs().forEach(c => registerBot(c));
      setLarkAppId('app-group-tier');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const putTier = (body: unknown) => fetch(`http://127.0.0.1:${handle!.port}/api/group-default-models/oc_tier`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });

      vi.mocked(validateCodexServiceTier).mockResolvedValueOnce({ ok: false, error: 'not_supported_by_model' });
      const rejected = await putTier({ codex: { model: 'gpt-6.2-astra', serviceTier: 'ultrafast' } });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({ ok: false, reason: 'service_tier_not_supported_by_model' });
      expect(readFileSync(configPath, 'utf8')).not.toContain('oc_tier');

      // Explicit default skips the non-default catalog gate and persists.
      const acceptedDefault = await putTier({ codex: { serviceTier: 'default' } });
      expect(acceptedDefault.status).toBe(200);
      expect(await acceptedDefault.json()).toMatchObject({ ok: true });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].groupDefaultModels.oc_tier.codex)
        .toEqual({ serviceTier: 'default' });
    } finally {
      vi.mocked(validateCodexServiceTier).mockImplementation(async () => ({ ok: true }));
      if (previous === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('group serial input configuration', () => {
  it('validates, saves, reads back and clears the exact group on the current bot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'group-serial-ipc-'));
    const configPath = join(dir, 'bots.json');
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: 'app-serial', larkAppSecret: 'test', cliId: 'codex' }]));
      loadBotConfigs().forEach(c => registerBot(c));
      setLarkAppId('app-serial');
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const put = (body: unknown) => fetch(`http://127.0.0.1:${handle!.port}/api/group-serial-input/oc_model`, {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const list = vi.spyOn(groupsStore, 'listChats').mockResolvedValue([{ chatId: 'oc_model', name: 'Example', chatMode: 'topic' }] as any);
      const read = async () => (await (await fetch(`http://127.0.0.1:${handle!.port}/api/groups`)).json()).chats[0].serialInput;
      expect(await read()).toBe(false);
      expect((await put({ enabled: true })).status).toBe(200);
      expect(await read()).toBe(true);
      expect(getBot('app-serial').config.groupSerialInput?.oc_model).toBe(true);
      const before = readFileSync(configPath, 'utf8');
      for (const body of [null, {}, { enabled: 'false' }, []]) expect((await put(body)).status).toBe(400);
      expect(readFileSync(configPath, 'utf8')).toBe(before);
      expect((await put({ enabled: 'others' })).status).toBe(200);
      expect(await read()).toBe('others');
      expect((await put({ enabled: false })).status).toBe(200);
      expect(await read()).toBe(false);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0].groupSerialInput.oc_model).toBe(false);
      list.mockRestore();
    } finally {
      if (previous === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-idle-suspend-minutes — 空闲会话自动休眠 TTL', () => {
  it('is null by default, persists a positive integer, rejects non-positive values, and clears on null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-idle-ttl-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-idle-ttl-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'claude-code',
      }], null, 2));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;

      const initial = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(initial.idleSuspendMinutes).toBeNull();

      const set = await fetch(`${base}/api/bot-idle-suspend-minutes`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idleSuspendMinutes: 30 }),
      });
      expect(set.status).toBe(200);
      expect(await set.json()).toMatchObject({ ok: true, idleSuspendMinutes: 30 });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].idleSuspendMinutes).toBe(30);
      expect(getBot(appId).config.idleSuspendMinutes).toBe(30);
      expect((await (await fetch(`${base}/api/bot-default-oncall`)).json()).idleSuspendMinutes).toBe(30);

      for (const bad of [0, -1, 1.5, 'abc']) {
        const rejected = await fetch(`${base}/api/bot-idle-suspend-minutes`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ idleSuspendMinutes: bad }),
        });
        expect(rejected.status).toBe(400);
        expect(await rejected.json()).toMatchObject({ error: 'invalid_number' });
      }
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].idleSuspendMinutes).toBe(30);

      const clear = await fetch(`${base}/api/bot-idle-suspend-minutes`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idleSuspendMinutes: null }),
      });
      expect(clear.status).toBe(200);
      expect(await clear.json()).toMatchObject({ ok: true, idleSuspendMinutes: null });
      expect(JSON.parse(readFileSync(configPath, 'utf-8'))[0].idleSuspendMinutes).toBeUndefined();
      expect(getBot(appId).config.idleSuspendMinutes).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — tool result preference', () => {
  it('persists tool result visibility without changing CoT visibility', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-reply-modes-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-reply-modes-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex',
      }]));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-card-prefs`;
      for (const [patch, enabled] of [
        [{ thinkingCardToolResult: false }, true],
        [{ thinkingCardToolResult: true }, true],
      ] as const) {
        const result = await fetch(url, {
          method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
        });
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject({ ok: true, cotEnabled: enabled });
        expect(loadBotConfigs()[0].cotEnabled !== false).toBe(enabled);
        const stored = JSON.parse(readFileSync(configPath, 'utf8'))[0];
        if (patch.thinkingCardToolResult === false) {
          expect(stored.thinkingCardToolResult).toBe(false);
          expect(loadBotConfigs()[0].thinkingCardToolResult).toBe(false);
        } else {
          expect(stored).not.toHaveProperty('thinkingCardToolResult');
          expect(loadBotConfigs()[0].thinkingCardToolResult).toBeUndefined();
        }
      }
      expect(getBot(appId).config.thinkingCardToolResult).toBeUndefined();
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PUT /api/bot-card-prefs — unified card tool visibility', () => {
  it('persists replyCardShowTools false explicitly and deletes the key on true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-show-tools-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-show-tools-app';
    const prevBotsConfig = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{
        larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex', replyCardMode: 'unified',
      }]));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const url = `http://127.0.0.1:${handle.port}/api/bot-card-prefs`;

      const hidden = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replyCardShowTools: false }),
      });
      expect(hidden.status).toBe(200);
      expect(await hidden.json()).toMatchObject({ ok: true, replyCardShowTools: false });
      const storedHidden = JSON.parse(readFileSync(configPath, 'utf8'))[0];
      expect(storedHidden.replyCardShowTools).toBe(false);
      expect(loadBotConfigs()[0].replyCardShowTools).toBe(false);
      expect(getBot(appId).config.replyCardShowTools).toBe(false);

      const shown = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replyCardShowTools: true }),
      });
      expect(shown.status).toBe(200);
      expect(await shown.json()).toMatchObject({ ok: true, replyCardShowTools: true });
      const storedShown = JSON.parse(readFileSync(configPath, 'utf8'))[0];
      expect(storedShown).not.toHaveProperty('replyCardShowTools');
      expect(loadBotConfigs()[0].replyCardShowTools).toBeUndefined();
      expect(getBot(appId).config.replyCardShowTools).toBeUndefined();

      const badType = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replyCardShowTools: 'false' }),
      });
      expect(badType.status).toBe(400);

      for (const enabled of [true, false]) {
        const saved = await fetch(url, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ replyCardNativeCot: enabled }),
        });
        expect(saved.status).toBe(200);
        expect(await saved.json()).toMatchObject({ ok: true, replyCardNativeCot: enabled });
        expect(getBot(appId).config.replyCardNativeCot === true).toBe(enabled);
        expect(loadBotConfigs()[0].replyCardNativeCot === true).toBe(enabled);
      }
      const invalidNative = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ replyCardNativeCot: 'true' }),
      });
      expect(invalidNative.status).toBe(400);

      for (const showThinking of [false, true]) {
        const saved = await fetch(url, {
          method: 'PUT', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cotShowThinking: showThinking }),
        });
        expect(saved.status).toBe(200);
        expect(await saved.json()).toMatchObject({ ok: true, cotShowThinking: showThinking });
        expect(getBot(appId).config.cotShowThinking !== false).toBe(showThinking);
        const stored = loadBotConfigs()[0];
        if (!showThinking) expect(stored.cotShowThinking).toBe(false);
        else expect(stored.cotShowThinking).toBeUndefined();
      }
      const invalidShowThinking = await fetch(url, {
        method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cotShowThinking: 'false' }),
      });
      expect(invalidShowThinking.status).toBe(400);
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (prevBotsConfig === undefined) delete process.env.BOTS_CONFIG;
      else process.env.BOTS_CONFIG = prevBotsConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('host interaction context observation', () => {
  it('authenticates the real IPC route and reads current native talk policy', async () => {
    const app = 'cli_interaction_test';
    const sessionId = 'interaction-session';
    registerBot({ larkAppId: app, larkAppSecret: 'fixture-secret', allowedUsers: ['ou_owner'] });
    getBot(app).resolvedAllowedUsers = ['ou_owner'];
    const previous = workerPool.getActiveSessionsRegistry();
    workerPool.setActiveSessionsRegistry(new Map([['interaction', {
      larkAppId: app, chatType: 'group',
      session: { sessionId, larkAppId: app, status: 'active', chatId: 'oc_origin',
        scope: 'thread', rootMessageId: 'om_origin', ownerOpenId: 'ou_owner' },
    } as any]]));
    try {
      setLarkAppId(app); setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = `/api/sessions/${sessionId}/interaction-context`;
      const body = JSON.stringify({ larkAppId: app, chatId: 'oc_forged', ownerOpenId: 'ou_forged' });
      const denied = await requestJson(handle.port, path, { method: 'POST', body });
      expect(denied.status).toBe(401);
      const query = () => requestJson(handle!.port, path, { method: 'POST', body,
        headers: { ...trustedHostHeaders('POST', path, handle!.port), 'content-type': 'application/json' } });
      const permitted = await query();
      expect(permitted.status).toBe(200);
      expect(permitted.json.context).toMatchObject({ sessionId, ownerOpenId: 'ou_owner', actorOpenId: 'ou_owner',
        chatId: 'oc_origin', rootMessageId: 'om_origin', canTalk: true });
      getBot(app).config.allowedUsers = ['ou_other'];
      getBot(app).resolvedAllowedUsers = ['ou_other'];
      expect((await query()).json.context.canTalk).toBe(false);
      expect(permitted.bodyText).not.toContain('forged');
    } finally { workerPool.setActiveSessionsRegistry(previous ?? new Map()); }
  });
});

describe('PUT /api/bot-card-prefs — reply footer master and blocks', () => {
  it('validates booleans and preserves saved blocks while the master is disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dashboard-ipc-footer-'));
    const configPath = join(dir, 'bots.json');
    const appId = 'test-footer-app';
    const previous = process.env.BOTS_CONFIG;
    try {
      process.env.BOTS_CONFIG = configPath;
      writeFileSync(configPath, JSON.stringify([{ larkAppId: appId, larkAppSecret: 'secret', cliId: 'codex', brandLabel: 'KEEP', replyFooterModel: false }]));
      loadBotConfigs().forEach((c: any) => registerBot(c));
      setLarkAppId(appId);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}`;
      const save = (body: unknown) => fetch(`${base}/api/bot-card-prefs`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect((await save({ replyFooterSession: 'true' })).status).toBe(400);
      expect((await save({ replyFooterSession: true })).status).toBe(200);
      const disabled = await save({ replyFooterEnabled: false, replyFooterConsole: false, replyFooterEffortSource: false, replyFooterUsage: false, showReplyTiming: true });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toMatchObject({ ok: true, replyFooterEnabled: false, replyFooterSession: true, replyFooterConsole: false, replyFooterModel: false, replyFooterEffortSource: false, replyFooterUsage: false, showReplyTiming: true });
      expect((await save({ replyFooterConsole: 'false' })).status).toBe(400);
      expect((await save({ replyFooterEffortSource: 'false' })).status).toBe(400);
      const invalid = await save({ replyFooterEnabled: 'true', replyFooterModel: true });
      expect(invalid.status).toBe(400);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).toMatchObject({ replyFooterEnabled: false, replyFooterConsole: false, replyFooterModel: false });
      const enabled = await save({ replyFooterEnabled: true });
      expect(enabled.status).toBe(200);
      const readback = await (await fetch(`${base}/api/bot-default-oncall`)).json();
      expect(readback).toMatchObject({ replyFooterSession: true, replyFooterConsole: false, replyFooterModel: false, replyFooterEffortSource: false, replyFooterUsage: false, showReplyTiming: true });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).toMatchObject({ replyFooterConsole: false, replyFooterModel: false, replyFooterUsage: false, brandLabel: 'KEEP' });
      expect((await save({ replyFooterSession: false })).status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('replyFooterSession');
      expect((await save({ replyFooterConsole: true })).status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('replyFooterConsole');
      expect((await save({ replyFooterEffortSource: true })).status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('replyFooterEffortSource');
      expect((await save({ replyFooterTokens: 'true' })).status).toBe(400);
      expect((await save({ replyFooterTemplate: 123 })).status).toBe(400);
      expect((await save({ replyFooterTemplate: 'x'.repeat(300) })).status).toBe(400);
      const tokensAndTemplate = await save({ replyFooterTokens: true, replyFooterTemplate: '{model} · {cost} · {tokensRaw}' });
      expect(tokensAndTemplate.status).toBe(200);
      expect(await tokensAndTemplate.json()).toMatchObject({
        ok: true,
        replyFooterTokens: true,
        replyFooterTemplate: '{model} · {cost} · {tokensRaw}',
      });
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).toMatchObject({
        replyFooterTokens: true,
        replyFooterTemplate: '{model} · {cost} · {tokensRaw}',
      });
      expect((await save({ replyFooterTokens: false, replyFooterTemplate: null })).status).toBe(200);
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('replyFooterTokens');
      expect(JSON.parse(readFileSync(configPath, 'utf8'))[0]).not.toHaveProperty('replyFooterTemplate');
    } finally {
      if (handle) await handle.close();
      handle = null;
      if (previous === undefined) delete process.env.BOTS_CONFIG; else process.env.BOTS_CONFIG = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('GET /api/sessions/:sessionId/reply-render-snapshot', () => {
  it('passes exact turn and attempt to the independent render snapshot contract', async () => {
    const ds = { session: { sessionId: 's-render' } } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const snapshot = { usage: { context: null, tokens: null }, footerPreferences: { replyFooterEnabled: false }, timing: { executionDurationMs: 4000, executionInProgress: true } };
    const renderSpy = vi.spyOn(workerPool, 'getDaemonReplyCardRenderSnapshot').mockReturnValue(snapshot);
    try {
      handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
      const base = `http://127.0.0.1:${handle.port}/api/sessions/s-render/reply-render-snapshot`;
      const response = await fetch(`${base}?turnId=om_exact&dispatchAttempt=2&final=1`);
      expect(await response.json()).toEqual({ snapshot });
      expect(renderSpy).toHaveBeenCalledWith(ds, { turnId: 'om_exact', dispatchAttempt: 2, finalSend: true });
      const invalid = await fetch(`${base}?turnId=om_exact&dispatchAttempt=NaN`);
      expect(invalid.status).toBe(400);
      findSpy.mockReturnValue(undefined);
      expect((await fetch(base)).status).toBe(404);
    } finally { findSpy.mockRestore(); renderSpy.mockRestore(); }
  });
});


describe('POST /api/sessions/:sessionId/reply-card-ready', () => {
  it('requires host/session authority and rechecks the exact attempt after the native publication wait', async () => {
    const cards = await import('../src/core/turn-reply-card.js');
    const appId = 'cli_native_order';
    const ds = { larkAppId: appId, currentTurnId: 'om_order',
      managedTurnOrigin: { turnId: 'om_order', dispatchAttempt: 1, capability: 'fixture-capability' },
      session: { sessionId: 'native-order', status: 'active' } } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    let release!: (visible: boolean) => void;
    const prepareSpy = vi.spyOn(cards, 'prepareReplyCardNativeThinking').mockImplementation(() => new Promise<boolean>(resolve => { release = resolve; }));
    try {
      setLarkAppId(appId); setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = '/api/sessions/native-order/reply-card-ready';
      const body = JSON.stringify({ expectedTurnId: 'om_order', dispatchAttempt: 1 });
      expect((await requestJson(handle.port, path, { method: 'POST', body })).status).toBe(403);
      const query = () => requestJson(handle!.port, path, { method: 'POST', body,
        headers: { ...trustedHostHeaders('POST', path, handle!.port), 'content-type': 'application/json' } });
      const pending = query();
      await vi.waitFor(() => expect(prepareSpy).toHaveBeenCalledOnce());
      ds.managedTurnOrigin.dispatchAttempt = 2;
      release(true);
      expect((await pending).status).toBe(409);
      ds.managedTurnOrigin.dispatchAttempt = 1;
      // The CLI may hand passive progress to native thinking only when it is live.
      for (const visible of [true, false]) {
        prepareSpy.mockResolvedValue(visible);
        const ready = await query();
        expect(ready.status).toBe(200);
        expect(ready.json).toEqual({ ok: true, nativeThinkingVisible: visible });
      }
      expect(prepareSpy).toHaveBeenLastCalledWith(ds, 'om_order', 1);
    } finally { findSpy.mockRestore(); prepareSpy.mockRestore(); }
  });

  it('allows the merged host turn when currentTurnId advanced to an absorbed follow-up, and rejects already-terminated turns even with stale captureIdentity', async () => {
    const cards = await import('../src/core/turn-reply-card.js');
    const { recordTurnAbsorption } = await import('../src/core/turn-absorption.js');
    const appId = 'cli_native_merged';
    const ds = {
      larkAppId: appId,
      currentTurnId: 'om_m3',
      workerGeneration: 1,
      replyCardRunningTurnId: 'om_m1',
      captureIdentity: { turnId: 'om_m1', workerGeneration: 1, revision: 1 },
      session: { sessionId: 'native-merged', status: 'active' },
    } as any;
    recordTurnAbsorption(ds, 'om_m2', 'om_m1');
    recordTurnAbsorption(ds, 'om_m3', 'om_m1');
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const prepareSpy = vi.spyOn(cards, 'prepareReplyCardNativeThinking').mockResolvedValue(true);
    try {
      setLarkAppId(appId); setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = '/api/sessions/native-merged/reply-card-ready';
      const body = JSON.stringify({ expectedTurnId: 'om_m1' });
      const query = () => requestJson(handle!.port, path, {
        method: 'POST',
        body,
        headers: { ...trustedHostHeaders('POST', path, handle!.port), 'content-type': 'application/json' },
      });

      const mergedOk = await query();
      expect(mergedOk.status).toBe(200);
      expect(mergedOk.json).toEqual({ ok: true, nativeThinkingVisible: true });

      // Once M1 terminates and independent turn M4 starts, stale captureIdentity still
      // pointing to M1 must NOT authorize a late reply-card-ready for M1.
      ds.replyCardRunningTurnId = undefined;
      ds.terminalIdentityTurnIds = new Set(['om_m1']);
      ds.currentTurnId = 'om_m4';
      const independentRejected = await query();
      expect(independentRejected.status).toBe(409);
      expect(independentRejected.json).toMatchObject({ ok: false, error: 'reply_turn_changed' });
    } finally { findSpy.mockRestore(); prepareSpy.mockRestore(); }
  });
});

describe('POST /api/sessions/:sessionId/reply-card-answered', () => {
  it('repaints the named turn only for an authorized caller of a live session', async () => {
    const cards = await import('../src/core/turn-reply-card.js');
    const appId = 'cli_card_answered';
    const ds = { larkAppId: appId, currentTurnId: 'om_next', session: { sessionId: 'card-answered', status: 'active' } } as any;
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId').mockReturnValue(ds);
    const repaintSpy = vi.spyOn(cards, 'repaintAnsweredReplyCard').mockResolvedValue(undefined);
    try {
      setLarkAppId(appId); setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      const path = '/api/sessions/card-answered/reply-card-answered';
      const query = (payload: unknown) => requestJson(handle!.port, path, { method: 'POST', body: JSON.stringify(payload),
        headers: { ...trustedHostHeaders('POST', path, handle!.port), 'content-type': 'application/json' } });
      expect((await requestJson(handle.port, path, { method: 'POST', body: JSON.stringify({ expectedTurnId: 'om_done' }) })).status).toBe(403);
      expect((await query({})).status).toBe(400);
      expect((await query({ expectedTurnId: 'om_done', dispatchAttempt: 0 })).status).toBe(400);
      expect(repaintSpy).not.toHaveBeenCalled();
      // The turn is over by definition, so a newer current turn is no reason to refuse.
      expect((await query({ expectedTurnId: 'om_done', dispatchAttempt: 2 })).status).toBe(200);
      expect(repaintSpy).toHaveBeenCalledOnce();
      expect(repaintSpy.mock.calls[0]!.slice(0, 2)).toEqual([ds, { turnId: 'om_done', dispatchAttempt: 2 }]);
      ds.session.status = 'closed';
      expect((await query({ expectedTurnId: 'om_done' })).status).toBe(404);
    } finally { findSpy.mockRestore(); repaintSpy.mockRestore(); }
  });

  it('lets an isolated session in with its own capability only, and only for its own cards', async () => {
    const cards = await import('../src/core/turn-reply-card.js');
    const appId = 'cli_card_isolated';
    const session = (sessionId: string, capability: string) => ({ larkAppId: appId, currentTurnId: `om_${sessionId}`,
      managedTurnOrigin: { capability, turnId: `om_${sessionId}` }, session: { sessionId, status: 'active' } }) as any;
    const mine = session('mine', 'capability-mine');
    const other = session('other', 'capability-other');
    const findSpy = vi.spyOn(workerPool, 'findActiveBySessionId')
      .mockImplementation(id => [mine, other].find(ds => ds.session.sessionId === id));
    const repaintSpy = vi.spyOn(cards, 'repaintAnsweredReplyCard').mockResolvedValue(undefined);
    try {
      setLarkAppId(appId); setIpcAuthSecret(TEST_IPC_SECRET);
      handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
      // No host secret here: an isolated CLI cannot read it.
      const post = async (sessionId: string, route: string, payload: object) => (await requestJson(handle!.port,
        `/api/sessions/${sessionId}/${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })).status;
      const claim = { expectedTurnId: 'om_done', originCapability: 'capability-mine', originTurnId: 'om_mine' };
      expect(await post('mine', 'reply-card-answered', claim)).toBe(200);
      expect(repaintSpy).toHaveBeenCalledOnce();
      expect(repaintSpy.mock.calls[0]![0]).toBe(mine);
      // Naming another session in the URL or the body does not reach its cards.
      expect(await post('other', 'reply-card-answered', claim)).toBe(403);
      expect(await post('mine', 'reply-card-answered', { ...claim, originCapability: 'forged' })).toBe(403);
      expect(await post('mine', 'reply-card-answered', { expectedTurnId: 'om_done' })).toBe(403);
      expect(repaintSpy).toHaveBeenCalledOnce();
      expect(await post('mine', 'reply-card-answered', { ...claim, sessionId: 'other' })).toBe(200);
      expect(repaintSpy.mock.calls.at(-1)![0]).toBe(mine);
      // The aperture is this POST alone.
      expect(await post('mine', 'reply-card-answered-other', claim)).toBe(401);
      expect((await requestJson(handle.port, '/api/sessions/mine/reply-card-answered', {})).status).toBe(401);
    } finally { findSpy.mockRestore(); repaintSpy.mockRestore(); }
  });
});

describe('Dashboard default CLI passthrough configuration', () => {
  it('reads native defaults separately from custom command names', async () => {
    const appId = 'app_passthrough_defaults';
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', cliId: 'traex', customPassthroughCommands: ['/export'], disabledPassthroughCommands: ['/diff'] });
    setLarkAppId(appId);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.defaultPassthroughCommands).toContain('/goal');
    expect(body.defaultPassthroughCommands).toContain('/diff');
    expect(body.defaultPassthroughCommands).not.toContain('/export');
    expect(body.customPassthroughCommands).toBe('/export');
    expect(body.disabledPassthroughCommands).toBe('/diff');
  });

  it('omits Antigravity interactive modal commands from defaultPassthroughCommands', async () => {
    const appId = 'app_agy_passthrough_defaults';
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', cliId: 'antigravity' });
    setLarkAppId(appId);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.defaultPassthroughCommands).toContain('/clear');
    expect(body.defaultPassthroughCommands).toContain('/model');
    for (const modalCmd of ['/usage', '/context', '/mcp', '/diff']) {
      expect(body.defaultPassthroughCommands).not.toContain(modalCmd);
    }
    expect(body.disabledPassthroughCommands).toBe('');
  });

  it('keeps Antigravity modal commands in defaultPassthroughCommands for ACP transport', async () => {
    const appId = 'app_agy_acp_defaults';
    registerBot({
      larkAppId: appId,
      larkAppSecret: 'fixture',
      cliId: 'antigravity',
      env: { AGY_BOTMUX_TRANSPORT: 'acp' },
    });
    setLarkAppId(appId);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/bot-default-oncall`);
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    // The ACP adapter is runner-framed and declares no TUI modal exclusions.
    for (const modalCmd of ['/usage', '/context', '/mcp', '/diff', '/model']) {
      expect(body.defaultPassthroughCommands).toContain(modalCmd);
    }
  });
});
