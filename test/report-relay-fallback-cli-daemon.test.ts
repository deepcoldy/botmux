/** #2262 across the real process boundary: the shipped `botmux report` CLI
 * talks to the real daemon IPC route (authorization, journal, sessionReply).
 * Only the Lark provider and the orchestrator daemon transport are replaced. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const mocks = vi.hoisted(() => {
  const dataDir = `${process.env.TMPDIR ?? '/tmp'}/report-fallback-import-${process.pid}`;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTS_CONFIG = `${dataDir}/bots.json`;
  return {
    reply: vi.fn(async (..._args: unknown[]) => 'om_fallback'),
    send: vi.fn(async (..._args: unknown[]) => 'om_top'),
    online: vi.fn(), fetch: vi.fn(),
  };
});
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
vi.mock('../src/im/lark/client.js', async () => ({
  ...await vi.importActual<any>('../src/im/lark/client.js'),
  replyMessage: mocks.reply, sendMessage: mocks.send,
}));
vi.mock('../src/utils/daemon-discovery.js', async () => ({
  ...await vi.importActual<any>('../src/utils/daemon-discovery.js'), findOnlineDaemon: mocks.online,
}));
vi.mock('../src/core/daemon-ipc-auth.js', async () => ({
  ...await vi.importActual<any>('../src/core/daemon-ipc-auth.js'), fetchDaemonIpc: mocks.fetch,
}));
import { __testOnly_activeSessions as sessions, __testOnly_setDaemonLarkAppId as setApp } from '../src/daemon.js';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { registerBot, getBot } from '../src/bot-registry.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { config } from '../src/config.js';
import { createDispatchReportBinding, dispatchReportBindingSecretPath } from '../src/core/dispatch-report-binding.js';
import { loadOrCreateDashboardSecret } from '../src/dashboard/auth.js';
import {
  managedOriginCapabilityPath, RELAY_ORIGIN_CAPABILITY_BASENAME, replaceManagedOriginCapabilityFile,
} from '../src/core/managed-origin-capability.js';
import { hasBridgeReplyMarker } from '../src/services/bridge-reply-marker.js';
import { UNDELIVERED_REPORT_RELAY_REASON_TEXT } from '../src/core/report-session-relay.js';
import { deliverWithDispatchTurnProtocol } from '../src/core/dispatch-turn-protocol.js';
import { recordDispatchInputCommit } from '../src/core/dispatch.js';
import { loadOrCreateDispatchReportBindingSecret } from '../src/core/dispatch-report-binding.js';
import { readProcessStartIdentity } from '../src/core/session-marker.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { openCodeServiceFixture } from './helpers/opencode2-service.js';
import { spawnTsEvalWithRepoImports, spawnTsScript } from './helpers/ts-runner.js';

const APP = 'cli_report_fallback';
const CHAT = 'oc_report_fallback';
const ROOT = 'om_dispatch';
const CAP = 'e'.repeat(64);
let sandbox: string;
let data: string;
let server: IpcServerHandle;
let ds: DaemonSession;
const originalDataDir = config.session.dataDir;

beforeEach(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'report-fallback-'));
  data = join(sandbox, 'data');
  mkdirSync(data);
  config.session.dataDir = data;
  mocks.reply.mockReset().mockResolvedValue('om_fallback');
  mocks.send.mockReset().mockResolvedValue('om_top');
  mocks.online.mockReset().mockReturnValue({ ipcPort: 19999 });
  mocks.fetch.mockReset().mockImplementation(async (_port: number, path: string) => new Response(JSON.stringify(
    path === '/api/trigger' ? { ok: true, triggerId: 'trigger-report' } : { ok: true },
  ), { status: 200 }));
  registerBot({ larkAppId: APP, larkAppSecret: 'test', cliId: 'claude-code', allowedUsers: [] });
  setApp(APP); sessions.clear(); setActiveSessionsRegistry(sessions);
  const row = { sessionId: 'source', larkAppId: APP, chatId: CHAT, rootMessageId: ROOT, scope: 'thread' as const,
    status: 'active' as const, createdAt: new Date().toISOString(), title: 'dispatched task', workingDir: sandbox };
  ds = { larkAppId: APP, chatId: CHAT, scope: 'thread', session: { ...row },
    managedTurnOrigin: { capability: CAP, turnId: 'turn-report', dispatchAttempt: 2 } } as DaemonSession;
  sessions.set(activeSessionKey(ds), ds);
  // The CLI process resolves the same session from its persisted row.
  seedPersistedSessionRows(data, APP, { source: row });
  const secret = loadOrCreateDashboardSecret(dispatchReportBindingSecretPath(data));
  writeFileSync(join(data, 'orchestrate-dispatch.json'), JSON.stringify({
    [ROOT]: { orchAppId: 'cli_lead', orchSessionId: 'lead', reportBinding: createDispatchReportBinding(secret, {
      dispatchRoot: ROOT, targetLarkAppId: 'cli_lead', targetSessionId: 'lead', sourceName: 'task',
      issuedAt: new Date().toISOString(),
    }) },
  }));
  setIpcAuthSecret('test-ipc-secret');
  server = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});
afterEach(async () => {
  await server?.close(); setApp(undefined); setIpcAuthSecret(null);
  sessions.clear(); setActiveSessionsRegistry(undefined); config.session.dataDir = originalDataDir;
  rmSync(sandbox, { recursive: true, force: true });
});

/** Run the real CLI as the dispatched sub-bot would, inside its capability relay. */
async function runReport(args: string[], withTurnContext = false) {
  const home = join(sandbox, 'home');
  const relay = join(sandbox, 'relay');
  mkdirSync(home, { recursive: true });
  mkdirSync(relay, { recursive: true });
  const origin = ds.managedTurnOrigin!;
  const channelId = 'a'.repeat(64);
  const capability = JSON.stringify({ sessionId: 'source', token: origin.capability,
    turnId: origin.turnId, dispatchAttempt: origin.dispatchAttempt,
    ...(withTurnContext ? { channelId } : {}) });
  writeFileSync(join(relay, RELAY_ORIGIN_CAPABILITY_BASENAME), capability, { mode: 0o600 });
  if (withTurnContext) replaceManagedOriginCapabilityFile(managedOriginCapabilityPath(data, 'source', channelId), capability);
  const botsConfig = join(sandbox, 'bots.json');
  writeFileSync(botsConfig, '[]');
  const cliSends = join(sandbox, 'cli-sends.json');
  // Any Lark write by the CLI itself would be a second, unjournaled copy.
  const script = `
    import { writeFileSync } from 'node:fs';
    import { registerBot } from ${JSON.stringify(pathToFileURL(resolve('src/bot-registry.ts')).href)};
    const state = registerBot({ larkAppId: ${JSON.stringify(APP)}, larkAppSecret: 'test-secret', cliId: 'claude-code', allowedUsers: [] });
    const sends = [];
    state.client.request = async () => { throw new Error('Unexpected provider request'); };
    for (const method of ['create', 'reply']) {
      state.client.im.v1.message[method] = async request => {
        sends.push({ method, request }); writeFileSync(${JSON.stringify(cliSends)}, JSON.stringify(sends));
        return { code: 0, data: { message_id: 'om_cli_copy' } };
      };
    }
    process.argv = ['node', 'botmux', 'report', ...${JSON.stringify(['--session-id', 'source', ...args])}];
    await import(${JSON.stringify(pathToFileURL(resolve('src/cli.ts')).href)});
  `;
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith('BOTMUX_') && !['BOTS_CONFIG', 'SESSION_DATA_DIR'].includes(key)));
  const result = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done, reject) => {
    const child = spawnTsEvalWithRepoImports(script, {
      env: { ...env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: data, BOTS_CONFIG: botsConfig,
        BOTMUX_SEND_RELAY: relay, BOTMUX_DAEMON_IPC_PORT: String(server.port),
        ...(withTurnContext ? { BOTMUX_SESSION_ID: 'source', BOTMUX_ORIGIN_CHANNEL_ID: channelId } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => done({ status, stdout, stderr }));
  });
  const line = (text: string, prefix: string) => {
    const found = text.split('\n').find(entry => entry.startsWith(prefix));
    return found ? JSON.parse(found) : undefined;
  };
  let cliWrites: unknown[] = [];
  try { cliWrites = JSON.parse((await import('node:fs')).readFileSync(cliSends, 'utf8')); } catch { /* none */ }
  return { ...result, output: line(result.stdout, '{"success":true'),
    failure: line(result.stderr, '{"success":false'), cliWrites };
}

function writeLiveSessionMarker(dataDir: string, pid: number, sessionId: string, turnId: string, dispatchAttempt: number): void {
  const procStart = readProcessStartIdentity(pid);
  if (!procStart) throw new Error(`no process start identity for marker pid ${pid}`);
  const markersDir = join(dataDir, '.botmux-cli-pids');
  mkdirSync(markersDir, { recursive: true });
  writeFileSync(join(markersDir, String(pid)), JSON.stringify({ sessionId, turnId, dispatchAttempt, procStart }));
}

async function collectChild(child: ChildProcess): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      if (!settled) {
        settled = true;
        reject(new Error('report child timed out'));
      }
    }, 30_000);
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.once('error', error => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(error); }
    });
    child.once('close', status => {
      clearTimeout(timer);
      if (!settled) { settled = true; done({ status, stdout, stderr }); }
    });
  });
}

describe('botmux report relay fallback, CLI to daemon (#2262)', () => {
  const registryEntry = () => {
    const all = JSON.parse(readFileSync(join(data, 'orchestrate-dispatch.json'), 'utf8')) as Record<string, any>;
    return all[ROOT] as Record<string, unknown>;
  };
  const refreshCalls = () => mocks.fetch.mock.calls.filter(call => call[1] === '/api/dispatch-tree/refresh');

  it.skipIf(process.platform !== 'linux')(
    'routes an opencode2 shared-service report by its live native session, rejecting bare and stale-turn claims',
    async () => {
      ds.session.cliId = 'opencode2';
      ds.session.cliSessionId = 'ses_native2';
      const sourceRow = { ...ds.session, status: 'active' };
      const ambientRow = { ...sourceRow, sessionId: 'ambient-a', cliId: 'claude-code',
        cliSessionId: undefined, rootMessageId: 'om_ambient', title: 'stale service owner' };
      seedPersistedSessionRows(data, APP, { source: sourceRow, 'ambient-a': ambientRow });

      await bindKickoff(2);
      ds.managedTurnOrigin = { capability: CAP, turnId: 'om_kickoff', dispatchAttempt: 2 };

      const home = join(sandbox, 'opencode-home');
      // A host shared-service tool shell is trusted by the daemon IPC only
      // through the 0600 host secret under its own HOME, as in production.
      mkdirSync(join(home, '.botmux'), { recursive: true });
      writeFileSync(join(home, '.botmux', '.dashboard-secret'), 'test-ipc-secret', { mode: 0o600 });
      const service = openCodeServiceFixture(home, data);
      const thinClient = service.thinClient('source');
      const markerPath = join(data, '.botmux-cli-pids', String(process.pid));
      const cliEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
        !key.startsWith('BOTMUX_') && !['BOTS_CONFIG', 'SESSION_DATA_DIR', 'OPENCODE_SESSION_ID'].includes(key)));
      const botsConfig = join(sandbox, 'bots.json');
      writeFileSync(botsConfig, '[]');

      const makeScript = (args: string[], run: number): { path: string; sendsPath: string } => {
        const path = join(sandbox, `opencode-report-${run}.ts`);
        const sendsPath = join(sandbox, `opencode-report-${run}-sends.json`);
        const registryUrl = pathToFileURL(resolve('src/bot-registry.ts')).href;
        const cliUrl = pathToFileURL(resolve('src/cli.ts')).href;
        writeFileSync(path, `
          import { writeFileSync } from 'node:fs';
          void (async () => {
            const { registerBot } = await import(${JSON.stringify(registryUrl)});
            const state = registerBot({ larkAppId: ${JSON.stringify(APP)}, larkAppSecret: 'test-secret', cliId: 'opencode2', allowedUsers: [] });
            const sends = [];
            state.client.request = async () => { throw new Error('Unexpected provider request'); };
            for (const method of ['create', 'reply']) {
              state.client.im.v1.message[method] = async request => {
                sends.push({ method, request }); writeFileSync(${JSON.stringify(sendsPath)}, JSON.stringify(sends));
                return { code: 0, data: { message_id: 'om_cli_copy' } };
              };
            }
            process.argv = ['node', 'botmux', 'report', ...${JSON.stringify(args)}];
            await import(${JSON.stringify(cliUrl)});
          })().catch(error => { console.error(error); process.exit(1); });
        `);
        return { path, sendsPath };
      };

      const runResult = async (result: { status: number | null; stdout: string; stderr: string }, sendsPath: string) => {
        const line = (text: string, prefix: string) => {
          const found = text.split('\n').find(entry => entry.startsWith(prefix));
          return found ? JSON.parse(found) : undefined;
        };
        let cliWrites: unknown[] = [];
        try { cliWrites = JSON.parse(readFileSync(sendsPath, 'utf8')); } catch { /* no direct Lark write */ }
        return { ...result, output: line(result.stdout, '{"success":true'),
          failure: line(result.stderr, '{"success":false'), cliWrites };
      };

      try {
        if (!thinClient.pid) throw new Error('OpenCode thin client did not start');
        writeLiveSessionMarker(data, process.pid, 'ambient-a', 'turn_ambient_a', 1);
        writeLiveSessionMarker(data, thinClient.pid, 'source', 'om_kickoff', 2);

        const args = ['--dispatch-root', ROOT, '--dispatch-kickoff', 'om_kickoff', 'Done'];
        const firstScript = makeScript(args, 1);
        const firstTool = service.tool(firstScript.path, [], {
          ...cliEnv,
          BOTS_CONFIG: botsConfig,
          BOTMUX_DAEMON_IPC_PORT: String(server.port),
          BOTMUX_LARK_APP_ID: APP,
          BOTMUX_SESSION_ID: 'ambient-a',
          BOTMUX_TURN_ID: 'turn_ambient_a',
          BOTMUX_DISPATCH_ATTEMPT: '1',
          OPENCODE_SESSION_ID: 'ses_native2',
        });
        const first = await runResult(await collectChild(spawn(firstTool.command, firstTool.args, {
          ...firstTool.options, stdio: ['ignore', 'pipe', 'pipe'],
        })), firstScript.sendsPath);
        expect(first.status, first.stderr).toBe(0);
        expect(first.output).toMatchObject({ success: true, delivery: 'orchestrator-session', reportedTo: 'lead' });
        expect(mocks.fetch.mock.calls.filter(call => call[1] === '/api/trigger')).toHaveLength(1);
        const trigger = JSON.parse(String(mocks.fetch.mock.calls.find(call => call[1] === '/api/trigger')?.[2]?.body));
        expect(trigger.target).toMatchObject({ botId: 'cli_lead', sessionId: 'lead' });
        expect(trigger.envelope.payload).toMatchObject({ dispatchRoot: ROOT, sourceSessionId: 'source' });
        expect(mocks.reply).not.toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
        expect(first.cliWrites).toEqual([]);

        // A native id and even a unique live thin-client marker are not enough
        // to claim shared-service identity from an unrelated process.
        rmSync(markerPath, { force: true });
        mocks.fetch.mockClear(); mocks.reply.mockReset().mockResolvedValue('om_fallback');
        mocks.send.mockReset().mockResolvedValue('om_top');
        const bareHome = join(sandbox, 'bare-home');
        mkdirSync(bareHome);
        const bareScript = makeScript(args, 2);
        const bareEnv: NodeJS.ProcessEnv = {
          ...cliEnv, HOME: bareHome, USERPROFILE: bareHome, SESSION_DATA_DIR: data, BOTS_CONFIG: botsConfig,
          XDG_STATE_HOME: join(bareHome, '.local/state'), XDG_CACHE_HOME: join(bareHome, '.cache'),
          BOTMUX_DAEMON_IPC_PORT: String(server.port), BOTMUX_LARK_APP_ID: APP,
          OPENCODE_SESSION_ID: 'ses_native2',
        };
        const bare = await runResult(await collectChild(spawnTsScript(bareScript.path, [], {
          cwd: resolve(), env: bareEnv, stdio: ['ignore', 'pipe', 'pipe'],
        })), bareScript.sendsPath);
        expect(bare.status, bare.stderr).toBe(1);
        expect(bare.stderr).toContain('无法推断 session-id');
        expect(mocks.fetch.mock.calls.filter(call => call[1] === '/api/trigger')).toHaveLength(0);
        expect(mocks.reply).not.toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
        expect(bare.cliWrites).toEqual([]);

        // Rotate the daemon's live turn and invalidate the old accepted-kickoff
        // receipt. The still-live thin-client marker names the old turn; the
        // report relay must fail stale before writing to either destination.
        ds.managedTurnOrigin = { capability: CAP, turnId: 'om_daemon_new', dispatchAttempt: 3 };
        ds.session.dispatchInputReceipts = {};
        const staleScript = makeScript(args, 3);
        const staleTool = service.tool(staleScript.path, [], {
          ...cliEnv,
          BOTS_CONFIG: botsConfig,
          BOTMUX_DAEMON_IPC_PORT: String(server.port),
          BOTMUX_LARK_APP_ID: APP,
          BOTMUX_SESSION_ID: 'ambient-a',
          BOTMUX_TURN_ID: 'turn_ambient_a',
          BOTMUX_DISPATCH_ATTEMPT: '1',
          OPENCODE_SESSION_ID: 'ses_native2',
        });
        const stale = await runResult(await collectChild(spawn(staleTool.command, staleTool.args, {
          ...staleTool.options, stdio: ['ignore', 'pipe', 'pipe'],
        })), staleScript.sendsPath);
        expect(stale.status, stale.stderr).toBe(1);
        expect(stale.stderr).toMatch(/turn_provenance_stale|turn.*stale/i);
        expect(mocks.fetch.mock.calls.filter(call => call[1] === '/api/trigger')).toHaveLength(0);
        expect(mocks.reply).not.toHaveBeenCalled();
        expect(mocks.send).not.toHaveBeenCalled();
        expect(stale.cliWrites).toEqual([]);
      } finally {
        rmSync(markerPath, { force: true });
        if (thinClient.exitCode === null && thinClient.signalCode === null) {
          const closed = new Promise<void>(resolve => thinClient.once('close', () => resolve()));
          thinClient.kill('SIGTERM');
          await closed;
        }
      }
    },
    90_000,
  );

  afterEach(() => {
    delete process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED;
    invalidateGlobalConfigCache();
  });

  it('task-tree card default-OFF: a healthy relay records no lastReport and never refreshes a card', async () => {
    delete process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED;
    invalidateGlobalConfigCache();
    const result = await runReport(['--dispatch-root', ROOT, 'Done']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatchObject({ delivery: 'orchestrator-session', reportedTo: 'lead' });
    // The relay trigger still happens; the card refresh does not.
    expect(mocks.fetch.mock.calls.filter(call => call[1] === '/api/trigger')).toHaveLength(1);
    expect(refreshCalls()).toHaveLength(0);
    expect(registryEntry().lastReport).toBeUndefined();
  });

  it('task-tree card ON: a healthy relay records lastReport and asks the orchestrator to refresh', async () => {
    process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED = 'true';
    invalidateGlobalConfigCache();
    const result = await runReport(['--status', 'completed', '--dispatch-root', ROOT, 'Done']);
    expect(result.status, result.stderr).toBe(0);
    expect(refreshCalls()).toHaveLength(1);
    expect(refreshCalls()[0]![0]).toBe(19999);
    expect(refreshCalls()[0]![2]).toMatchObject({ method: 'POST' });
    expect(registryEntry().lastReport).toMatchObject({ status: 'completed' });
  });

  it('keeps a healthy relay exactly as before: orchestrator session, nothing visible', async () => {
    const result = await runReport(['--dispatch-root', ROOT, 'Done']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatchObject({ delivery: 'orchestrator-session', reportedTo: 'lead', viaRegistry: true });
    expect(mocks.fetch.mock.calls.filter(call => call[1] === '/api/trigger')).toHaveLength(1);
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(result.cliWrites).toEqual([]);
  });

  it('publishes once in the dispatch thread and tells the sub-bot when the orchestrator is offline', async () => {
    mocks.online.mockReturnValue(undefined);
    const result = await runReport(['--dispatch-root', ROOT, 'Done']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatchObject({
      success: true, delivery: 'lark-message', relayDelivered: false, publishedMessageId: 'om_fallback',
      publicationTarget: { mode: 'thread', rootMessageId: ROOT, chatId: CHAT },
      relayFailure: { reason: 'orchestrator_offline' },
    });
    expect(result.output.notice).toContain(UNDELIVERED_REPORT_RELAY_REASON_TEXT.orchestrator_offline);
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.reply.mock.calls[0]![1]).toBe(ROOT);
    expect(mocks.reply.mock.calls[0]![2]).toContain(`未送达主编排：${UNDELIVERED_REPORT_RELAY_REASON_TEXT.orchestrator_offline}`);
    expect(result.cliWrites).toEqual([]);
  });

  it('publishes for a named dispatch root that is no longer registered', async () => {
    writeFileSync(join(data, 'orchestrate-dispatch.json'), '{}');
    const result = await runReport(['--dispatch-root', ROOT, 'Done']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatchObject({ relayDelivered: false, relayFailure: { reason: 'dispatch_target_gone' } });
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  // A dispatch kickoff into ROOT that this daemon posted and bound (the hidden
  // completion protocol record) — daemon-side proof that ROOT is a dispatch topic.
  const bindKickoff = async (attempt?: number) => {
    await deliverWithDispatchTurnProtocol({
      dataDir: data, secret: loadOrCreateDispatchReportBindingSecret(data),
      sourceAppId: 'cli_lead', chatId: CHAT, rootId: ROOT, targetAppIds: [APP],
      protocol: { dispatchRoot: ROOT, resultDelivery: 'relay', sameTopicSendEnabled: false },
      send: async () => 'om_kickoff',
    });
    ds.session.workerGeneration = 1;
    expect(recordDispatchInputCommit(ds.session, 'om_kickoff', 1, undefined, attempt)).toBe(true);
  };

  it('credits the live kickoff for its publication but never credits an unrelated wake', async () => {
    await bindKickoff(2);
    ds.managedTurnOrigin = { capability: CAP, turnId: 'om_kickoff', dispatchAttempt: 2 };
    const args = ['--dispatch-root', ROOT, '--dispatch-kickoff', 'om_kickoff', '--delivery', 'publish', 'Done'];
    const live = await runReport(args, true);
    expect(live.status, live.stderr).toBe(0);
    const marker = { dataDir: data, sessionId: 'source', messageId: 'om_fallback' };
    expect(hasBridgeReplyMarker({ ...marker, turnId: 'om_kickoff' })).toBe(true);

    ds.managedTurnOrigin = { capability: 'b'.repeat(64), turnId: 'schedule:wake', dispatchAttempt: 1 };
    const wake = await runReport(args, true);
    expect(wake.status, wake.stderr).toBe(0);
    expect(wake.output).toMatchObject({ publishedMessageId: 'om_fallback' });
    expect(hasBridgeReplyMarker({ ...marker, turnId: 'schedule:wake' })).toBe(false);
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(wake.cliWrites).toEqual([]);
  });

  it('credits a human follow-up turn marker when its report is attributed to the original kickoff', async () => {
    await bindKickoff(2);
    // A real inbound human message opened follow-up turn F: the daemon's live
    // origin is F, while signed dispatch attribution still names kickoff K.
    ds.managedTurnOrigin = { capability: CAP, turnId: 'om_followup', dispatchAttempt: 1 };
    const args = ['--dispatch-root', ROOT, '--dispatch-kickoff', 'om_kickoff', '--delivery', 'publish', 'Done'];
    const followup = await runReport(args, true);
    expect(followup.status, followup.stderr).toBe(0);
    expect(followup.output).toMatchObject({ success: true, publishedMessageId: 'om_fallback' });
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    // The delivery marker must be credited to the executing follow-up turn F;
    // otherwise the empty-final gate emits a spurious empty_completed notice.
    expect(hasBridgeReplyMarker({ dataDir: data, sessionId: 'source', messageId: 'om_fallback', turnId: 'om_followup' })).toBe(true);
    expect(hasBridgeReplyMarker({ dataDir: data, sessionId: 'source', messageId: 'om_fallback', turnId: 'om_kickoff' })).toBe(false);
    expect(followup.cliWrites).toEqual([]);
  }, 90_000);

  it('keeps exact-origin marker credit for a real cct_ card-click turn', async () => {
    // No signed kickoff record in this topic: the cct_ card-click turn is the
    // live turn (a human click validated by the daemon) and the daemon
    // attributes the report to that exact turn/attempt.
    ds.managedTurnOrigin = { capability: CAP, turnId: 'cct_human_click', dispatchAttempt: 3 };
    const args = ['--dispatch-root', ROOT, '--delivery', 'publish', 'Done'];
    const click = await runReport(args, true);
    expect(click.status, click.stderr).toBe(0);
    expect(click.output).toMatchObject({ success: true, publishedMessageId: 'om_fallback' });
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(hasBridgeReplyMarker({ dataDir: data, sessionId: 'source', messageId: 'om_fallback', turnId: 'cct_human_click' })).toBe(true);
  }, 90_000);

  it('treats an auto-inferred root exactly like a named one: marked card in the dispatch topic', async () => {
    writeFileSync(join(data, 'orchestrate-dispatch.json'), '{}');
    await bindKickoff();
    const result = await runReport(['Done']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.output).toMatchObject({ relayDelivered: false, placementSource: 'relay-fallback',
      relayFailure: { reason: 'dispatch_target_gone' },
      publicationTarget: { mode: 'thread', rootMessageId: ROOT, chatId: CHAT } });
    expect(mocks.reply).toHaveBeenCalledTimes(1);
    expect(mocks.reply.mock.calls[0]![1]).toBe(ROOT);
    expect(mocks.reply.mock.calls[0]![2]).toContain('未送达主编排');
    expect(mocks.send).not.toHaveBeenCalled();
    expect(result.cliWrites).toEqual([]);
  }, 90_000);

  it.each([[['--dispatch-root', ROOT, 'Done']], [['Done']]])(
    'fails non-zero with the reason, never a top-level post, when the marked card is blocked (%j)', async args => {
      writeFileSync(join(data, 'orchestrate-dispatch.json'), '{}');
      await bindKickoff();
      getBot(APP).config.privateCard = true;
      const result = await runReport(args);
      expect(result.status).toBe(1);
      expect(result.failure).toMatchObject({ success: false, error: 'dispatch_target_unavailable',
        relayFailure: { reason: 'dispatch_target_gone' }, publicationBlockedBy: 'private_card' });
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
      expect(result.cliWrites).toEqual([]);
      getBot(APP).config.privateCard = false;
    }, 90_000);

  it('fails non-zero for a named root whose session is not in that topic, without posting anywhere', async () => {
    writeFileSync(join(data, 'orchestrate-dispatch.json'), '{}');
    const result = await runReport(['--dispatch-root', 'om_watched_elsewhere', 'Done']);
    expect(result.status).toBe(1);
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(result.cliWrites).toEqual([]);
  }, 90_000);

  it('fails with the reason instead of publishing for a private-card bot', async () => {
    getBot(APP).config.privateCard = true;
    mocks.online.mockReturnValue(undefined);
    const result = await runReport(['--dispatch-root', ROOT, 'Done']);
    expect(result.status).toBe(1);
    expect(result.output).toBeUndefined();
    expect(result.failure).toMatchObject({ success: false, error: 'orchestrator_daemon_offline',
      relayFailure: { reason: 'orchestrator_offline' }, publicationBlockedBy: 'private_card' });
    expect(result.failure.notice).toContain(UNDELIVERED_REPORT_RELAY_REASON_TEXT.orchestrator_offline);
    expect(mocks.reply).not.toHaveBeenCalled(); expect(mocks.send).not.toHaveBeenCalled();
    expect(result.cliWrites).toEqual([]);
  });
});
