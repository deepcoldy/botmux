// Real loopback HTTP Dashboard + Dashboard IPC Server + live SSE + React UI E2E tests
// for the interactive Qoder permission mode switcher in SessionDetailsDrawer.
import { afterEach, describe, expect, it } from 'vitest';
import { EventEmitter, once } from 'node:events';
import { createServer as createNetServer } from 'node:net';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';

import { config } from '../src/config.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { setActiveSessionsRegistry } from '../src/core/worker-pool.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { loopbackFetch, type LoopbackFetchInit } from '../src/core/loopback-fetch.js';
import { loadOrCreatePersistedToken } from '../src/dashboard/auth.js';
import * as sessionStore from '../src/services/session-store.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import {
  SessionDetailsDrawer,
  SessionsTableBase,
} from '../src/dashboard/web/sessions-page.js';
import { QoderRuntimeModeControl, type QoderModeSwitchResult } from '../src/dashboard/web/session-qoder-metadata.js';
import { ui } from '../src/dashboard/web/ui.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

async function reserveEphemeralPort(): Promise<number> {
  const srv = createNetServer();
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const port = (srv.address() as import('node:net').AddressInfo).port;
  await new Promise<void>(done => srv.close(() => done()));
  return port;
}

async function httpJson(url: string, init: LoopbackFetchInit = {}): Promise<{ status: number; body: any }> {
  const res = await loopbackFetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
  const text = await res.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

async function stopChild(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5_000);
  timer.unref();
  try { await closed; } finally { clearTimeout(timer); }
}

class FakeQoderWorker extends EventEmitter {
  killed = false;
  connected = true;
  pid = 42424;
  readonly sent: any[] = [];
  nextModeReply: ((msg: any) => any) | undefined;

  send(msg: any): boolean {
    this.sent.push(msg);
    if (msg?.type === 'qoder_mode' && this.nextModeReply) {
      const reply = this.nextModeReply(msg);
      if (reply) {
        queueMicrotask(() => {
          this.emit('message', {
            type: 'qoder_mode_result',
            requestId: msg.requestId,
            ...reply,
          });
        });
      }
    }
    return true;
  }

  emitDeferredModeResult(requestId: string, payload: Record<string, unknown>): void {
    this.emit('message', {
      type: 'qoder_mode_result',
      requestId,
      deferredFinal: true,
      ...payload,
    });
  }
}

interface SseEvent {
  event: string;
  data: any;
}

async function openDashboardSse(
  baseUrl: string,
  cookie: string,
): Promise<{
  events: SseEvent[];
  waitFor: (predicate: (ev: SseEvent) => boolean, timeoutMs?: number) => Promise<SseEvent>;
  close: () => void;
}> {
  const controller = new AbortController();
  const res = await fetch(`${baseUrl}/events`, {
    headers: { cookie, accept: 'text/event-stream' },
    signal: controller.signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to open SSE stream: HTTP ${res.status}`);
  }
  const events: SseEvent[] = [];
  const waiters: Array<{ predicate: (ev: SseEvent) => boolean; resolve: (ev: SseEvent) => void }> = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const rawLine of frame.split('\n')) {
            const line = rawLine.replace(/\r$/, '');
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            let parsed: any = dataLines.join('\n');
            try { parsed = JSON.parse(parsed); } catch { /* raw string */ }
            const ev: SseEvent = { event: eventName, data: parsed };
            events.push(ev);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i]!.predicate(ev)) {
                const waiter = waiters.splice(i, 1)[0]!;
                waiter.resolve(ev);
              }
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* stream closed */
    }
  })();
  void pump;

  return {
    events,
    waitFor(predicate, timeoutMs = 8_000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<SseEvent>((resolveWait, rejectWait) => {
        const entry = {
          predicate,
          resolve: (ev: SseEvent) => {
            clearTimeout(timer);
            resolveWait(ev);
          },
        };
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          rejectWait(new Error(`Timed out waiting for SSE event; seen=${JSON.stringify(events)}`));
        }, timeoutMs);
        waiters.push(entry);
      });
    },
    close() {
      controller.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

describe('Dashboard Qoder interactive mode switcher — real HTTP + SSE E2E', () => {
  const originalDataDir = config.session.dataDir;
  let root = '';
  let ipcHandle: IpcServerHandle | null = null;
  let dashboardChild: ChildProcess | undefined;
  let closeSse: (() => void) | undefined;

  afterEach(async () => {
    closeSse?.();
    closeSse = undefined;
    await stopChild(dashboardChild);
    dashboardChild = undefined;
    if (ipcHandle) {
      await ipcHandle.close();
      ipcHandle = null;
    }
    setIpcAuthSecret(null);
    setActiveSessionsRegistry(undefined);
    __testOnly_resetBotRegistry();
    config.session.dataDir = originalDataDir;
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
  });

  it('switches modes end-to-end via real Dashboard HTTP -> HMAC IPC -> updateQoderMode -> live SSE and enforces all guardrails', async () => {
    root = mkdtempSync(join(tmpdir(), 'botmux-qoder-mode-e2e-'));
    const isolatedHome = join(root, 'home');
    const botmuxDir = join(isolatedHome, '.botmux');
    const dataDir = join(botmuxDir, 'data');
    const registryDir = join(dataDir, 'dashboard-daemons');
    const botsPath = join(botmuxDir, 'bots.json');
    const workDir = join(root, 'workspace');
    mkdirSync(registryDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });

    const secret = 'isolated-qoder-mode-e2e-secret';
    const appId = 'cli_qoder_mode_e2e';
    writeFileSync(join(botmuxDir, '.dashboard-secret'), secret, { mode: 0o600 });
    writeFileSync(join(botmuxDir, '.data-dir'), `${dataDir}\n`, { mode: 0o600 });
    writeFileSync(join(botmuxDir, '.env'), '', { mode: 0o600 });
    writeFileSync(botsPath, JSON.stringify([
      { larkAppId: appId, larkAppSecret: 'fixture-only', botName: 'Qoder Bot', cliId: 'qodercli' },
    ]));
    const token = loadOrCreatePersistedToken(join(botmuxDir, '.dashboard-token'));

    config.session.dataDir = dataDir;
    __testOnly_resetBotRegistry();
    registerBot({
      larkAppId: appId,
      larkAppSecret: '',
      apiOnly: true,
      cliId: 'qodercli',
      allowedUsers: [],
    });
    sessionStore.init(appId, { owner: true });

    const active = new Map<string, any>();
    setActiveSessionsRegistry(active);

    const makeSession = (opts: {
      key: string;
      sessionId: string;
      rootMessageId: string;
      cliId: string;
      runtimeMode?: string;
      disableCliBypass?: boolean;
      adopted?: boolean;
      remote?: boolean;
    }) => {
      const worker = new FakeQoderWorker();
      const nowIso = new Date().toISOString();
      const session: any = {
        sessionId: opts.sessionId,
        larkAppId: appId,
        chatId: 'oc_qoder_mode_e2e',
        rootMessageId: opts.rootMessageId,
        cliId: opts.cliId,
        cliSessionId: `native-${opts.sessionId}`,
        workerGeneration: 1,
        status: 'active',
        workingDir: workDir,
        title: `Session ${opts.sessionId}`,
        titleSource: 'initial',
        createdAt: nowIso,
        lastMessageAt: nowIso,
        ...(opts.remote ? { backendType: 'riff' } : { backendType: 'local' }),
        ...(opts.adopted ? { adoptedFrom: { source: 'tmux', tmuxTarget: '0:0.0' } } : {}),
      };
      sessionStore.updateSession(session);
      const ds: any = {
        worker,
        workerGeneration: 1,
        workerReady: true,
        cliReady: true,
        larkAppId: appId,
        chatId: 'oc_qoder_mode_e2e',
        chatType: 'group',
        scope: 'thread',
        workingDir: workDir,
        lastScreenStatus: 'idle',
        spawnedAt: Date.now(),
        lastMessageAt: Date.now(),
        activeRuntimeMode: opts.runtimeMode,
        initConfig: {
          cliId: opts.cliId,
          ...(opts.disableCliBypass ? { disableCliBypass: true } : {}),
          ...(opts.adopted ? { adoptMode: true } : {}),
        },
        ...(opts.adopted ? { adoptedFrom: { source: 'tmux', tmuxTarget: '0:0.0' } } : {}),
        session,
      };
      active.set(opts.key, ds);
      return { ds, worker };
    };

    const normal = makeSession({
      key: `${appId}:om_qoder_normal`,
      sessionId: 'sess-qoder-normal',
      rootMessageId: 'om_qoder_normal',
      cliId: 'qodercli',
      runtimeMode: 'default',
    });
    const bypassBlocked = makeSession({
      key: `${appId}:om_qoder_bypass_blocked`,
      sessionId: 'sess-qoder-bypass-blocked',
      rootMessageId: 'om_qoder_bypass_blocked',
      cliId: 'qodercli',
      runtimeMode: 'default',
      disableCliBypass: true,
    });
    const claudeSession = makeSession({
      key: `${appId}:om_claude_other`,
      sessionId: 'sess-claude-other',
      rootMessageId: 'om_claude_other',
      cliId: 'claude-code',
    });
    const adoptSession = makeSession({
      key: `${appId}:om_qoder_adopt`,
      sessionId: 'sess-qoder-adopt',
      rootMessageId: 'om_qoder_adopt',
      cliId: 'qodercli',
      runtimeMode: 'default',
      adopted: true,
    });
    const remoteSession = makeSession({
      key: `${appId}:om_qoder_remote`,
      sessionId: 'sess-qoder-remote',
      rootMessageId: 'om_qoder_remote',
      cliId: 'qodercli',
      runtimeMode: 'default',
      remote: true,
    });
    const closedNowIso = new Date().toISOString();
    sessionStore.updateSession({
      sessionId: 'sess-qoder-closed',
      larkAppId: appId,
      chatId: 'oc_qoder_mode_e2e',
      rootMessageId: 'om_qoder_closed',
      cliId: 'qodercli',
      cliSessionId: 'native-sess-qoder-closed',
      workerGeneration: 1,
      status: 'closed',
      workingDir: workDir,
      title: 'Session sess-qoder-closed',
      titleSource: 'initial',
      createdAt: closedNowIso,
      lastMessageAt: closedNowIso,
      closedAt: closedNowIso,
      backendType: 'local',
    } as any);

    setLarkAppId(appId);
    setIpcAuthSecret(secret);
    ipcHandle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });

    writeFileSync(join(registryDir, `${appId}.json`), JSON.stringify({
      larkAppId: appId,
      botName: 'Qoder Bot',
      botIndex: 0,
      ipcPort: ipcHandle.port,
      pid: process.pid,
      startedAt: Date.now(),
      lastHeartbeat: Date.now(),
    }));

    const dashPort = await reserveEphemeralPort();
    dashboardChild = spawnTsScript(resolve('src/index-dashboard.ts'), [], {
      cwd: resolve('.'),
      env: {
        ...process.env,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
        SESSION_DATA_DIR: dataDir,
        BOTS_CONFIG: botsPath,
        BOTMUX_DASHBOARD_PORT: String(dashPort),
        BOTMUX_DASHBOARD_HOST: '127.0.0.1',
        BOTMUX_DASHBOARD_PUBLIC_READONLY: 'false',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let dashLogs = '';
    dashboardChild.stdout?.on('data', chunk => { dashLogs += String(chunk); });
    dashboardChild.stderr?.on('data', chunk => { dashLogs += String(chunk); });

    const cookie = `botmux_dashboard_token=${token}`;
    const authHeaders = { cookie, 'content-type': 'application/json' };
    let base = '';
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (dashboardChild.exitCode !== null || dashboardChild.signalCode !== null) {
        throw new Error(`Dashboard exited early:\n${dashLogs}`);
      }
      try {
        const port = Number(readFileSync(join(botmuxDir, '.dashboard-port'), 'utf8').trim());
        const candidate = `http://127.0.0.1:${port}`;
        const snap = await httpJson(`${candidate}/api/sessions`, { headers: authHeaders });
        if (
          snap.status === 200
          && Array.isArray(snap.body.sessions)
          && snap.body.sessions.some((r: any) => r.sessionId === 'sess-qoder-normal')
          && snap.body.sessions.some((r: any) => r.sessionId === 'sess-qoder-bypass-blocked')
        ) {
          base = candidate;
          break;
        }
      } catch { /* wait for dashboard startup + daemon hydrate */ }
      await new Promise(r => setTimeout(r, 75));
    }
    expect(base, dashLogs).not.toBe('');

    // Verify initial hydrated session rows expose qoderModeBypassBlocked only where blocked
    const initialSnap = await httpJson(`${base}/api/sessions`, { headers: authHeaders });
    const normalRow = initialSnap.body.sessions.find((r: any) => r.sessionId === 'sess-qoder-normal');
    const blockedRow = initialSnap.body.sessions.find((r: any) => r.sessionId === 'sess-qoder-bypass-blocked');
    expect(normalRow.runtimeMode).toBe('default');
    expect(normalRow.qoderModeBypassBlocked).toBeUndefined();
    expect(blockedRow.runtimeMode).toBe('default');
    expect(blockedRow.qoderModeBypassBlocked).toBe(true);

    // Open a real Dashboard SSE stream to verify live runtimeMode broadcast
    const sse = await openDashboardSse(base, cookie);
    closeSse = sse.close;

    // 1. Happy path: default -> acceptEdits via real HTTP POST -> real updateQoderMode -> live SSE
    normal.worker.nextModeReply = msg => ({
      status: 'applied',
      mode: msg.mode,
      observedMode: msg.mode,
    });
    const appliedRes = await httpJson(`${base}/api/sessions/sess-qoder-normal/mode`, {
      method: 'POST',
      headers: { ...authHeaders, origin: base },
      body: JSON.stringify({ mode: 'acceptEdits' }),
    });
    expect(appliedRes.status).toBe(200);
    expect(appliedRes.body).toEqual({
      ok: true,
      status: 'applied',
      mode: 'acceptEdits',
      currentMode: 'acceptEdits',
    });
    expect(normal.worker.sent).toHaveLength(1);
    expect(normal.worker.sent[0]).toMatchObject({ type: 'qoder_mode', mode: 'acceptEdits' });
    expect(normal.ds.activeRuntimeMode).toBe('acceptEdits');
    expect(normal.ds.session.qoderMode).toBe('acceptEdits');

    const sseApplied = await sse.waitFor(
      ev => ev.event === 'session.update'
        && ev.data?.body?.sessionId === 'sess-qoder-normal'
        && ev.data?.body?.patch?.runtimeMode === 'acceptEdits',
    );
    expect(sseApplied.data.body.patch.runtimeMode).toBe('acceptEdits');

    // 2. Deferred busy path: returns 200 { ok: true, status: 'future_only', ... } then broadcasts on completion
    let deferredRequestId = '';
    normal.worker.nextModeReply = msg => {
      deferredRequestId = msg.requestId;
      return { status: 'future_only', mode: msg.mode };
    };
    const deferredRes = await httpJson(`${base}/api/sessions/sess-qoder-normal/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'auto' }),
    });
    expect(deferredRes.status).toBe(200);
    expect(deferredRes.body).toEqual({
      ok: true,
      status: 'future_only',
      mode: 'auto',
      requestId: deferredRequestId,
      currentMode: 'acceptEdits',
    });
    expect(deferredRequestId).not.toBe('');

    normal.worker.emitDeferredModeResult(deferredRequestId, {
      status: 'applied',
      mode: 'auto',
      observedMode: 'auto',
    });
    const sseDeferred = await sse.waitFor(
      ev => ev.event === 'session.update'
        && ev.data?.body?.sessionId === 'sess-qoder-normal'
        && ev.data?.body?.patch?.runtimeMode === 'auto',
    );
    expect(sseDeferred.data.body.patch.runtimeMode).toBe('auto');

    // 2b. Deferred terminal failure (worker invalidated / rejected after the turn)
    // must reach the Dashboard as a terminal patch so the UI stops showing a stale pending mode.
    const deferredErrorRes = await httpJson(`${base}/api/sessions/sess-qoder-normal/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'dontAsk' }),
    });
    expect(deferredErrorRes.status).toBe(200);
    expect(deferredErrorRes.body.status).toBe('future_only');
    normal.worker.emitDeferredModeResult(deferredRequestId, {
      status: 'error',
      reason: 'Qoder worker exited before deferred mode switch settled.',
    });
    const sseDeferredError = await sse.waitFor(
      ev => ev.event === 'session.update'
        && ev.data?.body?.sessionId === 'sess-qoder-normal'
        && ev.data?.body?.patch?.qoderModeTerminal?.status === 'error',
    );
    expect(sseDeferredError.data.body.patch.qoderModeTerminal).toMatchObject({ status: 'error' });
    expect(sseDeferredError.data.body.patch.qoderModeTerminal.requestId).toBe(deferredRequestId);

    // 2c. A real worker 'exit' after future_only synthesizes an error terminal that
    // MUST carry the closure requestId, so it can be correlated and never looks idless.
    const exitRes = await httpJson(`${base}/api/sessions/sess-qoder-normal/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'default' }),
    });
    expect(exitRes.status).toBe(200);
    expect(exitRes.body.status).toBe('future_only');
    const exitRequestId = exitRes.body.requestId as string;
    expect(exitRequestId).toBeTruthy();
    normal.worker.emit('exit');
    const sseExitTerminal = await sse.waitFor(
      ev => ev.event === 'session.update'
        && ev.data?.body?.sessionId === 'sess-qoder-normal'
        && ev.data?.body?.patch?.qoderModeTerminal?.requestId === exitRequestId,
    );
    expect(sseExitTerminal.data.body.patch.qoderModeTerminal).toMatchObject({ status: 'error', requestId: exitRequestId });

    // 3. Hard security ceiling: disableCliBypass: true rejects `yolo` with 403 and NEVER calls worker!
    bypassBlocked.worker.nextModeReply = msg => ({
      status: 'applied',
      mode: msg.mode,
      observedMode: msg.mode,
    });
    const yoloBlockedRes = await httpJson(`${base}/api/sessions/sess-qoder-bypass-blocked/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'yolo' }),
    });
    expect(yoloBlockedRes.status).toBe(403);
    expect(yoloBlockedRes.body).toEqual({ ok: false, error: 'disable_cli_bypass' });
    expect(bypassBlocked.worker.sent).toHaveLength(0);

    // Ergonomic alias `bypass_permissions` also maps to `yolo` and is rejected with 403
    const aliasBlockedRes = await httpJson(`${base}/api/sessions/sess-qoder-bypass-blocked/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'bypass_permissions' }),
    });
    expect(aliasBlockedRes.status).toBe(403);
    expect(aliasBlockedRes.body).toEqual({ ok: false, error: 'disable_cli_bypass' });
    expect(bypassBlocked.worker.sent).toHaveLength(0);

    // Non-yolo mode (`acceptEdits`) is STILL allowed on a disableCliBypass session!
    const allowedRes = await httpJson(`${base}/api/sessions/sess-qoder-bypass-blocked/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'acceptEdits' }),
    });
    expect(allowedRes.status).toBe(200);
    expect(allowedRes.body).toEqual({
      ok: true,
      status: 'applied',
      mode: 'acceptEdits',
      currentMode: 'acceptEdits',
    });
    expect(bypassBlocked.worker.sent).toHaveLength(1);
    expect(bypassBlocked.worker.sent[0]).toMatchObject({ type: 'qoder_mode', mode: 'acceptEdits' });

    // 4. CSRF / Cross-origin rejection: Origin: https://evil.example rejected with 403
    const sentBeforeCsrf = normal.worker.sent.length;
    const evilOriginRes = await httpJson(`${base}/api/sessions/sess-qoder-normal/mode`, {
      method: 'POST',
      headers: { ...authHeaders, origin: 'https://evil.example' },
      body: JSON.stringify({ mode: 'dontAsk' }),
    });
    expect(evilOriginRes.status).toBe(403);
    expect(normal.worker.sent.length).toBe(sentBeforeCsrf);

    // 5. Anonymous viewer rejection (even under publicReadOnly: true) + anonymous redaction of qoderModeBypassBlocked
    expect((await httpJson(`${base}/api/settings`, {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({ publicReadOnly: true }),
    })).status).toBe(200);

    const anonSnap = await httpJson(`${base}/api/sessions`);
    expect(anonSnap.status).toBe(200);
    const anonBlockedRow = anonSnap.body.sessions.find((r: any) => r.sessionId === 'sess-qoder-bypass-blocked');
    expect(anonBlockedRow.runtimeMode).toBeUndefined();
    expect(anonBlockedRow.qoderModeBypassBlocked).toBeUndefined();

    const anonPostRes = await httpJson(`${base}/api/sessions/sess-qoder-normal/mode`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'default' }),
    });
    expect(anonPostRes.status).toBe(401);
    expect(normal.worker.sent.length).toBe(sentBeforeCsrf);

    // 6. Non-qoder session (claude-code), invalid mode (plan), shared-adopt, remote-backend, missing session
    const nonQoderRes = await httpJson(`${base}/api/sessions/sess-claude-other/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'acceptEdits' }),
    });
    expect(nonQoderRes.status).toBe(400);
    expect(nonQoderRes.body).toEqual({ ok: false, error: 'qoder_only' });
    expect(claudeSession.worker.sent).toHaveLength(0);

    const invalidModeRes = await httpJson(`${base}/api/sessions/sess-qoder-normal/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'plan' }),
    });
    expect(invalidModeRes.status).toBe(400);
    expect(invalidModeRes.body).toEqual({
      ok: false,
      error: 'invalid_mode',
      choices: ['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo'],
    });
    expect(normal.worker.sent.length).toBe(sentBeforeCsrf);

    const adoptRes = await httpJson(`${base}/api/sessions/sess-qoder-adopt/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'acceptEdits' }),
    });
    expect(adoptRes.status).toBe(409);
    expect(adoptRes.body).toEqual({ ok: false, error: 'shared_adopt_unsupported' });
    expect(adoptSession.worker.sent).toHaveLength(0);

    const remoteRes = await httpJson(`${base}/api/sessions/sess-qoder-remote/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'acceptEdits' }),
    });
    expect(remoteRes.status).toBe(409);
    expect(remoteRes.body).toEqual({ ok: false, error: 'remote_backend_unsupported' });
    expect(remoteSession.worker.sent).toHaveLength(0);

    const closedRes = await httpJson(`${base}/api/sessions/sess-qoder-closed/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'acceptEdits' }),
    });
    expect(closedRes.status).toBe(409);
    expect(closedRes.body).toEqual({ ok: false, error: 'session_closed' });

    const missingRes = await httpJson(`${base}/api/sessions/non-existent-session/mode`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ mode: 'default' }),
    });
    expect(missingRes.status).toBe(404);
    expect(missingRes.body).toEqual({ ok: false, error: 'unknown_session' });
  }, 30_000);
});

describe('Dashboard Qoder interactive mode switcher — React UI rendering & interaction', () => {
  let renderer: TestRenderer.ReactTestRenderer | undefined;
  const origAuthed = ui.authed;

  afterEach(async () => {
    if (renderer) {
      await act(async () => renderer!.unmount());
      renderer = undefined;
    }
    ui.authed = origAuthed;
  });

  const drawerCallbacks = {
    onClose: () => {},
    locateSession: async () => false,
    openHistory: () => {},
    resumeSession: async () => false,
    restartSession: async () => false,
    closeSession: async () => false,
    setSessionLocked: async () => false,
    startSession: async () => false,
    onTakeover: () => {},
    onOpenTerminal: () => {},
  };

  function renderDrawerHtml(row: Record<string, unknown>, authed?: boolean): string {
    return renderToStaticMarkup(createElement(SessionDetailsDrawer, {
      ...drawerCallbacks,
      row,
      ...(authed !== undefined ? { authed } : {}),
    }));
  }

  function renderTableHtml(rows: Array<Record<string, unknown>>): string {
    return renderToStaticMarkup(createElement(SessionsTableBase, {
      rows,
      limit: 50,
      onShowMore: () => {},
      selected: new Set<string>(),
      hidden: false,
      sortKey: 'lastMessageAt',
      sortDir: 'desc',
      selectAllChecked: false,
      selectAllIndeterminate: false,
      selectAllDisabled: false,
      hiddenColumns: new Set<string>(),
      onToggleColumn: () => {},
      onResetColumns: () => {},
      onOpen: () => {},
      onSelect: () => {},
      onSelectAll: () => {},
      onSort: () => {},
    }));
  }

  const baseQoderRow = {
    sessionId: 'sess-ui-qoder-1',
    larkAppId: 'cli_ui_qoder',
    botName: 'Qoder Bot',
    cliId: 'qodercli',
    status: 'working',
    adopt: false,
    title: 'Interactive Qoder Session',
    chatId: 'oc_ui',
    rootMessageId: 'om_ui',
    workingDir: '/workspace',
    runtimeMode: 'default',
  };

  it('renders interactive <select> in SessionDetailsDrawer for active qodercli sessions while keeping table badges compact read-only', () => {
    ui.authed = true;
    const tableHtml = renderTableHtml([baseQoderRow]);
    expect(tableHtml).toContain('session-runtime-mode-badge');
    expect(tableHtml).toContain('data-runtime-mode="default"');
    expect(tableHtml).not.toContain('data-qoder-mode-select');

    const drawerHtml = renderDrawerHtml(baseQoderRow);
    expect(drawerHtml).toContain('data-qoder-mode-select=""');
    expect(drawerHtml).toContain('data-runtime-mode="default"');
    for (const mode of ['default', 'acceptEdits', 'auto', 'dontAsk', 'yolo']) {
      expect(drawerHtml).toContain(`value="${mode}"`);
    }
    expect(drawerHtml).not.toContain('data-qoder-mode-blocked="true"');
  });

  it('disables the yolo option when qoderModeBypassBlocked is true', () => {
    ui.authed = true;
    const html = renderDrawerHtml({ ...baseQoderRow, qoderModeBypassBlocked: true });
    expect(html).toContain('data-qoder-mode-select=""');
    expect(html).toContain('data-qoder-bypass-blocked="true"');
    expect(html).toMatch(/<option[^>]*value="yolo"[^>]*disabled=""[^>]*data-qoder-mode-blocked="true"/);
    expect(html).not.toMatch(/<option[^>]*value="acceptEdits"[^>]*disabled/);
  });

  it('stays read-only for anonymous viewers and for closed, dormant, adopted, remote, or non-qoder sessions', () => {
    ui.authed = false;
    const anonDrawer = renderDrawerHtml(baseQoderRow);
    expect(anonDrawer).not.toContain('data-qoder-mode-select');
    expect(anonDrawer).toContain('session-runtime-mode-badge');

    ui.authed = true;
    expect(renderDrawerHtml(baseQoderRow, false)).not.toContain('data-qoder-mode-select');
    expect(renderDrawerHtml({ ...baseQoderRow, status: 'closed' })).not.toContain('data-qoder-mode-select');
    expect(renderDrawerHtml({ ...baseQoderRow, status: 'dormant' })).not.toContain('data-qoder-mode-select');
    expect(renderDrawerHtml({ ...baseQoderRow, adopt: true })).not.toContain('data-qoder-mode-select');
    expect(renderDrawerHtml({ ...baseQoderRow, backendType: 'riff' })).not.toContain('data-qoder-mode-select');
    expect(renderDrawerHtml({ ...baseQoderRow, cliId: 'claude-code' })).not.toContain('data-qoder-mode-select');
  });

  it('handles immediate apply, deferred future_only + SSE convergence, and error feedback interactively', async () => {
    ui.authed = true;
    const appliedCalls: Array<{ sessionId: string; mode: string }> = [];
    const requests: Array<{ sessionId: string; mode: string }> = [];
    let nextResult: any = { ok: true, status: 'applied', mode: 'acceptEdits', currentMode: 'acceptEdits' };

    const onSwitchMode = async (row: any, mode: string) => {
      requests.push({ sessionId: row.sessionId, mode });
      return nextResult;
    };

    await act(async () => {
      renderer = TestRenderer.create(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'default' },
        authed: true,
        onSwitchMode,
        onModeApplied: (sessionId, mode) => appliedCalls.push({ sessionId, mode }),
      }));
    });

    const select = () => renderer!.root.findByType('select');
    expect(select().props.value).toBe('default');

    // Immediate applied transition
    await act(async () => {
      await select().props.onChange({ target: { value: 'acceptEdits' } });
    });
    expect(requests).toEqual([{ sessionId: 'sess-ui-qoder-1', mode: 'acceptEdits' }]);
    expect(appliedCalls).toEqual([{ sessionId: 'sess-ui-qoder-1', mode: 'acceptEdits' }]);
    expect(renderer!.root.findByProps({ 'data-qoder-mode-feedback': 'success' })).toBeTruthy();

    // Deferred busy transition -> stays pending until SSE updates row.runtimeMode
    nextResult = { ok: true, status: 'future_only', mode: 'auto', currentMode: 'acceptEdits' };
    await act(async () => {
      renderer!.update(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'acceptEdits' },
        authed: true,
        onSwitchMode,
        onModeApplied: (sessionId, mode) => appliedCalls.push({ sessionId, mode }),
      }));
    });
    await act(async () => {
      await select().props.onChange({ target: { value: 'auto' } });
    });
    expect(renderer!.root.findByProps({ 'data-qoder-mode-feedback': 'info' })).toBeTruthy();
    expect(renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' }).props['data-qoder-mode-pending']).toBe('auto');

    // Live SSE patch arrives with runtimeMode: 'auto' -> clears pending and marks applied
    await act(async () => {
      renderer!.update(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'auto' },
        authed: true,
        onSwitchMode,
        onModeApplied: (sessionId, mode) => appliedCalls.push({ sessionId, mode }),
      }));
    });
    expect(renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' }).props['data-qoder-mode-pending']).toBeUndefined();
    expect(renderer!.root.findByProps({ 'data-qoder-mode-feedback': 'success' })).toBeTruthy();

    // Error response (e.g. 403 disable_cli_bypass) shows error feedback without corrupting mode
    nextResult = { ok: false, error: 'disable_cli_bypass', httpStatus: 403 };
    await act(async () => {
      await select().props.onChange({ target: { value: 'yolo' } });
    });
    expect(renderer!.root.findByProps({ 'data-qoder-mode-feedback': 'error' })).toBeTruthy();
    expect(select().props.value).toBe('auto');
  });

  it('stops showing a stale deferred mode when another entry applies a different authoritative mode', async () => {
    ui.authed = true;
    const onSwitchMode = async () => ({ ok: true, status: 'future_only' as const, mode: 'auto' });

    await act(async () => {
      renderer = TestRenderer.create(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'default' },
        authed: true,
        onSwitchMode,
      }));
    });
    const switcher = () => renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' });
    const select = () => renderer!.root.findByType('select');

    await act(async () => {
      await select().props.onChange({ target: { value: 'auto' } });
    });
    expect(switcher().props['data-qoder-mode-pending']).toBe('auto');

    // Another entry supersedes the deferred `auto` and the daemon broadcasts the applied `yolo`.
    await act(async () => {
      renderer!.update(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'yolo' },
        authed: true,
        onSwitchMode,
      }));
    });

    expect(switcher().props['data-qoder-mode-pending']).toBeUndefined();
    expect(select().props.value).toBe('yolo');
    // The stale request must not be reported as successfully applied.
    expect(renderer!.root.findAllByProps({ 'data-qoder-mode-feedback': 'success' })).toHaveLength(0);
  });

  it('clears pending and reports an error when the backend terminal patch says the deferred switch failed', async () => {
    ui.authed = true;
    const onSwitchMode = async () => ({ ok: true, status: 'future_only' as const, mode: 'auto' });

    await act(async () => {
      renderer = TestRenderer.create(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'default' },
        authed: true,
        onSwitchMode,
      }));
    });
    const switcher = () => renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' });
    const select = () => renderer!.root.findByType('select');

    await act(async () => {
      await select().props.onChange({ target: { value: 'auto' } });
    });
    expect(switcher().props['data-qoder-mode-pending']).toBe('auto');

    // Terminal deferred-failure patch (worker invalidated / CLI rejected after the turn).
    await act(async () => {
      renderer!.update(createElement(QoderRuntimeModeControl, {
        row: {
          ...baseQoderRow,
          runtimeMode: 'default',
          qoderModeTerminal: { status: 'error', mode: 'auto' },
        },
        authed: true,
        onSwitchMode,
      }));
    });

    expect(switcher().props['data-qoder-mode-pending']).toBeUndefined();
    expect(select().props.value).toBe('default');
    expect(renderer!.root.findByProps({ 'data-qoder-mode-feedback': 'error' })).toBeTruthy();
  });

  it('drops a pending selection when the session becomes dormant (worker lost) and restores truth on revive', async () => {
    ui.authed = true;
    const onSwitchMode = async () => ({ ok: true, status: 'future_only' as const, mode: 'auto' });

    await act(async () => {
      renderer = TestRenderer.create(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'default' },
        authed: true,
        onSwitchMode,
      }));
    });
    const select = () => renderer!.root.findByType('select');
    await act(async () => {
      await select().props.onChange({ target: { value: 'auto' } });
    });

    // Worker dies -> row dormant -> read-only badge, no stale select.
    await act(async () => {
      renderer!.update(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, status: 'dormant', runtimeMode: 'default' },
        authed: true,
        onSwitchMode,
      }));
    });
    expect(renderer!.root.findAllByType('select')).toHaveLength(0);
    expect(renderer!.root.findByProps({ className: 'session-runtime-mode-badge' })).toBeTruthy();

    // New worker revives the session: the select returns showing authoritative mode, not the stale pending.
    await act(async () => {
      renderer!.update(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, status: 'working', runtimeMode: 'default' },
        authed: true,
        onSwitchMode,
      }));
    });
    expect(renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' }).props['data-qoder-mode-pending']).toBeUndefined();
    expect(renderer!.root.findByType('select').props.value).toBe('default');
  });

  it('replays a matching terminal patch that arrived before the POST response established pending', async () => {
    ui.authed = true;
    let resolveSwitch: (result: QoderModeSwitchResult) => void = () => {};
    const onSwitchMode = () => new Promise<QoderModeSwitchResult>(resolve => { resolveSwitch = resolve; });

    await act(async () => {
      renderer = TestRenderer.create(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'default' },
        authed: true,
        onSwitchMode,
      }));
    });
    const select = () => renderer!.root.findByType('select');

    // Start the request; the POST promise is still pending so `pending` is null.
    let changePromise: Promise<void> | undefined;
    await act(async () => {
      changePromise = select().props.onChange({ target: { value: 'auto' } });
      await Promise.resolve();
    });
    expect(renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' }).props['data-qoder-mode-pending']).toBeUndefined();

    // The terminal SSE (same requestId) is applied before the POST response resolves.
    await act(async () => {
      renderer!.update(createElement(QoderRuntimeModeControl, {
        row: {
          ...baseQoderRow,
          runtimeMode: 'default',
          qoderModeTerminal: { requestId: 'req-early', status: 'error', mode: 'auto' },
        },
        authed: true,
        onSwitchMode,
      }));
    });

    // POST finally resolves future_only with the same requestId.
    await act(async () => {
      resolveSwitch({ ok: true, status: 'future_only', mode: 'auto', requestId: 'req-early' });
      await changePromise;
    });

    const switcher = renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' });
    expect(switcher.props['data-qoder-mode-pending']).toBeUndefined();
    expect(renderer!.root.findByProps({ 'data-qoder-mode-feedback': 'error' })).toBeTruthy();
    expect(select().props.value).toBe('default');
  });

  it('does not settle a pending request from a terminal patch carrying a different requestId', async () => {
    ui.authed = true;
    const onSwitchMode = async () => ({ ok: true, status: 'future_only' as const, mode: 'auto', requestId: 'req-current' });

    await act(async () => {
      renderer = TestRenderer.create(createElement(QoderRuntimeModeControl, {
        row: {
          ...baseQoderRow,
          runtimeMode: 'default',
          qoderModeTerminal: { requestId: 'req-other', status: 'error' },
        },
        authed: true,
        onSwitchMode,
      }));
    });
    await act(async () => {
      await renderer!.root.findByType('select').props.onChange({ target: { value: 'auto' } });
    });

    // The stale terminal for another request must not clear the current pending.
    expect(renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' }).props['data-qoder-mode-pending']).toBe('auto');
    expect(renderer!.root.findAllByProps({ 'data-qoder-mode-feedback': 'error' })).toHaveLength(0);
  });

  it('does not let a stale idless terminal (old worker-exit synthesis) settle a new identified request', async () => {
    ui.authed = true;
    // An idless terminal left on the row by an older request / older daemon.
    const staleIdlessTerminal = { status: 'error', mode: 'auto' } as const;
    const onSwitchMode = async () => ({ ok: true, status: 'future_only' as const, mode: 'auto', requestId: 'req-new' });

    await act(async () => {
      renderer = TestRenderer.create(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'default', qoderModeTerminal: staleIdlessTerminal },
        authed: true,
        onSwitchMode,
      }));
    });
    await act(async () => {
      await renderer!.root.findByType('select').props.onChange({ target: { value: 'auto' } });
    });

    // The new identified request must remain pending and show no failure.
    expect(renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' }).props['data-qoder-mode-pending']).toBe('auto');
    expect(renderer!.root.findAllByProps({ 'data-qoder-mode-feedback': 'error' })).toHaveLength(0);
    expect(renderer!.root.findByType('select').props.value).toBe('auto');
  });

  it('settles the current request when its worker-loss terminal carries the matching requestId', async () => {
    ui.authed = true;
    const onSwitchMode = async () => ({ ok: true, status: 'future_only' as const, mode: 'auto', requestId: 'req-wl' });

    await act(async () => {
      renderer = TestRenderer.create(createElement(QoderRuntimeModeControl, {
        row: { ...baseQoderRow, runtimeMode: 'default' },
        authed: true,
        onSwitchMode,
      }));
    });
    await act(async () => {
      await renderer!.root.findByType('select').props.onChange({ target: { value: 'auto' } });
    });
    expect(renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' }).props['data-qoder-mode-pending']).toBe('auto');

    // Fixed backend worker-exit synthesis now includes the closure requestId.
    await act(async () => {
      renderer!.update(createElement(QoderRuntimeModeControl, {
        row: {
          ...baseQoderRow,
          runtimeMode: 'default',
          qoderModeTerminal: { requestId: 'req-wl', status: 'error', deferredFinal: true },
        },
        authed: true,
        onSwitchMode,
      }));
    });

    expect(renderer!.root.findByProps({ 'data-qoder-mode-switcher': '' }).props['data-qoder-mode-pending']).toBeUndefined();
    expect(renderer!.root.findByProps({ 'data-qoder-mode-feedback': 'error' })).toBeTruthy();
    expect(renderer!.root.findByType('select').props.value).toBe('default');
  });
});
