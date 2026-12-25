import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { isBunRuntime, spawnTsScript } from './helpers/ts-runner.js';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import * as larkClient from '../src/im/lark/client.js';
import {
  AbortDeadlineError,
  hasExactSafeJsonKeys,
  JsonBodyTooLargeError,
  readJsonBody,
  routeHasNarrowUntrustedAuth,
  runWithAbortDeadline,
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { DEFAULT_PROBE_SPAN } from '../src/utils/listen-with-probe.js';
import { getDaemonBootId, getActiveSessionsRegistry, setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import { __testOnly_resetBotRegistry, loadBotConfigs, registerBot } from '../src/bot-registry.js';
import * as triggerSession from '../src/core/trigger-session.js';

describe('dispatch launch IPC narrow authentication aperture', () => {
  const id = `dl_${'a'.repeat(32)}`;

  it('allows only GET/POST under the dedicated signed route prefix', () => {
    expect(routeHasNarrowUntrustedAuth('POST', `/__dispatch-launch-ipc/v1/operations/${id}/prepare`)).toBe(true);
    expect(routeHasNarrowUntrustedAuth('GET', `/__dispatch-launch-ipc/v1/operations/${id}`)).toBe(true);
    expect(routeHasNarrowUntrustedAuth('DELETE', `/__dispatch-launch-ipc/v1/operations/${id}`)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', `/__dispatch-launch-ipc/v1/operations/${id}`)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('GET', `/__dispatch-launch-ipc/v1/operations/${id}/prepare`)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', `/__dispatch-launch-ipc/v1/operations/${id}/unknown`)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', '/__dispatch-launch-ipc/v1/operations/not-an-id/prepare')).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', '/__dispatch-launch-ipc/v1/not-operations/x')).toBe(false);
  });
});

describe('startIpcServer EADDRINUSE resilience', () => {
  const handles: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => { for (const h of handles.splice(0)) await h.close(); });

  it('binds the next free port when the requested IPC port is already in use', async () => {
    const first = await startIpcServer({ port: 0, host: '127.0.0.1' });
    handles.push(first);
    const second = await startIpcServer({ port: first.port, host: '127.0.0.1' });
    handles.push(second);
    expect(second.port).toBeGreaterThan(first.port);
    expect(second.port).toBeLessThanOrEqual(first.port + DEFAULT_PROBE_SPAN);
  });
});

describe('Codex notifier ingress boundaries', () => {
  const requestFrom = (text: string) => Readable.from([Buffer.from(text)]) as unknown as import('node:http').IncomingMessage;

  it('rejects oversized bodies before JSON parsing and parses exact byte-limit bodies', async () => {
    await expect(readJsonBody(requestFrom(`{"value":"${'x'.repeat(64)}`), 16))
      .rejects.toBeInstanceOf(JsonBodyTooLargeError);
    const body = JSON.stringify({ ok: true });
    await expect(readJsonBody(requestFrom(body), Buffer.byteLength(body))).resolves.toEqual({ ok: true });
  });

  it('accepts only the exact safe legacy envelope shape', () => {
    const valid = JSON.parse('{"pluginId":"codex-watch","targetBotAppId":"app","event":{}}');
    expect(hasExactSafeJsonKeys(valid, ['pluginId', 'targetBotAppId', 'event'])).toBe(true);
    expect(hasExactSafeJsonKeys({ ...valid, extra: true }, ['pluginId', 'targetBotAppId', 'event'])).toBe(false);
    expect(hasExactSafeJsonKeys(
      JSON.parse('{"pluginId":"codex-watch","targetBotAppId":"app","event":{},"__proto__":{}}'),
      ['pluginId', 'targetBotAppId', 'event'],
    )).toBe(false);
    expect(hasExactSafeJsonKeys(
      Object.create({ pluginId: 'codex-watch', targetBotAppId: 'app', event: {} }),
      ['pluginId', 'targetBotAppId', 'event'],
    )).toBe(false);
  });

  it('aborts operations on deadline expiry and clears deadline on success', async () => {
    let capturedSignal: AbortSignal | undefined;
    const pending = runWithAbortDeadline('adoption', 20, signal => {
      capturedSignal = signal;
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    await expect(pending).rejects.toBeInstanceOf(AbortDeadlineError);
    expect(capturedSignal?.aborted).toBe(true);

    await expect(runWithAbortDeadline('delivery', 100, async signal => {
      expect(signal.aborted).toBe(false);
      return 'ok';
    })).resolves.toBe('ok');
  });
});

describe('dispatch-tree IPC aperture', () => {
  const CAP = 'a1b2c3d4'.repeat(8);
  const TURN_ID = 'om_dispatch_tree_live';
  const SESSION_ID = 'sess-dispatch-tree-aperture';
  const APP_ID = 'cli_dispatch_tree_test';
  const SECRET = 'test-ipc-dispatch-tree-aperture-host-secret';

  let handle: IpcServerHandle | null = null;
  let tempDir: string;
  let previousSessionDataDir: string | undefined;
  const activeSessions = new Map<string, unknown>();

  const post = (path: string, body: Record<string, unknown>) =>
    fetch(`http://127.0.0.1:${handle!.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'dispatch-tree-aperture-'));
    previousSessionDataDir = process.env.SESSION_DATA_DIR;
    delete process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED;
    process.env.SESSION_DATA_DIR = tempDir;
    activeSessions.clear();
    activeSessions.set(SESSION_ID, {
      session: { sessionId: SESSION_ID, title: '编排', status: 'active' },
      larkAppId: APP_ID,
      chatId: 'oc_dispatch_tree_group',
      managedTurnOrigin: { capability: CAP, turnId: TURN_ID },
    });
    setActiveSessionsRegistry(activeSessions as never);
    setLarkAppId(APP_ID);
    setIpcAuthSecret(SECRET);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (handle) await handle.close();
    handle = null;
    setActiveSessionsRegistry(undefined);
    setIpcAuthSecret(null);
    setLarkAppId('');
    if (previousSessionDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousSessionDataDir;
    delete process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('admits only POST /api/sessions/:id/dispatch-tree, never the daemon refresh route', () => {
    expect(routeHasNarrowUntrustedAuth('POST', `/api/sessions/${SESSION_ID}/dispatch-tree`)).toBe(true);
    expect(routeHasNarrowUntrustedAuth('GET', `/api/sessions/${SESSION_ID}/dispatch-tree`)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', `/api/sessions/${SESSION_ID}/dispatch-tree/x`)).toBe(false);
    expect(routeHasNarrowUntrustedAuth('POST', '/api/dispatch-tree/refresh')).toBe(false);
  });

  it('an unsigned request reaches the handler, which refuses an unproven origin (403, never outer 401)', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      [`/api/sessions/${SESSION_ID}/dispatch-tree`, { sessionId: SESSION_ID }],
      [`/api/sessions/${SESSION_ID}/dispatch-tree`, { sessionId: SESSION_ID, includeTree: true }],
      [`/api/sessions/${SESSION_ID}/dispatch-tree`, { sessionId: SESSION_ID, originCapability: 'deadbeef'.repeat(8), originTurnId: TURN_ID }],
      [`/api/sessions/${SESSION_ID}/dispatch-tree`, { sessionId: SESSION_ID, includeTree: true, originCapability: 'deadbeef'.repeat(8), originTurnId: TURN_ID }],
      ['/api/sessions/someone-else/dispatch-tree', { sessionId: 'someone-else', originCapability: CAP, originTurnId: TURN_ID }],
    ];
    for (const [path, body] of cases) {
      const res = await post(path, body);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ ok: false, error: 'origin_unproven' });
    }
  });

  it('reaches the handler with live capability (on and default-off) and keeps daemon refresh behind 401', async () => {
    process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED = 'true';
    const onRes = await post(`/api/sessions/${SESSION_ID}/dispatch-tree`, {
      sessionId: SESSION_ID, originCapability: CAP, originTurnId: TURN_ID,
    });
    expect(onRes.status).toBe(200);
    expect(await onRes.json()).toMatchObject({ ok: true, enabled: true, posted: false, nodes: 0 });
    delete process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED;

    const registryPath = join(tempDir, 'orchestrate-dispatch.json');
    writeFileSync(registryPath, JSON.stringify({
      om_root: { orchSessionId: SESSION_ID, targetChatId: 'oc_x', targetAppIds: [APP_ID], title: 't', status: 'accepted', createdAt: '1' },
    }));
    const cardRecordPath = join(tempDir, 'dispatch-task-tree-cards.json');
    const offRes = await post(`/api/sessions/${SESSION_ID}/dispatch-tree`, {
      sessionId: SESSION_ID, originCapability: CAP, originTurnId: TURN_ID, dispatchRoot: 'om_root', kind: 'review',
    });
    expect(offRes.status).toBe(200);
    const body = await offRes.json();
    expect(body).toMatchObject({ ok: true, enabled: false, posted: false, nodes: 0 });
    expect(body.hint).toContain('任务树卡片');
    expect(existsSync(cardRecordPath)).toBe(false);
    expect((JSON.parse(readFileSync(registryPath, 'utf8')).om_root as Record<string, unknown>).kind).toBeUndefined();

    const refreshRes = await post('/api/dispatch-tree/refresh', { orchSessionId: SESSION_ID });
    expect(refreshRes.status).toBe(401);
    expect(await refreshRes.json()).toMatchObject({ ok: false, error: 'unauthorized' });
  });

  it('includeTree reads the tree while the card switch is off, without writing card state', async () => {
    const registryPath = join(tempDir, 'orchestrate-dispatch.json');
    writeFileSync(registryPath, JSON.stringify({
      om_root: { orchSessionId: SESSION_ID, targetChatId: 'oc_x', targetAppIds: [APP_ID], title: '子任务', status: 'accepted', createdAt: '1' },
    }));
    const cardRecordPath = join(tempDir, 'dispatch-task-tree-cards.json');
    const record = JSON.stringify({ [SESSION_ID]: { threadIds: { om_root: 'omt_root' } } });
    writeFileSync(cardRecordPath, record);

    const res = await post(`/api/sessions/${SESSION_ID}/dispatch-tree`, {
      sessionId: SESSION_ID, originCapability: CAP, originTurnId: TURN_ID,
      includeTree: true, dispatchRoot: 'om_root', kind: 'review',
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, enabled: false, posted: false, messageId: null, nodes: 1 });
    expect(body.tree).toMatchObject({
      orchSessionId: SESSION_ID,
      title: '编排',
      nodes: [{ dispatchRoot: 'om_root', title: '子任务', kind: 'task', state: 'running', threadId: 'omt_root' }],
    });
    expect(body.text).toContain('om_root');
    // The read-only view must not post, patch, label or rewrite the card store.
    expect(readFileSync(cardRecordPath, 'utf8')).toBe(record);
    expect((JSON.parse(readFileSync(registryPath, 'utf8')).om_root as Record<string, unknown>).kind).toBeUndefined();
  });

  it('includeTree adds the tree to an enabled response and keeps the pre-tree fields', async () => {
    process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED = 'true';
    const plainRes = await post(`/api/sessions/${SESSION_ID}/dispatch-tree`, {
      sessionId: SESSION_ID, originCapability: CAP, originTurnId: TURN_ID,
    });
    const plain = await plainRes.json();
    expect(plain).toMatchObject({ ok: true, enabled: true, posted: false, nodes: 0 });
    expect(plain).not.toHaveProperty('tree');

    const treeRes = await post(`/api/sessions/${SESSION_ID}/dispatch-tree`, {
      sessionId: SESSION_ID, originCapability: CAP, originTurnId: TURN_ID, includeTree: true,
    });
    const withTree = await treeRes.json();
    expect(withTree).toMatchObject({ ok: true, enabled: true, posted: false, messageId: null, nodes: 0 });
    expect(withTree.tree).toEqual({ orchSessionId: SESSION_ID, title: '编排', nodes: [] });
    expect(typeof withTree.text).toBe('string');
  });

  function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawnTsScript(join(__dirname, '..', 'src', 'cli.ts'), args, {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams;
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', status => resolve({ status, stdout, stderr }));
    });
  }

  /** Same child shape as runCli, plus a runtime preload used to force an
   *  in-process condition the CLI would otherwise only meet on a broken host
   *  (SQLite engine unavailable). Node uses tsx's --import loader; Bun uses
   *  --preload. */
  function runCliWithPreload(args: string[], env: NodeJS.ProcessEnv, preload: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const cliPath = join(__dirname, '..', 'src', 'cli.ts');
      const prefixArgs = isBunRuntime()
        ? ['--preload', preload]
        : ['--import', 'tsx', '--import', preload];
      const child = spawn(process.execPath, [...prefixArgs, cliPath, ...args], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams;
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.once('error', reject);
      child.once('close', status => resolve({ status, stdout, stderr }));
    });
  }

  function prepareCliFixture(): NodeJS.ProcessEnv {
    const home = join(tempDir, 'cli-home');
    mkdirSync(join(home, '.botmux'), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, '.botmux', '.dashboard-secret'), SECRET, { mode: 0o600 });
    const botsConfig = join(tempDir, 'bots.json');
    writeFileSync(botsConfig, JSON.stringify([{ larkAppId: APP_ID, larkAppSecret: 'test', cliId: 'codex' }]));
    seedPersistedSessionRows(tempDir, APP_ID, {
      [SESSION_ID]: {
        sessionId: SESSION_ID, chatId: 'oc_dispatch_tree_group', status: 'active', title: '编排',
        larkAppId: APP_ID, scope: 'thread', rootMessageId: 'om_orch',
      },
    });
    mkdirSync(join(tempDir, 'dashboard-daemons'), { recursive: true });
    writeFileSync(join(tempDir, 'dashboard-daemons', `${APP_ID}.json`), JSON.stringify({
      larkAppId: APP_ID, ipcPort: handle!.port, pid: process.pid, lastHeartbeat: Date.now(),
    }));
    return {
      HOME: home,
      SESSION_DATA_DIR: tempDir,
      BOTS_CONFIG: botsConfig,
      BOTMUX_LARK_APP_ID: APP_ID,
      BOTMUX_SESSION_ID: undefined,
      BOTMUX_TURN_ID: undefined,
      BOTMUX_CHAT_ID: undefined,
      BOTMUX_SEND_RELAY: undefined,
      BOTMUX_ORIGIN_CHANNEL_ID: undefined,
      BOTMUX_DAEMON_IPC_PORT: undefined,
      BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED: undefined,
      BOTMUX_WORKFLOW: undefined,
    };
  }

  it('the CLI --json prints the structured tree and filters with --root', async () => {
    const env = prepareCliFixture();
    writeFileSync(join(tempDir, 'orchestrate-dispatch.json'), JSON.stringify({
      om_child_a: { orchSessionId: SESSION_ID, targetChatId: 'oc_x', targetAppIds: [APP_ID], title: '子任务 A', status: 'accepted', createdAt: '2026-11-03T01:00:00.000Z' },
      om_child_b: { orchSessionId: SESSION_ID, targetChatId: 'oc_x', targetAppIds: [APP_ID], title: '子任务 B', status: 'failed', errorCode: 'X', createdAt: '2026-11-03T02:00:00.000Z' },
    }));
    writeFileSync(join(tempDir, 'dispatch-task-tree-cards.json'), JSON.stringify({
      [SESSION_ID]: { requirement: { id: 'REQ-9' }, threadIds: { om_child_a: 'omt_a', om_child_b: 'omt_b' } },
    }));

    const full = await runCli(['dispatch', 'tree', '--json', '--session-id', SESSION_ID], env);
    expect(full.status, full.stderr).toBe(0);
    const body = JSON.parse(full.stdout);
    expect(body).toMatchObject({
      success: true,
      sessionId: SESSION_ID,
      title: '编排',
      requirement: { id: 'REQ-9' },
      summary: { total: 2, running: 1, waiting: 0, done: 0, failed: 1, dispatched: 0, closed: 0 },
      card: { enabled: false, posted: false, messageId: null },
    });
    expect(body.nodes.map((node: { dispatchRoot: string }) => node.dispatchRoot)).toEqual(['om_child_a', 'om_child_b']);
    expect(body.nodes[0]).toMatchObject({ state: 'running', threadId: 'omt_a' });
    expect(JSON.stringify(body)).not.toContain('larkAppSecret');

    const filtered = await runCli(['dispatch', 'tree', '--json', '--root', 'om_child_b', '--session-id', SESSION_ID], env);
    expect(filtered.status, filtered.stderr).toBe(0);
    expect(JSON.parse(filtered.stdout)).toMatchObject({
      summary: { total: 1, running: 0, failed: 1 },
      nodes: [{ dispatchRoot: 'om_child_b', state: 'failed' }],
    });

    const missing = await runCli(['dispatch', 'tree', '--json', '--root', 'om_missing', '--session-id', SESSION_ID], env);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe('');
    expect(JSON.parse(missing.stderr)).toMatchObject({ success: false, errorCode: 'dispatch_root_not_found' });

    const invalid = await runCli(['dispatch', 'tree', '--json', '--root', 'not-a-root', '--session-id', SESSION_ID], env);
    expect(invalid.status).toBe(2);
    expect(JSON.parse(invalid.stderr)).toMatchObject({ success: false, errorCode: 'invalid_dispatch_root' });
  }, 60_000);

  it('the CLI --json reports an unavailable daemon as structured stderr and exits 1', async () => {
    const env = prepareCliFixture();
    // The session still resolves from the store, but there is no daemon to ask.
    rmSync(join(tempDir, 'dashboard-daemons', `${APP_ID}.json`), { force: true });
    const result = await runCli(['dispatch', 'tree', '--json', '--session-id', SESSION_ID], env);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    const body = JSON.parse(result.stderr);
    expect(body).toMatchObject({ success: false, errorCode: 'dispatch_tree_failed' });
    expect(body.detail).toContain('daemon');
  }, 60_000);

  it('the CLI text mode filters with --root in both switch states and keeps the hint as a trailing note when disabled', async () => {
    const env = prepareCliFixture();
    writeFileSync(join(tempDir, 'orchestrate-dispatch.json'), JSON.stringify({
      om_child_a: { orchSessionId: SESSION_ID, targetChatId: 'oc_x', targetAppIds: [APP_ID], title: '子任务 A', status: 'accepted', createdAt: '2026-11-03T01:00:00.000Z' },
      om_child_b: { orchSessionId: SESSION_ID, targetChatId: 'oc_x', targetAppIds: [APP_ID], title: '子任务 B', status: 'failed', errorCode: 'X', createdAt: '2026-11-03T02:00:00.000Z' },
    }));
    writeFileSync(join(tempDir, 'dispatch-task-tree-cards.json'), JSON.stringify({
      [SESSION_ID]: { messageId: 'om_card_existing', larkAppId: APP_ID, threadIds: { om_child_a: 'omt_a', om_child_b: 'omt_b' } },
    }));
    const updateSpy = vi.spyOn(larkClient, 'updateMessage').mockResolvedValue(undefined);

    // Card switch off (default): text --root is still a read-only filtered view;
    // the enablement hint follows the filtered tree instead of replacing it.
    const disabled = await runCli(['dispatch', 'tree', '--root', 'om_child_b', '--session-id', SESSION_ID], env);
    expect(disabled.status, disabled.stderr).toBe(0);
    expect(disabled.stderr).toBe('');
    expect(disabled.stdout).toContain('om_child_b');
    expect(disabled.stdout).toContain('子任务 B');
    expect(disabled.stdout).toContain('共 1 项');
    expect(disabled.stdout).toContain('任务树卡片');
    expect(disabled.stdout).not.toContain('om_child_a');
    expect(disabled.stdout).not.toContain('子任务 A');
    expect(updateSpy).not.toHaveBeenCalled();

    // A missing root is a plain-text failure with exit 1 even when the switch
    // is off (the hint must not swallow the explicit filter request).
    const disabledMissing = await runCli(['dispatch', 'tree', '--root', 'om_missing', '--session-id', SESSION_ID], env);
    expect(disabledMissing.status).toBe(1);
    expect(disabledMissing.stdout).toBe('');
    expect(disabledMissing.stderr).toContain('om_missing');
    expect(updateSpy).not.toHaveBeenCalled();

    process.env.BOTMUX_DISPATCH_TASK_TREE_CARD_ENABLED = 'true';
    const filtered = await runCli(['dispatch', 'tree', '--root', 'om_child_b', '--session-id', SESSION_ID], env);
    expect(filtered.status, filtered.stderr).toBe(0);
    expect(filtered.stderr).toBe('');
    expect(filtered.stdout).toContain('om_child_b');
    expect(filtered.stdout).toContain('子任务 B');
    expect(filtered.stdout).toContain('共 1 项');
    expect(filtered.stdout).toContain('卡片: om_card_existing');
    expect(filtered.stdout).not.toContain('om_child_a');
    expect(filtered.stdout).not.toContain('子任务 A');
    expect(updateSpy).toHaveBeenCalledTimes(1);

    const missing = await runCli(['dispatch', 'tree', '--root', 'om_missing', '--session-id', SESSION_ID], env);
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain('om_missing');
  }, 60_000);

  it('the CLI --json reports no-Feishu-transport turns as structured stderr (exit 2) while text mode stays plain text', async () => {
    const env = prepareCliFixture();
    seedPersistedSessionRows(tempDir, APP_ID, {
      sess_http_async: {
        sessionId: 'sess_http_async', chatId: 'http_async_tree_turn', status: 'active', title: 'HTTP 会话',
        larkAppId: APP_ID, scope: 'chat',
      },
    });

    const jsonVirtual = await runCli(['dispatch', 'tree', '--json'], {
      ...env, BOTMUX_SESSION_ID: 'sess_http_async', BOTMUX_CHAT_ID: 'http_async_tree_turn',
    });
    expect(jsonVirtual.status).toBe(2);
    expect(jsonVirtual.stdout).toBe('');
    const virtualErr = JSON.parse(jsonVirtual.stderr);
    expect(virtualErr).toMatchObject({ success: false, errorCode: 'no_feishu_transport' });
    expect(virtualErr.detail).toMatch(/no Feishu transport|HTTP control-API/);

    const textVirtual = await runCli(['dispatch', 'tree'], {
      ...env, BOTMUX_SESSION_ID: 'sess_http_async', BOTMUX_CHAT_ID: 'http_async_tree_turn',
    });
    expect(textVirtual.status).toBe(2);
    expect(textVirtual.stdout).toBe('');
    expect(textVirtual.stderr).toMatch(/no Feishu transport|unavailable/);
    expect(() => JSON.parse(textVirtual.stderr)).toThrow();

    // The fixture pins BOTS_CONFIG to the registry the CLI must treat as the
    // single authority (#5372: the apiOnly gate is BOTS_CONFIG-aware, so the
    // verdict has to be written there rather than only to the HOME default).
    writeFileSync(env.BOTS_CONFIG!, JSON.stringify([
      { larkAppId: APP_ID, larkAppSecret: '', cliId: 'codex', apiOnly: true },
    ]));
    const jsonApiOnly = await runCli(['dispatch', 'tree', '--json'], {
      ...env, BOTMUX_SESSION_ID: SESSION_ID,
    });
    expect(jsonApiOnly.status).toBe(2);
    expect(jsonApiOnly.stdout).toBe('');
    expect(JSON.parse(jsonApiOnly.stderr)).toMatchObject({ success: false, errorCode: 'no_feishu_transport' });
  }, 60_000);

  it('the CLI --json degrades with nodes: [] and nodeCount when talking to an older daemon without tree', async () => {
    const env = prepareCliFixture();
    const legacy = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, enabled: true, text: 'legacy tree text', messageId: null, posted: false, nodes: 2,
      }));
    });
    await new Promise<void>(resolve => legacy.listen(0, '127.0.0.1', resolve));
    try {
      const addr = legacy.address() as { port: number };
      writeFileSync(join(tempDir, 'dashboard-daemons', `${APP_ID}.json`), JSON.stringify({
        larkAppId: APP_ID, ipcPort: addr.port, pid: process.pid, lastHeartbeat: Date.now(),
      }));

      const degraded = await runCli(['dispatch', 'tree', '--json', '--session-id', SESSION_ID], env);
      expect(degraded.status, degraded.stderr).toBe(0);
      expect(degraded.stderr).toBe('');
      expect(JSON.parse(degraded.stdout)).toEqual({
        success: true,
        sessionId: SESSION_ID,
        enabled: true,
        text: 'legacy tree text',
        nodes: [],
        nodeCount: 2,
        partial: true,
        reason: 'tree_unavailable',
      });

      const degradedRoot = await runCli(['dispatch', 'tree', '--json', '--root', 'om_child_a', '--session-id', SESSION_ID], env);
      expect(degradedRoot.status).toBe(1);
      expect(degradedRoot.stdout).toBe('');
      expect(JSON.parse(degradedRoot.stderr)).toMatchObject({ success: false, errorCode: 'tree_unavailable' });
    } finally {
      await new Promise<void>(resolve => legacy.close(() => resolve()));
    }
  }, 60_000);

  it('the CLI --json reports daemon 404 session_not_active and unknown options as structured stderr', async () => {
    const env = prepareCliFixture();

    const unknown = await runCli(['dispatch', 'tree', '--json', '--bogus-option'], env);
    expect(unknown.status).toBe(2);
    expect(unknown.stdout).toBe('');
    expect(JSON.parse(unknown.stderr)).toMatchObject({ success: false, errorCode: 'unknown_option' });

    activeSessions.delete(SESSION_ID);
    const inactive = await runCli(['dispatch', 'tree', '--json', '--session-id', SESSION_ID], {
      ...env, BOTMUX_LARK_APP_ID: undefined,
    });
    expect(inactive.status).toBe(1);
    expect(inactive.stdout).toBe('');
    expect(JSON.parse(inactive.stderr)).toMatchObject({ success: false, errorCode: 'session_not_active' });
  }, 60_000);

  it('the CLI --json keeps the structured error contract at the workflow safety gate', async () => {
    const env = prepareCliFixture();
    const result = await runCli(['dispatch', 'tree', '--json'], {
      ...env,
      BOTMUX_WORKFLOW: '1',
      BOTMUX_WORKFLOW_RUN_ID: 'run-json-contract',
      BOTMUX_WORKFLOW_NODE_ID: 'node-json-contract',
    });
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toMatchObject({
      success: false,
      errorCode: 'workflow_denied',
      detail: expect.stringContaining('workflow subagent'),
    });
  }, 60_000);

  it('the CLI --json keeps the structured error contract when the Riff host refuses the command', async () => {
    const env = prepareCliFixture();
    const bindingPath = join(tempDir, 'riff-host-binding.json');
    writeFileSync(bindingPath, JSON.stringify({
      url: 'http://127.0.0.1:9/riff-host',
      token: 'a'.repeat(43),
      sessionId: 'sess-riff-json-contract',
      turnId: 'turn-riff-json-contract',
    }));
    const result = await runCli(['dispatch', 'tree', '--json'], {
      ...env,
      BOTMUX_SESSION_ID: 'sess-riff-json-contract',
      BOTMUX_RIFF_HOST_TOOLS: '1',
      BOTMUX_RIFF_HOST_BINDING: bindingPath,
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toMatchObject({
      success: false,
      errorCode: 'riff_host_command_unsupported',
      detail: expect.stringContaining('riff_host_command_unsupported'),
    });
  }, 60_000);

  it('the CLI --json turns session-resolution exceptions into the structured error contract', async () => {
    const env = prepareCliFixture();
    // Force the store path (no daemon) and make the SQLite engine unavailable
    // in the child; resolution throws instead of returning a result.
    rmSync(join(tempDir, 'dashboard-daemons'), { recursive: true, force: true });
    const result = await runCliWithPreload(
      ['dispatch', 'tree', '--json', '--session-id', SESSION_ID],
      env,
      join(__dirname, 'fixtures', 'force-sqlite-unavailable.ts'),
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr)).toMatchObject({
      success: false,
      errorCode: 'session_resolution_failed',
      detail: expect.stringContaining('SQLite'),
    });
  }, 60_000);

  it('accepts an inline --task-id value that starts with -- and still rejects empty or missing values', async () => {
    const env = prepareCliFixture();
    const inline = await runCli(['dispatch', 'tree', '--json', '--task-id=--release-1', '--session-id', SESSION_ID], env);
    expect(inline.status, inline.stderr).toBe(0);
    expect(JSON.parse(inline.stdout)).toMatchObject({ requirement: { id: '--release-1' } });

    const empty = await runCli(['dispatch', 'tree', '--json', '--task-id=', '--session-id', SESSION_ID], env);
    expect(empty.status).toBe(2);
    expect(empty.stdout).toBe('');
    expect(JSON.parse(empty.stderr)).toMatchObject({ success: false, errorCode: 'missing_value' });

    const separated = await runCli(['dispatch', 'tree', '--json', '--task-id', '--json', '--session-id', SESSION_ID], env);
    expect(separated.status).toBe(2);
    expect(separated.stdout).toBe('');
    expect(JSON.parse(separated.stderr)).toMatchObject({ success: false, errorCode: 'missing_value' });
  }, 60_000);
});

describe('x-botmux-expected-core-boot header', () => {
  let handle: IpcServerHandle | null = null;
  afterEach(async () => { await handle?.close(); handle = null; });

  const health = (expectedBoot?: string) => fetch(`http://127.0.0.1:${handle!.port}/__health`, {
    headers: expectedBoot === undefined ? {} : { 'x-botmux-expected-core-boot': expectedBoot },
  });

  it('fleet daemon routes headerless requests unchanged and refuses core-only boot pins with 409', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: false, coreOnlyPublicRoutes: false });
    const ok = await health();
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ ok: true });
    const conflict = await health(getDaemonBootId());
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ ok: false, error: 'core_boot_changed' });
  });

  it('core-only service serves current boot and headerless requests, and refuses mismatched boot with 409', async () => {
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: false, coreOnlyPublicRoutes: true });
    expect((await health(getDaemonBootId())).status).toBe(200);
    expect((await health()).status).toBe(200);
    const conflict = await health(`${getDaemonBootId()}-previous`);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ ok: false, error: 'core_boot_changed' });
  });
});

describe('public trigger entry external-origin classification', () => {
  let handle: IpcServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
    setLarkAppId('');
    vi.restoreAllMocks();
  });

  it('marks scripts, webhooks and the platform as external, never a report relay or a meeting delivery', async () => {
    setLarkAppId('cli_trigger_origin');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
    const previous = getActiveSessionsRegistry();
    setActiveSessionsRegistry(new Map());
    const seen: Array<boolean | undefined> = [];
    vi.spyOn(triggerSession, 'triggerSessionTurn').mockImplementation(async (_req, deps) => {
      seen.push(deps.externalRequest);
      return { ok: true, triggerId: 'trg_x', action: 'queued' } as any;
    });
    try {
      for (const source of [
        { type: 'webhook', connectorId: 'ci' },
        { type: 'ui', requestId: 'r1' },
        { type: 'ui', connectorId: 'botmux-report' },
        { type: 'vc_meeting' },
      ]) {
        const response = await fetch(`http://127.0.0.1:${handle.port}/api/trigger`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            source, target: { kind: 'turn', botId: 'cli_trigger_origin', sessionId: 'fixture-session' },
            instruction: 'run', envelope: { sourceName: 'Example', format: 'text', trusted: false },
          }),
        });
        expect(response.status).toBe(200);
      }
      expect(seen).toEqual([true, true, false, false]);
    } finally {
      setActiveSessionsRegistry(previous ?? new Map());
    }
  });
});

describe('requireBoundBot guard (unbound daemon)', () => {
  const LEGACY_ROUTES: ReadonlyArray<readonly [string, string]> = [
    ['GET', '/api/groups'], ['GET', '/api/groups/:chatId/membership'], ['POST', '/api/groups/:chatId/add-bots'],
    ['POST', '/api/groups/:chatId/disband'], ['POST', '/api/groups/:chatId/leave'], ['PUT', '/api/oncall/:chatId'],
    ['DELETE', '/api/oncall/:chatId'], ['POST', '/api/roles/batch'], ['GET', '/api/roles/:chatId'],
    ['PUT', '/api/roles/:chatId'], ['DELETE', '/api/roles/:chatId'], ['GET', '/api/message-listeners/:chatId'],
    ['PUT', '/api/message-listeners/:chatId'], ['GET', '/api/doc-watches'], ['PUT', '/api/doc-watches/:fileToken'],
    ['DELETE', '/api/doc-watches/:fileToken'], ['POST', '/api/doc-watches'], ['DELETE', '/api/message-listeners/:chatId'],
    ['GET', '/api/global-message-listener'], ['PUT', '/api/global-message-listener'], ['GET', '/api/group-message-listeners'],
    ['GET', '/api/group-message-listeners/:chatId'], ['PUT', '/api/group-message-listeners/:chatId'],
    ['GET', '/api/command-triggers'], ['PUT', '/api/command-triggers'], ['PUT', '/api/command-triggers/chats/:chatId'],
    ['GET', '/api/command-triggers/conflicts'], ['GET', '/api/groups/:chatId/members-display'], ['GET', '/api/role-profiles'],
    ['GET', '/api/role-profiles/:profileId'], ['GET', '/api/role-profiles/:profileId/:larkAppId'],
    ['PUT', '/api/role-profiles/:profileId/:larkAppId'], ['DELETE', '/api/role-profiles/:profileId/:larkAppId'],
    ['POST', '/api/role-profiles/:profileId/apply'], ['GET', '/api/bot-default-oncall'], ['PUT', '/api/bot-card-prefs'],
    ['PUT', '/api/bot-substitute-mode'], ['POST', '/api/bot-substitute-targets/resolve'], ['PUT', '/api/bot-summary-range'],
    ['PUT', '/api/bot-grant-prefs'], ['PUT', '/api/bot-brand-label'], ['PUT', '/api/bot-reply-style'],
    ['PUT', '/api/bot-ask-option-layout'], ['PUT', '/api/bot-rename'], ['PUT', '/api/bot-avatar'],
    ['GET', '/api/bot-description'], ['PUT', '/api/bot-description'], ['PUT', '/api/bot-agent'],
    ['POST', '/api/session-group-tag-auth'], ['POST', '/api/oauth-callback'], ['GET', '/api/session-group-tag-status'], ['PUT', '/api/session-group-tag-config'],
    ['GET', '/api/entry-agent-stats'], ['GET', '/api/feishu-mention-agent'], ['PUT', '/api/feishu-mention-agent'],
    ['PUT', '/api/session-group-naming-config'], ['GET', '/api/session-group-naming-config'], ['PUT', '/api/bot-env-policy'],
    ['PUT', '/api/bot-codex-auth-sync'], ['PUT', '/api/bot-trigger-user-auth'], ['GET', '/api/bot-trigger-user-auth-status'],
    ['GET', '/api/bot-trigger-user-auth/users'], ['DELETE', '/api/bot-trigger-user-auth/users/:openId'], ['PUT', '/api/bot-session-owner-reminder'],
    ['PUT', '/api/bot-sandbox'], ['PUT', '/api/bot-sandbox-paths'], ['PUT', '/api/bot-read-isolation'],
    ['PUT', '/api/bot-backend-type'], ['PUT', '/api/bot-working-dir-mode'], ['POST', '/api/groups/create'],
    ['POST', '/api/groups/transfer-owner'],
  ];

  const OKFALSE_ROUTES: ReadonlyArray<readonly [string, string]> = [
    ['GET', '/api/owner-profile'], ['GET', '/api/schedules/calendars'], ['POST', '/api/schedules'],
    ['DELETE', '/api/schedules/:id'], ['GET', '/api/blocked-users'], ['PUT', '/api/blocked-users'],
    ['PUT', '/api/chat-group-grant'], ['PUT', '/api/group-idle-close/:chatId'], ['PUT', '/api/group-serial-input/:chatId'],
    ['GET', '/api/grants/global'], ['POST', '/api/grants/global'],
    ['PUT', '/api/group-default-models/:chatId'], ['PUT', '/api/groups/:chatId/name'], ['PUT', '/api/groups/:chatId/feed-groups'],
    ['POST', '/api/groups/:chatId/messages'], ['GET', '/api/groups/:chatId/messages/:messageId'],
    ['POST', '/api/groups/:chatId/dismiss'],
    ['POST', '/api/groups/:chatId/top-notice'], ['POST', '/api/groups/:chatId/share-link'],
    ['POST', '/api/message-listeners/:chatId/preview'], ['POST', '/api/message-listeners/:chatId/run-preview'],
    ['GET', '/api/message-listeners/:chatId/run-preview/:runId'], ['PUT', '/api/bot-quota-fallback'],
    ['PUT', '/api/chat-feedback/:chatId'], ['PUT', '/api/chat-pin-streaming-card/:chatId'],
    ['GET', '/api/feedback-effective'], ['POST', '/api/bot-config/reload'],
  ];

  const BOTNOTFOUND_ROUTES: ReadonlyArray<readonly [string, string]> = [
    ['POST', '/api/sessions/spawn'], ['GET', '/api/headless/sessions'], ['POST', '/api/headless/sessions'],
    ['GET', '/api/headless/sessions/:sessionId'], ['POST', '/api/headless/sessions/:sessionId/publish'],
    ['POST', '/api/headless/sessions/:sessionId/bind'],
  ];

  const OTHER_ROUTES: ReadonlyArray<readonly [string, string, object]> = [
    ['POST', '/api/chat-reply-mode', { ok: false, reason: 'larkAppId_not_set' }],
    ['POST', '/api/trigger', { ok: false, errorCode: 'bot_not_found', error: 'larkAppId_not_set' }],
  ];

  let handle: IpcServerHandle | null = null;
  beforeAll(async () => {
    setLarkAppId('');
    setIpcAuthSecret(null);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
  });
  afterAll(async () => { await handle?.close(); handle = null; });

  const call = async (method: string, path: string) => {
    const res = await fetch(`http://127.0.0.1:${handle!.port}${path.replace(/:[a-zA-Z]+/g, 'x')}`, {
      method,
      ...(method === 'GET' || method === 'DELETE' ? {} : { headers: { 'content-type': 'application/json' }, body: '{}' }),
    });
    return { status: res.status, body: await res.json() };
  };

  it('returns 503 with exact historical body shapes across all guarded routes', async () => {
    for (const [method, path] of LEGACY_ROUTES) {
      expect(await call(method, path), `${method} ${path}`).toEqual({ status: 503, body: { error: 'larkAppId_not_set' } });
    }
    for (const [method, path] of OKFALSE_ROUTES) {
      expect(await call(method, path), `${method} ${path}`).toEqual({ status: 503, body: { ok: false, error: 'larkAppId_not_set' } });
    }
    for (const [method, path] of BOTNOTFOUND_ROUTES) {
      expect(await call(method, path), `${method} ${path}`).toEqual({ status: 503, body: { ok: false, error: 'bot_not_found' } });
    }
    for (const [method, path, body] of OTHER_ROUTES) {
      expect(await call(method, path), `${method} ${path}`).toEqual({ status: 503, body });
    }
  });
});

describe('malformed JSON body → 400 bad_json (readJsonBodyOrBadJson)', () => {
  const APP_ID = 'cli_bad_json_test';
  const ROUTES: ReadonlyArray<readonly [string, string]> = [
    ['POST', '/api/sessions/:sessionId/durable-send'], ['POST', '/api/sessions/:sessionId/native-subagent-runtime'],
    ['POST', '/api/host-overload/sweep'], ['POST', '/api/tmux-upgrade/suspend-idle'],
    ['POST', '/api/sessions/:sessionId/preview'], ['POST', '/api/sessions/:sessionId/board'],
    ['POST', '/api/sessions/:sessionId/whiteboard'], ['POST', '/api/sessions/:sessionId/rename'],
    ['POST', '/api/sessions/:sessionId/lock'], ['PUT', '/api/blocked-users'], ['PUT', '/api/chat-group-grant'],
    ['PUT', '/api/groups/:chatId/name'], ['PUT', '/api/groups/:chatId/feed-groups'], ['POST', '/api/groups/:chatId/top-notice'],
    ['POST', '/api/groups/:chatId/share-link'], ['PUT', '/api/oncall/:chatId'], ['POST', '/api/roles/batch'],
    ['POST', '/api/doc-watches'], ['PUT', '/api/global-message-listener'], ['PUT', '/api/command-triggers'],
    ['POST', '/api/role-profiles/:profileId/apply'], ['PUT', '/api/bot-quota-fallback'], ['PUT', '/api/bot-card-prefs'],
    ['PUT', '/api/bot-substitute-mode'], ['POST', '/api/bot-substitute-targets/resolve'], ['PUT', '/api/bot-summary-range'],
    ['PUT', '/api/bot-grant-prefs'], ['PUT', '/api/bot-brand-label'], ['PUT', '/api/bot-reply-style'],
    ['PUT', '/api/bot-ask-option-layout'], ['PUT', '/api/bot-rename'], ['PUT', '/api/bot-avatar'], ['PUT', '/api/bot-agent'],
    ['PUT', '/api/feishu-mention-agent'],
    ['POST', '/api/oauth-callback'], ['PUT', '/api/session-group-tag-config'], ['PUT', '/api/session-group-naming-config'],
    ['PUT', '/api/chat-feedback/:chatId'], ['PUT', '/api/chat-pin-streaming-card/:chatId'],
    ['PUT', '/api/bot-session-owner-reminder'], ['PUT', '/api/bot-sandbox'], ['PUT', '/api/bot-sandbox-paths'],
    ['PUT', '/api/bot-read-isolation'], ['PUT', '/api/bot-backend-type'], ['PUT', '/api/bot-working-dir-mode'],
    ['POST', '/api/groups/transfer-owner'],
  ];

  let dir: string;
  let configPath: string;
  let handle: IpcServerHandle | null = null;
  let previousBotsConfig: string | undefined;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ipc-bad-json-'));
    configPath = join(dir, 'bots.json');
    previousBotsConfig = process.env.BOTS_CONFIG;
    process.env.BOTS_CONFIG = configPath;
    writeFileSync(configPath, JSON.stringify([{ larkAppId: APP_ID, larkAppSecret: 'secret', cliId: 'claude-code' }], null, 2));
    __testOnly_resetBotRegistry();
    loadBotConfigs().forEach((c: any) => registerBot(c));
    setLarkAppId(APP_ID);
    setIpcAuthSecret(null);
    handle = await startIpcServer({ port: 0, host: '127.0.0.1' });
  });

  afterAll(async () => {
    await handle?.close();
    handle = null;
    setLarkAppId('');
    __testOnly_resetBotRegistry();
    if (previousBotsConfig === undefined) delete process.env.BOTS_CONFIG;
    else process.env.BOTS_CONFIG = previousBotsConfig;
    rmSync(dir, { recursive: true, force: true });
  });

  it('scoped classification rejects invalid or missing scopes before OAuth and accepts explicit arrays or explicit null', async () => {
    const endpoint = `http://127.0.0.1:${handle!.port}/api/groups/oc_current/feed-groups`;
    for (const body of [
      { actorOpenId: 'ou_operator', label: '', managedLabels: null },
      { actorOpenId: 'ou_operator', label: ' P0', managedLabels: null },
      { actorOpenId: 'ou_operator', managedLabels: null },
      { actorOpenId: 'ou_operator', label: 'P0', managedLabels: ['P1'] },
      { actorOpenId: 'ou_operator', label: 'P0', managedLabels: 'P0' },
      { actorOpenId: 'ou_operator', label: 'P0' },
      { actorOpenId: 'ou_operator', label: null },
      { actorOpenId: 'ou_operator', label: 'p0' },
    ]) {
      const response = await fetch(endpoint, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ ok: false, error: 'invalid_chat_label' });
    }
    for (const body of [
      { actorOpenId: 'ou_operator', label: 'P0', managedLabels: ['P0', 'Backlog'] },
      { actorOpenId: 'ou_operator', label: 'P0', managedLabels: null },
      { actorOpenId: 'ou_operator', label: null, managedLabels: null },
    ]) {
      const accepted = await fetch(endpoint, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      expect(accepted.status).toBe(400);
      expect(await accepted.json()).toEqual({ ok: false, error: 'user_login_required' });
    }
  });

  it('rejects malformed JSON with 400 bad_json without modifying bots.json across all routes', async () => {
    const before = readFileSync(configPath, 'utf8');
    for (const [method, path] of ROUTES) {
      const res = await fetch(`http://127.0.0.1:${handle!.port}${path.replace(/:[a-zA-Z]+/g, 'x')}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: '{',
      });
      expect(res.status, `${method} ${path}`).toBe(400);
      expect(await res.json(), `${method} ${path}`).toMatchObject({ error: 'bad_json' });
    }
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });
});
