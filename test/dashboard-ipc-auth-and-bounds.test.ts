import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
    setIpcAuthSecret('test-ipc-dispatch-tree-aperture-host-secret');
    handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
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
      [`/api/sessions/${SESSION_ID}/dispatch-tree`, { sessionId: SESSION_ID, originCapability: 'deadbeef'.repeat(8), originTurnId: TURN_ID }],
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
    ['POST', '/api/session-group-tag-auth'], ['GET', '/api/session-group-tag-status'], ['PUT', '/api/session-group-tag-config'],
    ['PUT', '/api/session-group-naming-config'], ['GET', '/api/session-group-naming-config'], ['PUT', '/api/bot-env-policy'],
    ['PUT', '/api/bot-codex-auth-sync'], ['PUT', '/api/bot-trigger-user-auth'], ['GET', '/api/bot-trigger-user-auth-status'],
    ['DELETE', '/api/bot-trigger-user-auth/users/:openId'], ['PUT', '/api/bot-session-owner-reminder'],
    ['PUT', '/api/bot-sandbox'], ['PUT', '/api/bot-sandbox-paths'], ['PUT', '/api/bot-read-isolation'],
    ['PUT', '/api/bot-backend-type'], ['PUT', '/api/bot-working-dir-mode'], ['POST', '/api/groups/create'],
    ['POST', '/api/groups/transfer-owner'],
  ];

  const OKFALSE_ROUTES: ReadonlyArray<readonly [string, string]> = [
    ['GET', '/api/owner-profile'], ['GET', '/api/schedules/calendars'], ['POST', '/api/schedules'],
    ['DELETE', '/api/schedules/:id'], ['GET', '/api/blocked-users'], ['PUT', '/api/blocked-users'],
    ['PUT', '/api/chat-group-grant'], ['PUT', '/api/group-idle-close/:chatId'], ['PUT', '/api/group-serial-input/:chatId'],
    ['PUT', '/api/group-default-models/:chatId'], ['PUT', '/api/groups/:chatId/name'], ['PUT', '/api/groups/:chatId/feed-groups'],
    ['POST', '/api/groups/:chatId/messages'], ['GET', '/api/groups/:chatId/messages/:messageId'],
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
