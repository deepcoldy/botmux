import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ProtectedResultStore, PROTECTED_RESULT_PLACEHOLDER, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import { runRemoteRunnerSessionTool } from '../src/services/remote-runner-session-tool.js';
import { protectedSessionToolRelayOptions } from '../src/services/protected-session-tool-read.js';
import { groupContextReadPolicy, setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import { prepareDirectSandbox, startOutboxWatcher } from '../src/adapters/backend/sandbox.js';
import { buildFsPolicy } from '../src/adapters/cli/fs-policy.js';
import { managedOriginCapabilityPath, managedOriginScopedCapabilityPath, RELAY_ORIGIN_CAPABILITY_BASENAME, replaceManagedOriginCapabilityFile } from '../src/core/managed-origin-capability.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';
import { revokeProtectedTurnForTest } from './helpers/protected-turn-revocation.js';
import { spawnTsEvalWithRepoImports, spawnTsScript } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { withFileLockSync } from '../src/utils/file-lock.js';
import type { RemoteRunnerSessionToolRequest } from '../src/adapters/backend/remote-runner-protocol.js';

const APP = 'cli_protected_test';
const SID = 'protected-session';
const TURN = 'om_protected_turn';
const CHAT = 'oc_test';
const CHANNEL = 'a'.repeat(64);
const CAPABILITY = 'b'.repeat(64);
const SECRET = 'SYNTHETIC_PROTECTED_RELAY_BODY';
const OTHER_SECRET = 'SYNTHETIC_OTHER_PROTECTED_BODY';
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const fixture = join(repoRoot, 'test/fixtures/protected-session-tool-cli.mjs');
let root: string;
let dataDir: string;
let authorityFile: string;
let scopedAuthorityFile: string;
let stopWatcher: (() => void) | undefined;
let sandboxPlan: ReturnType<typeof prepareDirectSandbox>;
let previousDataDirEnv: string | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'protected-session-tool-relay-')));
  dataDir = join(root, 'data');
  previousDataDirEnv = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = dataDir;
  const bots = join(root, 'bots.json');
  const botHome = join(root, 'bots', APP);
  mkdirSync(botHome, { recursive: true });
  mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
  writeFileSync(join(botHome, 'send-cred.json'), JSON.stringify({ larkAppSecret: 'synthetic-secret', brand: 'feishu' }), { mode: 0o600 });
  writeFileSync(bots, JSON.stringify([{ larkAppId: APP, larkAppSecret: 'synthetic-secret', cliId: 'codex',
    sandbox: true, protectedResults: true, protectedResultTools: { 'report-plugin': ['report'] }, replyCardMode: 'legacy' }]));
  seedPersistedSessionRows(dataDir, APP, { [SID]: { sessionId: SID, status: 'active', cliId: 'codex', larkAppId: APP,
    chatId: CHAT, rootMessageId: 'om_root', scope: 'thread', chatType: 'group', workingDir: root,
    ownerOpenId: 'ou_requester', protectedResults: true } });
  const store = new ProtectedResultStore(dataDir);
  for (const [deliveryId, messageId] of [['delivery_target', 'om_protected'], ['delivery_other', 'om_other']] as const) {
    const context: ProtectedResultContext = { appId: APP, pluginId: 'report-plugin', sessionId: SID,
      turnId: TURN, ownerUnionId: 'on_requester', chatId: CHAT };
    store.begin(context, deliveryId, 'a'.repeat(64));
    store.update(context, deliveryId, { message: { messageId, kind: 'primary' }, resource: 'file_protected' });
    store.update(context, deliveryId, { status: 'delivered' });
  }
  authorityFile = managedOriginCapabilityPath(dataDir, SID, CHANNEL);
  mkdirSync(dirname(authorityFile), { recursive: true, mode: 0o700 });
  replaceManagedOriginCapabilityFile(authorityFile, JSON.stringify({ sessionId: SID, channelId: CHANNEL,
    capability: CAPABILITY, larkAppId: APP, turnId: TURN, dispatchAttempt: 1 }));
  scopedAuthorityFile = managedOriginScopedCapabilityPath(dataDir, SID, CHANNEL, CAPABILITY);
  replaceManagedOriginCapabilityFile(scopedAuthorityFile, JSON.stringify({ sessionId: SID, channelId: CHANNEL,
    capability: CAPABILITY, larkAppId: APP, turnId: TURN, dispatchAttempt: 1 }));
});
afterEach(() => {
  stopWatcher?.(); stopWatcher = undefined;
  sandboxPlan?.cleanup(); sandboxPlan = null;
  if (previousDataDirEnv === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDataDirEnv;
  rmSandboxScratch(root);
});

async function run(request: RemoteRunnerSessionToolRequest, options: {
  protected?: boolean; turnId?: string; targetType?: string; revoke?: boolean; capability?: string; unlinkFailure?: boolean; rotateLookup?: boolean;
} = {}) {
  const attachments = join(root, 'host-attachments'); mkdirSync(attachments, { recursive: true });
  const turnId = options.turnId ?? TURN;
  return runRemoteRunnerSessionTool(request, {
    sessionId: SID, turnId, chatId: CHAT, dispatchAttempt: 1, cliPath: fixture, timeoutMs: 15_000,
    maxAttachmentBytes: 1024 * 1024,
    env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
      BOTMUX_LARK_APP_ID: APP, BOTMUX_ATTACHMENTS_ROOT: attachments, BOTMUX_TEST_CAPTURE_HTTP: '1',
      BOTMUX_TEST_TARGET_TYPE: options.targetType ?? 'text', BOTMUX_TEST_AUTHORITY_FILE: authorityFile,
      ...(options.rotateLookup ? { BOTMUX_TEST_ROTATE_LOOKUP: '1' } : {}),
      ...(options.revoke ? { BOTMUX_TEST_REVOKE_ON_PERMISSION: '1' } : {}),
      ...(options.unlinkFailure ? { BOTMUX_TEST_UNLINK_FAILURE: '1' } : {}) },
    ...(options.protected === false ? {} : { protectedRead: { callerOpenId: 'ou_requester', userUnionId: 'on_requester',
      credential: 'synthetic-user-token', channelId: CHANNEL, capability: options.capability ?? CAPABILITY } }),
  });
}

function completed(result: Awaited<ReturnType<typeof run>>) {
  expect(result.outcome).toBe('completed');
  if (result.outcome !== 'completed') throw new Error('host child did not complete');
  return result;
}

async function runInsideRealBwrap(args: string[], options: { targetType?: string; userText?: string; deleteMarker?: boolean; dropReadIsolationMarker?: boolean } = {}) {
  const home = join(root, 'home'), workspace = join(home, 'project');
  const botHome = join(root, 'bots', APP), outbox = join(dataDir, 'sandboxes', SID, 'outbox');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outbox, { recursive: true });
  const policy = buildFsPolicy({ platform: 'linux', homeDir: home, botmuxHome: root, defaultBotmuxHome: join(home, '.botmux'),
    botmuxHomePlausible: false,
    sessionDataDir: dataDir, sessionId: SID, workingDir: workspace, currentAppId: APP, botHome,
    redirectedCliData: true, botmuxInstallRoot: repoRoot, execPaths: [dirname(realpathSync(process.execPath))],
    protectedResults: true, withholdSendCredential: false, outbox });
  policy.rules.push({ path: realpathSync(join(repoRoot, 'node_modules')), access: 'readOnly', source: 'internal' });
  policy.rules = policy.rules.filter(rule => rule.access === 'deny' || existsSync(rule.path));
  sandboxPlan = prepareDirectSandbox({ sessionId: SID, dataDir, policy, chdir: workspace, home,
    cliBin: process.execPath, cliArgs: [fixture, ...args], effectivePath: process.env.PATH });
  expect(sandboxPlan).not.toBeNull();
  writeFileSync(join(outbox, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify({ sessionId: SID,
    channelId: CHANNEL, token: CAPABILITY, larkAppId: APP, turnId: TURN, dispatchAttempt: 1 }), { mode: 0o600 });
  const baseEnv = { ...process.env, HOME: home, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
    BOTMUX_LARK_APP_ID: APP, BOTMUX_CHAT_ID: CHAT, BOTMUX_SESSION_SCOPE: 'thread', BOTMUX_ROOT_MESSAGE_ID: 'om_root',
    BOTMUX_TEST_CAPTURE_HTTP: '1', BOTMUX_TEST_TARGET_TYPE: options.targetType ?? 'text',
    BOTMUX_TEST_USER_TEXT: options.userText ?? '请分析这条消息', BOTMUX_TEST_AUTHORITY_FILE: authorityFile,
    BOTMUX_HOST_RELAY_AUTHORIZED: '', BOTMUX_PROTECTED_SESSION_TOOL_READ: '',
    ...(options.deleteMarker ? { BOTMUX_TEST_DELETE_RELAY_MARKER: '1' } : {}) };
  const relayOptions = protectedSessionToolRelayOptions({ chatId: CHAT, protectedResults: true,
    sandboxWithholdBotSecret: false }, async () => ({ callerOpenId: 'ou_requester', userUnionId: 'on_requester',
      credential: 'synthetic-user-token', channelId: CHANNEL, capability: CAPABILITY }));
  stopWatcher = startOutboxWatcher(outbox, baseEnv, SID, { cliPath: fixture,
    authorize: claim => claim.capability === CAPABILITY
      ? { ok: true, origin: { turnId: TURN, dispatchAttempt: 1 } }
      : { ok: false, error: 'synthetic stale capability' },
    ...relayOptions });
  const child = spawn(sandboxPlan!.bin, sandboxPlan!.args, { env: { ...baseEnv, ...sandboxPlan!.env,
    BOTMUX_READ_ISOLATION: options.dropReadIsolationMarker ? '' : '1', BOTMUX_SESSION_ID: SID, BOTMUX_TURN_ID: TURN, BOTMUX_ORIGIN_CHANNEL_ID: CHANNEL } });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const timer = setTimeout(() => child.kill('SIGKILL'), 25_000); timer.unref?.();
  const code = await new Promise<number | null>(resolve => child.on('close', resolve));
  clearTimeout(timer);
  expect(code, `${stdout}${stderr}`).toBe(0);
  return { stdout, stderr };
}

describe('protected host relay through the real session-tool CLI', () => {
  it('does not let a strict caller switch to an on-demand session for reads', async () => {
    const source = 'strict-source';
    seedPersistedSessionRows(dataDir, APP, { [source]: { sessionId: source, status: 'active', cliId: 'codex',
      larkAppId: APP, chatId: 'oc_foreign', rootMessageId: 'om_caller', scope: 'thread', chatType: 'group', workingDir: root } });
    await setGroupContextSettings(APP, 'oc_foreign', { enabled: true, mode: 'progress' }, dataDir);
    await setGroupContextSettings(APP, CHAT, { enabled: true, mode: 'progress', allowHistoryLookup: true }, dataDir);
    for (const args of [['history'], ['quoted', 'om_protected', '--no-download']]) {
      const child = spawnTsScript(fixture, [...args, '--session-id', SID], {
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: source, BOTMUX_LARK_APP_ID: APP, BOTMUX_TEST_CAPTURE_HTTP: '1' }, timeout: 15_000,
      });
      let output = '';
      child.stdout.on('data', chunk => { output += String(chunk); });
      child.stderr.on('data', chunk => { output += String(chunk); });
      const [exitCode] = await once(child, 'close');
      expect(exitCode, output).toBe(1);
      expect(output).toContain('当前查阅策略不允许');
      expect(output).not.toContain('CAPTURE_PROVIDER=');
    }
  }, 40_000);

  it('allows a same-chat session override under on-demand reads', async () => {
    const source = 'same-chat-source';
    seedPersistedSessionRows(dataDir, APP, { [source]: { sessionId: source, status: 'active', cliId: 'codex',
      larkAppId: APP, chatId: CHAT, rootMessageId: 'om_caller', scope: 'thread', chatType: 'group', workingDir: root } });
    await setGroupContextSettings(APP, CHAT, { enabled: true, mode: 'progress', allowHistoryLookup: true }, dataDir);
    for (const args of [['history'], ['quoted', 'om_protected', '--no-download']]) {
      const child = spawnTsScript(fixture, [...args, '--session-id', SID], {
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: source, BOTMUX_LARK_APP_ID: APP, BOTMUX_TEST_CAPTURE_HTTP: '1' }, timeout: 15_000,
      });
      let output = '';
      child.stdout.on('data', chunk => { output += String(chunk); });
      child.stderr.on('data', chunk => { output += String(chunk); });
      const [exitCode] = await once(child, 'close');
      // The context gate must pass the same-chat override and reach Feishu;
      // protected-result redaction of the body is covered by the relay tests.
      expect(exitCode, output).toBe(0);
      expect(output).not.toContain('当前查阅策略不允许');
      expect(output).toContain('CAPTURE_PROVIDER=');
    }
  }, 40_000);

  it('does not let a strict bot read through another bot session in the same chat', async () => {
    const PEER = 'cli_strict_peer';
    const source = 'strict-peer-source';
    seedPersistedSessionRows(dataDir, PEER, { [source]: { sessionId: source, status: 'active', cliId: 'codex',
      larkAppId: PEER, chatId: CHAT, rootMessageId: 'om_caller', scope: 'thread', chatType: 'group', workingDir: root } });
    await setGroupContextSettings(APP, CHAT, { enabled: true, mode: 'progress', allowHistoryLookup: true }, dataDir);
    await setGroupContextSettings(PEER, CHAT, { enabled: true, mode: 'progress', allowHistoryLookup: false }, dataDir);
    // The last caller hides its session, so only the group's configured bots can be consulted.
    for (const [args, caller] of [[['history'], source], [['quoted', 'om_protected', '--no-download'], source], [['history'], '']] as const) {
      const child = spawnTsScript(fixture, [...args, '--session-id', SID], {
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: caller, BOTMUX_LARK_APP_ID: '', BOTMUX_TEST_CAPTURE_HTTP: '1' }, timeout: 15_000,
      });
      let output = '';
      child.stdout.on('data', chunk => { output += String(chunk); });
      child.stderr.on('data', chunk => { output += String(chunk); });
      const [exitCode] = await once(child, 'close');
      expect(exitCode, output).toBe(1);
      expect(output).toContain('当前查阅策略不允许');
      expect(output).not.toContain('CAPTURE_PROVIDER=');
    }
    // A strict peer must not restrict a bot reading through its own session.
    const own = completed(await run({ tool: 'history', limit: 20, scope: 'thread' }));
    expect(own.exitCode, own.stderr).toBe(0);
    expect(own.stdout).toContain(SECRET);
  }, 40_000);

  it('applies an inherited legacy strict policy only to unidentified cross-bot readers', async () => {
    writeFileSync(join(dataDir, 'group-context-settings.json'), JSON.stringify({
      schemaVersion: 1,
      configs: { [CHAT]: {
        enabled: true, mode: 'progress', allowHistoryLookup: false,
        maxContextChars: 24_000, retentionDays: 30, maxMessages: 10_000,
      } },
    }));
    await setGroupContextSettings(APP, CHAT, { allowHistoryLookup: true }, dataDir);
    expect(groupContextReadPolicy(APP, CHAT, dataDir)).toBe('on-demand');
    expect(groupContextReadPolicy('cli_legacy_peer', CHAT, dataDir)).toBe('strict');

    const runDirect = async (args: string[], caller: string) => {
      const child = spawnTsScript(fixture, [...args, '--session-id', SID], {
        env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTS_CONFIG: join(root, 'bots.json'),
          BOTMUX_SESSION_ID: caller, BOTMUX_LARK_APP_ID: '', BOTMUX_TEST_CAPTURE_HTTP: '1' }, timeout: 15_000,
      });
      let output = '';
      child.stdout.on('data', chunk => { output += String(chunk); });
      child.stderr.on('data', chunk => { output += String(chunk); });
      const [exitCode] = await once(child, 'close');
      return { exitCode, output };
    };

    // Without an authenticated ancestor, the caller may be a bot that still
    // inherits the legacy group setting. It must not borrow the target's own
    // on-demand override for either session-tool command.
    for (const args of [['history'], ['quoted', 'om_protected', '--no-download']]) {
      const { exitCode, output } = await runDirect(args, '');
      expect(exitCode, output).toBe(1);
      expect(output).toContain('当前查阅策略不允许');
      expect(output).not.toContain('CAPTURE_PROVIDER=');
    }

    // A known caller with its own on-demand override is not an inheriting bot;
    // the legacy strict entry must not be applied to it a second time.
    const peer = 'cli_on_demand_peer';
    const source = 'on-demand-peer-source';
    seedPersistedSessionRows(dataDir, peer, { [source]: { sessionId: source, status: 'active', cliId: 'codex',
      larkAppId: peer, chatId: CHAT, rootMessageId: 'om_caller', scope: 'thread', chatType: 'group', workingDir: root } });
    await setGroupContextSettings(peer, CHAT, { enabled: true, allowHistoryLookup: true }, dataDir);
    const known = await runDirect(['history'], source);
    expect(known.exitCode, known.output).toBe(0);
    expect(known.output).not.toContain('当前查阅策略不允许');
    expect(known.output).toContain('CAPTURE_PROVIDER=');
  }, 40_000);

  it('does not expand a foreign merge-forward child during on-demand history reads', async () => {
    await setGroupContextSettings(APP, CHAT, { enabled: true, mode: 'progress', allowHistoryLookup: true }, dataDir);
    await setGroupContextSettings(APP, 'oc_foreign', { enabled: true, mode: 'progress' }, dataDir);
    const result = completed(await run({ tool: 'history', limit: 20, scope: 'thread' }, { targetType: 'merge_forward' }));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).retrieval.detailFailures).toContain('om_forward');
    expect(result.stdout).not.toContain('FOREIGN_CHILD_BODY');
  }, 30_000);

  it('drops pending reads when lookup is revoked and granted again before delivery', async () => {
    await setGroupContextSettings(APP, CHAT, { enabled: true, mode: 'progress', allowHistoryLookup: true }, dataDir);
    for (const request of [
      { tool: 'history', limit: 20, scope: 'thread' },
      { tool: 'quoted', messageId: 'om_protected', download: false },
    ] as const) {
      const result = completed(await run(request, { rotateLookup: true }));
      expect(result.exitCode, result.stderr).toBe(1);
      expect(result.stderr).toContain('查阅策略已变更');
      expect(result.stdout).not.toContain(SECRET);
    }
  }, 45_000);

  it('allows on-demand history and quotes without loosening protected reads, then blocks both in strict mode', async () => {
    const requests = [
      { tool: 'history', limit: 20, scope: 'thread' },
      { tool: 'quoted', messageId: 'om_protected', download: false },
    ] as const;
    await setGroupContextSettings(APP, CHAT, { enabled: true, mode: 'progress', allowHistoryLookup: true }, dataDir);
    for (const request of requests) {
      const result = completed(await run(request));
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain(SECRET);
      expect(result.stdout).not.toContain(OTHER_SECRET);
    }
    await setGroupContextSettings(APP, CHAT, { allowHistoryLookup: false }, dataDir);
    for (const request of requests) {
      const result = completed(await run(request));
      expect(result.exitCode).toBe(1);
      expect(result.stdout).not.toContain(SECRET);
    }
  }, 60_000);

  it('projects a Data MCP result header through the real quoted CLI even with an analysis grant', async () => {
    rmSync(join(dataDir, 'protected-results-v1'), { recursive: true, force: true });
    const store = new ProtectedResultStore(dataDir);
    const context: ProtectedResultContext = { appId: APP, pluginId: 'data-mcp', sessionId: SID,
      turnId: TURN, ownerUnionId: 'on_author_a', chatId: CHAT };
    store.begin(context, 'title_delivery', 'a'.repeat(64));
    store.update(context, 'title_delivery', { message: { messageId: 'om_protected', kind: 'primary' }, resource: 'file_protected' });
    store.update(context, 'title_delivery', { status: 'delivered' });
    const result = completed(await run({ tool: 'quoted', messageId: 'om_protected', raw: true, download: true }, { targetType: 'interactive' }));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('合成查数标题（7 天）');
    expect(result.stdout).not.toContain(SECRET);
    expect(result.stdout).not.toContain('cardJson');
    expect(`${result.stdout}${result.stderr}`).not.toContain('/resources/file_protected');
    expect(result.attachments).toBeUndefined();
  });

  it('releases only the explicitly quoted original while another protected result stays masked', async () => {
    const exact = completed(await run({ tool: 'quoted', messageId: 'om_protected', download: false }));
    expect(exact.exitCode, exact.stderr).toBe(0);
    expect(exact.stdout).toContain(SECRET);
    const other = completed(await run({ tool: 'quoted', messageId: 'om_other', download: false }));
    expect(other.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(other.stdout).not.toContain(OTHER_SECRET);
  });

  it('preserves raw card content only inside the exact authorized read', async () => {
    const granted = completed(await run({ tool: 'quoted', messageId: 'om_protected', raw: true, download: false },
      { targetType: 'interactive' }));
    expect(granted.stdout).toContain(SECRET);
    expect(granted.stdout).toContain('cardJson');
    const ordinary = completed(await run({ tool: 'quoted', messageId: 'om_protected', raw: true, download: false },
      { targetType: 'interactive', protected: false }));
    expect(ordinary.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(ordinary.stdout).not.toContain(SECRET);
  });

  it('returns the authorized history row while retaining the other row placeholder', async () => {
    const result = completed(await run({ tool: 'history', limit: 20, scope: 'thread' }));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(SECRET);
    expect(result.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(result.stdout).not.toContain(OTHER_SECRET);
  });

  it('never downloads an attachment when no exact read proof exists', async () => {
    const result = completed(await run({ tool: 'quoted', messageId: 'om_protected' },
      { targetType: 'file', protected: false }));
    expect(result.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(result.stdout).not.toContain('SYNTHETIC_PROTECTED_ATTACHMENT');
    expect(`${result.stdout}${result.stderr}`).not.toContain('/resources/file_protected');
    expect(result.attachments).toBeUndefined();
  });

  it('keeps stale turns and capabilities masked', async () => {
    for (const options of [{ turnId: 'om_other_turn' }, { capability: 'f'.repeat(64) }]) {
      const result = completed(await run({ tool: 'quoted', messageId: 'om_protected', download: false }, options));
      expect(result.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
      expect(result.stdout).not.toContain(SECRET);
    }
  });

  it('publishes the same exact turn into shared and per-token authority files', () => {
    const sandboxRelayOutbox = join(root, 'publish-outbox'); mkdirSync(sandboxRelayOutbox, { recursive: true });
    const scope: Record<string, unknown> = {
      sandboxPolicyCapability: undefined, sandboxRelayCapability: null, sandboxRelayOutbox,
      activeTurnAuthority: { identity: () => ({ turnId: TURN, dispatchAttempt: 1 }), speakers: () => [] },
      currentBotmuxTurnId: TURN, currentBotmuxDispatchAttempt: 1, currentBotmuxLinkRefMode: undefined,
      retiredTurnIds: new Set(), lastInitConfig: { larkAppId: APP },
      sessionId: SID, readIsolationOriginChannelId: CHANNEL, workerSessionEventScope: undefined,
      publishedOriginContractScope: undefined, pendingManagedTurnOriginScope: undefined,
      parseDaemonIpcPort: () => undefined, writeCliPidMarker: () => undefined, send: () => undefined,
      completeManagedTurnOriginRevocation: () => undefined,
      join, randomBytes, managedOriginCapabilityPath, managedOriginScopedCapabilityPath, replaceManagedOriginCapabilityFile,
      RELAY_ORIGIN_CAPABILITY_BASENAME,
    };
    const publish = loadWorkerFunction('publishSandboxRelayCapability', scope);
    expect(publish({ failClosed: true })).toBe(true);
    const capability = (scope.sandboxRelayCapability as { token: string }).token;
    const scoped = managedOriginScopedCapabilityPath(dataDir, SID, CHANNEL, capability);
    expect(JSON.parse(readFileSync(scoped, 'utf8'))).toMatchObject({ sessionId: SID, channelId: CHANNEL,
      capability, turnId: TURN, dispatchAttempt: 1 });
    expect(JSON.parse(readFileSync(join(sandboxRelayOutbox, RELAY_ORIGIN_CAPABILITY_BASENAME), 'utf8')))
      .toMatchObject({ token: capability, turnId: TURN, dispatchAttempt: 1 });
  });

  it.each(['text', 'file'])('fails closed when production revocation fires during a %s read', async targetType => {
    const result = completed(await run({ tool: 'quoted', messageId: 'om_protected' }, { revoke: true, targetType }));
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET);
    expect(`${result.stdout}${result.stderr}`).not.toContain('SYNTHETIC_PROTECTED_ATTACHMENT');
  });

  it.each(['text', 'file'])('revokes a %s read even when the legacy capability lock times out', async targetType => {
    const locker = spawnTsEvalWithRepoImports(`
      import { withFileLockSync } from './src/utils/file-lock.js';
      withFileLockSync(process.env.LOCK_TARGET, () => {
        console.log('locked');
        setInterval(() => {}, 1000);
      });
    `, { env: { ...process.env, LOCK_TARGET: authorityFile } });
    await once(locker.stdout, 'data');
    try {
      const result = completed(await run({ tool: 'quoted', messageId: 'om_protected' }, { revoke: true, targetType }));
      expect(result.exitCode).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET);
      expect(`${result.stdout}${result.stderr}`).not.toContain('SYNTHETIC_PROTECTED_ATTACHMENT');
    } finally {
      locker.kill('SIGTERM'); await once(locker, 'exit');
    }
  }, 25_000);

  it.each(['text', 'file'])('falls back to a revocation tombstone when scoped unlink fails during a %s read', async targetType => {
    const result = completed(await run({ tool: 'quoted', messageId: 'om_protected' },
      { revoke: true, targetType, unlinkFailure: true }));
    expect(result.exitCode).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET);
    expect(`${result.stdout}${result.stderr}`).not.toContain('SYNTHETIC_PROTECTED_ATTACHMENT');
    expect(JSON.parse(readFileSync(scopedAuthorityFile, 'utf8'))).toEqual({ revoked: true });
  });

  it('does not let an old worker revoke the successor capability file', () => {
    revokeProtectedTurnForTest({ dataDir, sessionId: SID, channelId: CHANNEL,
      token: CAPABILITY, turnId: TURN, dispatchAttempt: 1 });
    expect(existsSync(authorityFile)).toBe(false);
    expect(existsSync(scopedAuthorityFile)).toBe(false);
    const successor = 'f'.repeat(64);
    replaceManagedOriginCapabilityFile(authorityFile, JSON.stringify({ sessionId: SID, channelId: CHANNEL,
      capability: successor, larkAppId: APP, turnId: 'om_successor_turn', dispatchAttempt: 1 }));
    const scopedSuccessorFile = managedOriginScopedCapabilityPath(dataDir, SID, CHANNEL, successor);
    replaceManagedOriginCapabilityFile(scopedSuccessorFile, JSON.stringify({ sessionId: SID, channelId: CHANNEL,
      capability: successor, larkAppId: APP, turnId: 'om_successor_turn', dispatchAttempt: 1 }));
    revokeProtectedTurnForTest({ dataDir, sessionId: SID, channelId: CHANNEL,
      token: CAPABILITY, turnId: TURN, dispatchAttempt: 1 });
    expect(existsSync(authorityFile)).toBe(true);
    expect(JSON.parse(readFileSync(authorityFile, 'utf8')).capability).toBe(successor);
    expect(JSON.parse(readFileSync(scopedSuccessorFile, 'utf8')).capability).toBe(successor);
  });
});

describe.skipIf(process.platform !== 'linux')('protectedResults-only relay inside real bwrap', () => {
  it('relays quoted body reads even though credentials remain readable and the index is hidden', async () => {
    const result = await runInsideRealBwrap(['quoted', 'om_protected', '--no-download', '--session-id', SID]);
    expect(result.stderr).toContain('CAPTURE_READ_MODE=host-protected');
    expect(result.stdout).toContain(SECRET);
  }, 40_000);

  it('relays raw card reads through the host rather than trusting the hidden sandbox index', async () => {
    const result = await runInsideRealBwrap(['quoted', 'om_protected', '--raw', '--no-download', '--session-id', SID],
      { targetType: 'interactive' });
    expect(result.stderr).toContain('CAPTURE_READ_MODE=host-protected');
    expect(result.stdout).toContain(SECRET);
    expect(result.stdout).toContain('cardJson');
  }, 40_000);

  it('keeps attachment downloads behind the relay and denies them without an exact proof', async () => {
    const result = await runInsideRealBwrap(['quoted', 'om_protected', '--session-id', SID],
      { targetType: 'file', userText: 'bare reference without read intent' });
    expect(result.stderr).toContain('CAPTURE_READ_MODE=host-protected');
    expect(result.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(`${result.stdout}${result.stderr}`).not.toContain('/resources/file_protected');
    expect(result.stdout).not.toContain('SYNTHETIC_PROTECTED_ATTACHMENT');
  }, 40_000);

  it('relays history while preserving per-object redaction', async () => {
    const result = await runInsideRealBwrap(['history', '--limit', '20', '--scope', 'thread', '--session-id', SID]);
    expect(result.stderr).toContain('CAPTURE_READ_MODE=host-protected');
    expect(result.stdout).toContain(SECRET);
    expect(result.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(result.stdout).not.toContain(OTHER_SECRET);
  }, 40_000);

  it('fails closed through the read-only index even if the pane deletes the relay marker', async () => {
    const result = await runInsideRealBwrap(['quoted', 'om_protected', '--no-download', '--session-id', SID],
      { deleteMarker: true });
    expect(result.stderr).not.toContain('CAPTURE_READ_MODE=host-protected');
    expect(result.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(result.stdout).not.toContain(SECRET);
  }, 40_000);

  it('keeps the direct private-cred channel when a real sandboxed child loses the env marker', async () => {
    const result = await runInsideRealBwrap(['quoted', 'om_protected', '--no-download', '--session-id', SID],
      { deleteMarker: true, dropReadIsolationMarker: true });
    expect(result.stderr).not.toContain('CAPTURE_READ_MODE=host-protected');
    expect(result.stdout).toContain(PROTECTED_RESULT_PLACEHOLDER);
    expect(result.stdout).not.toContain(SECRET);
  }, 40_000);
});
