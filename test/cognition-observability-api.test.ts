import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import type { InstalledPluginRecord, PluginRegistryFile } from '../src/core/plugins/types.js';
import { decideDashboardAuth, decideWorkbenchH5Auth } from '../src/dashboard/auth.js';
import { handleCognitionObservabilityApi } from '../src/dashboard/cognition-observability-api.js';

function makeReq(method: string, path: string, headers: Record<string, string> = {}): {
  req: IncomingMessage;
  url: URL;
} {
  return {
    req: { method, url: path, headers } as unknown as IncomingMessage,
    url: new URL(path, 'http://127.0.0.1:3456'),
  };
}

function makeRes() {
  let status = 0;
  let body = '';
  const headers: Record<string, string> = {};
  const res = {
    setHeader(k: string, v: string) { headers[k.toLowerCase()] = String(v); },
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code;
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v);
      }
      return res;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
      return res;
    },
  } as unknown as ServerResponse;
  const jsonRes = (_r: ServerResponse, code: number, payload: unknown) => {
    status = code;
    headers['content-type'] = 'application/json; charset=utf-8';
    body = JSON.stringify(payload);
  };
  return {
    res,
    jsonRes,
    read: () => ({
      status,
      headers,
      body,
      json: body && headers['content-type']?.includes('application/json') ? JSON.parse(body) : undefined,
    }),
  };
}

function makePluginRecord(
  id: string,
  opts: {
    displayName?: string;
    endpoint?: string;
    withService?: boolean;
    rawTelemetry?: unknown;
  } = {},
): InstalledPluginRecord {
  const withService = opts.withService ?? true;
  return {
    id,
    packageName: `botmux-plugin-${id}`,
    version: '1.0.0',
    source: { type: 'local', spec: `/tmp/${id}` },
    manifest: {
      schemaVersion: 1,
      id,
      ...(opts.displayName ? { displayName: opts.displayName } : {}),
      ...(withService ? { service: { mode: 'auto' } } : {}),
    },
    contributions: {
      ...(withService ? { service: { entry: 'service/index.js', mode: 'auto' } } : {}),
      cognitionTelemetry: (opts.rawTelemetry ?? {
        schemaVersion: 1,
        endpoint: opts.endpoint ?? '/internal/cognition/health',
      }) as InstalledPluginRecord['contributions'] extends { cognitionTelemetry?: infer T } ? T : never,
    },
    installedAt: '2026-12-17T00:00:00Z',
    updatedAt: '2026-12-17T00:00:00Z',
  };
}

function makeHealthyPayload(trustLevel: 'L0' | 'L1' | 'L2' | 'L3' = 'L2') {
  return {
    schemaVersion: 1,
    observedAt: 1_734_400_123_000,
    trustLevel,
    openLoops: {
      totalActive: 3,
      byStatus: { watching: 1, nudged: 1, waiting_human: 1, escalated: 0 },
      overdueCount: 1,
      topItems: [
        {
          loopId: 'loop-alpha',
          kind: 'commitment',
          title: 'Ship telemetry panel',
          status: 'waiting_human',
          dueAt: '2026-12-18T10:00:00Z',
        },
      ],
    },
    wikiHealth: {
      lintStatus: 'pass',
      lintErrorCount: 0,
      indexLines: 120,
      indexBytes: 8192,
      pendingInboxNotes: 2,
      revision: 'deadbee',
    },
    shadowMetrics: {
      windowDays: 7,
      precisionRate: 0.91,
      quietDayFalseNudges: 0,
      dailyBudgetUsed: 1,
      dailyBudgetLimit: 5,
    },
    presence: {
      mode: 'focus',
      deferringNudges: true,
      deferredCount: 2,
    },
    observationStream: {
      eventsIngested: 64,
      eventsDeduplicated: 6,
      droppedReported: 0,
    },
  };
}

async function listenLoopback(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('expected TCP port');
  return {
    server,
    port: addr.port,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

describe('cognition observability read-only HTTP API', () => {
  it('keeps /api/cognition/overview private under publicReadOnly and enforces method, auth, and no-store headers', async () => {
    const decision = decideDashboardAuth({
      method: 'GET',
      pathname: '/api/cognition/overview',
      hasTokenParam: false,
      presentedToken: undefined,
      activeToken: 'secret-token',
      publicReadOnly: true,
    });
    expect(decision.kind).toBe('deny401');
    expect(decideWorkbenchH5Auth({ method: 'GET', pathname: '/api/cognition/overview' }).kind).toBe('deny401');

    // Unrelated route returns false.
    const rOther = makeRes();
    const other = makeReq('GET', '/api/other');
    expect(await handleCognitionObservabilityApi(other.req, rOther.res, other.url, {
      isAuthorized: () => true,
      jsonRes: rOther.jsonRes,
    })).toBe(false);

    // Non-GET returns 405 with Cache-Control: no-store.
    const rPost = makeRes();
    const post = makeReq('POST', '/api/cognition/overview');
    expect(await handleCognitionObservabilityApi(post.req, rPost.res, post.url, {
      isAuthorized: () => true,
      jsonRes: rPost.jsonRes,
    })).toBe(true);
    expect(rPost.read().status).toBe(405);
    expect(rPost.read().headers['cache-control']).toBe('no-store');
    expect(rPost.read().json).toEqual({ ok: false, error: 'method_not_allowed' });

    // Unauthorized returns 403 with Cache-Control: no-store.
    const rUnauth = makeRes();
    const unauth = makeReq('GET', '/api/cognition/overview');
    expect(await handleCognitionObservabilityApi(unauth.req, rUnauth.res, unauth.url, {
      isAuthorized: () => false,
      jsonRes: rUnauth.jsonRes,
    })).toBe(true);
    expect(rUnauth.read().status).toBe(403);
    expect(rUnauth.read().headers['cache-control']).toBe('no-store');
    expect(rUnauth.read().json).toEqual({ ok: false, error: 'cognition_observability_auth_required' });
  });

  it('returns fast empty snapshot when no installed plugin declares cognitionTelemetry', async () => {
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'plain-plugin': {
          id: 'plain-plugin',
          packageName: 'botmux-plugin-plain-plugin',
          version: '1.0.0',
          source: { type: 'local', spec: '/tmp/plain' },
          manifest: { schemaVersion: 1, id: 'plain-plugin' },
          installedAt: '2026-12-17T00:00:00Z',
          updatedAt: '2026-12-17T00:00:00Z',
        },
      },
    };
    let resolveCalled = 0;
    const r = makeRes();
    const req = makeReq('GET', '/api/cognition/overview');
    await handleCognitionObservabilityApi(req.req, r.res, req.url, {
      isAuthorized: () => true,
      readRegistry: () => registry,
      resolveTarget: () => {
        resolveCalled += 1;
        return { ok: false, status: 503, error: 'plugin_service_unavailable' };
      },
      now: () => 55_000,
      jsonRes: r.jsonRes,
    });
    expect(r.read().status).toBe(200);
    expect(r.read().headers['cache-control']).toBe('no-store');
    expect(r.read().json).toEqual({
      ok: true,
      observedAt: 55_000,
      plugins: [],
      degradedPlugins: [],
    });
    expect(resolveCalled).toBe(0);
  });

  it('fetches healthy loopback plugins with Bearer token and degrades failing/malicious plugins with fixed codes', async () => {
    const expectedToken = 'C'.repeat(43);
    const observedAuthHeaders: string[] = [];
    const unexpectedPaths: string[] = [];
    let hungSocketTimer: ReturnType<typeof setTimeout> | undefined;

    const srv = await listenLoopback((req, res) => {
      if (req.url === '/ok-a') {
        observedAuthHeaders.push(String(req.headers.authorization ?? ''));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(makeHealthyPayload('L2')));
        return;
      }
      if (req.url === '/ok-b') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(makeHealthyPayload('L0')));
        return;
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://127.0.0.1:9/evil' });
        res.end();
        return;
      }
      if (req.url === '/err500') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`SECRET_STACK_TRACE ${expectedToken}`);
        return;
      }
      if (req.url === '/bad-json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{not-json');
        return;
      }
      if (req.url === '/bad-schema') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...makeHealthyPayload(), schemaVersion: 99 }));
        return;
      }
      if (req.url === '/bad-snapshot') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...makeHealthyPayload(), trustLevel: 'L99' }));
        return;
      }
      if (req.url === '/oversized-stream') {
        res.writeHead(200, { 'content-type': 'application/json' });
        // Chunked stream exceeding 256 KiB without Content-Length header.
        const chunk = 'a'.repeat(32 * 1024);
        for (let i = 0; i < 10; i += 1) res.write(chunk);
        res.end();
        return;
      }
      if (req.url === '/timeout') {
        hungSocketTimer = setTimeout(() => {
          if (!res.writableEnded) res.end('{}');
        }, 2_000);
        hungSocketTimer.unref?.();
        return;
      }
      unexpectedPaths.push(String(req.url));
      res.writeHead(404);
      res.end();
    });

    try {
      const registry: PluginRegistryFile = {
        schemaVersion: 1,
        plugins: {
          'z-ok': makePluginRecord('z-ok', { displayName: 'Zeta Brain', endpoint: '/ok-b' }),
          'a-ok': makePluginRecord('a-ok', { displayName: 'Alpha Brain', endpoint: '/ok-a' }),
          'p-offline': makePluginRecord('p-offline', { endpoint: '/ok-a' }),
          'p-no-token': makePluginRecord('p-no-token', { endpoint: '/ok-a' }),
          'p-tampered': makePluginRecord('p-tampered', {
            rawTelemetry: { schemaVersion: 1, endpoint: '/../../etc/passwd' },
          }),
          'p-redirect': makePluginRecord('p-redirect', { endpoint: '/redirect' }),
          'p-500': makePluginRecord('p-500', { endpoint: '/err500' }),
          'p-bad-json': makePluginRecord('p-bad-json', { endpoint: '/bad-json' }),
          'p-bad-schema': makePluginRecord('p-bad-schema', { endpoint: '/bad-schema' }),
          'p-bad-snap': makePluginRecord('p-bad-snap', { endpoint: '/bad-snapshot' }),
          'p-oversized': makePluginRecord('p-oversized', { endpoint: '/oversized-stream' }),
          'p-timeout': makePluginRecord('p-timeout', { endpoint: '/timeout' }),
        },
      };

      const r = makeRes();
      const req = makeReq('GET', '/api/cognition/overview');
      await handleCognitionObservabilityApi(req.req, r.res, req.url, {
        isAuthorized: () => true,
        readRegistry: () => registry,
        resolveTarget: (pluginId) => {
          if (pluginId === 'p-offline') {
            return { ok: false, status: 503, error: 'plugin_service_unavailable' };
          }
          if (pluginId === 'p-no-token') {
            return { ok: false, status: 503, error: 'plugin_service_token_unavailable' };
          }
          return {
            ok: true,
            host: '127.0.0.1',
            port: srv.port,
            token: expectedToken,
            pid: process.pid,
            processStart: 'boot-1',
          };
        },
        timeoutMs: 120,
        now: () => 99_000,
        jsonRes: r.jsonRes,
      });

      const out = r.read();
      expect(out.status).toBe(200);
      expect(out.headers['cache-control']).toBe('no-store');
      expect(observedAuthHeaders).toEqual([`Bearer ${expectedToken}`]);
      expect(unexpectedPaths).toEqual([]);

      // Healthy plugins sorted deterministically by pluginId.
      expect(out.json.plugins.map((p: { pluginId: string }) => p.pluginId)).toEqual(['a-ok', 'z-ok']);
      expect(out.json.plugins[0]).toMatchObject({
        pluginId: 'a-ok',
        displayName: 'Alpha Brain',
        health: {
          trustLevel: 'L2',
          openLoops: { totalActive: 3, overdueCount: 1 },
          wikiHealth: { lintStatus: 'pass', revision: 'deadbee' },
          shadowMetrics: { precisionRate: 0.91, dailyBudgetUsed: 1, dailyBudgetLimit: 5 },
          presence: { mode: 'focus', deferringNudges: true, deferredCount: 2 },
          observationStream: { eventsIngested: 64, eventsDeduplicated: 6, droppedReported: 0 },
        },
      });

      // Every degraded plugin carries a fixed safe error code in deterministic order.
      expect(out.json.degradedPlugins).toEqual([
        { pluginId: 'p-500', error: 'cognition_telemetry_http_status:500' },
        { pluginId: 'p-bad-json', error: 'invalid_cognition_telemetry_json' },
        { pluginId: 'p-bad-schema', error: 'invalid_cognition_telemetry_schema' },
        { pluginId: 'p-bad-snap', error: 'invalid_cognition_telemetry_snapshot' },
        { pluginId: 'p-no-token', error: 'cognition_telemetry_token_unavailable' },
        { pluginId: 'p-offline', error: 'cognition_telemetry_service_unavailable' },
        { pluginId: 'p-oversized', error: 'cognition_telemetry_response_too_large' },
        { pluginId: 'p-redirect', error: 'cognition_telemetry_redirect:302' },
        { pluginId: 'p-tampered', error: 'invalid_cognition_telemetry_contribution' },
        { pluginId: 'p-timeout', error: 'cognition_telemetry_timeout' },
      ]);

      // Neither bearer token nor raw upstream error text ever appears in response body.
      expect(out.body).not.toContain(expectedToken);
      expect(out.body).not.toContain('SECRET_STACK_TRACE');
    } finally {
      if (hungSocketTimer) clearTimeout(hungSocketTimer);
      await srv.close();
    }
  });

  it('enforces bounded concurrency (<= 4) across installed cognition plugins', async () => {
    const plugins: Record<string, InstalledPluginRecord> = {};
    for (let i = 0; i < 8; i += 1) {
      const id = `plug-${i}`;
      plugins[id] = makePluginRecord(id, { endpoint: `/p/${i}` });
    }

    let inFlight = 0;
    let peakInFlight = 0;
    let completed = 0;
    const r = makeRes();
    const req = makeReq('GET', '/api/cognition/overview');

    await handleCognitionObservabilityApi(req.req, r.res, req.url, {
      isAuthorized: () => true,
      readRegistry: () => ({ schemaVersion: 1, plugins }),
      resolveTarget: () => ({
        ok: true,
        host: '127.0.0.1',
        port: 49999,
        token: 'K'.repeat(43),
        pid: process.pid,
        processStart: 'boot-c',
      }),
      request: async () => {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, 25));
        inFlight -= 1;
        completed += 1;
        return new Response(JSON.stringify(makeHealthyPayload('L1')), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
      jsonRes: r.jsonRes,
    });

    expect(completed).toBe(8);
    expect(peakInFlight).toBeLessThanOrEqual(4);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(r.read().status).toBe(200);
    expect(r.read().json.plugins).toHaveLength(8);
  });

  it('cancels in-flight plugin fetches on client disconnect and skips already-closed requests', async () => {
    let enteredFirst = false;
    let markEntered!: () => void;
    const firstEntered = new Promise<void>(resolve => { markEntered = resolve; });
    let abortObserved = false;
    let fetchCalls = 0;
    let markDone!: () => void;
    const handlerDone = new Promise<void>(resolve => { markDone = resolve; });

    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'p-1': makePluginRecord('p-1', { endpoint: '/slow' }),
        'p-2': makePluginRecord('p-2', { endpoint: '/slow' }),
      },
    };

    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handleCognitionObservabilityApi(req, res, url, {
        isAuthorized: () => true,
        readRegistry: () => registry,
        resolveTarget: () => ({
          ok: true,
          host: '127.0.0.1',
          port: 49998,
          token: 'A'.repeat(43),
          pid: process.pid,
          processStart: 'boot-abort',
        }),
        maxConcurrency: 1,
        timeoutMs: 5_000,
        request: async (_url, init) => {
          fetchCalls += 1;
          if (!enteredFirst) {
            enteredFirst = true;
            markEntered();
          }
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => {
              abortObserved = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            };
            if (init.signal?.aborted) {
              onAbort();
              return;
            }
            init.signal?.addEventListener('abort', onAbort, { once: true });
          });
        },
        jsonRes: (r, status, body) => {
          r.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
          r.end(JSON.stringify(body));
        },
      });
      markDone();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('expected TCP port');

    try {
      const ac = new AbortController();
      const pending = fetch(`http://127.0.0.1:${addr.port}/api/cognition/overview`, {
        signal: ac.signal,
      }).catch(() => undefined);
      await firstEntered;
      expect(fetchCalls).toBe(1);
      ac.abort();
      await pending;

      const settled = await Promise.race([
        handlerDone.then(() => 'done' as const),
        new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 1_500)),
      ]);
      expect(settled).toBe('done');
      expect(abortObserved).toBe(true);
      expect(fetchCalls).toBe(1);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }

    // Pre-aborted request must never touch registry or fetch.
    let registryCalls = 0;
    const closedReq = {
      method: 'GET',
      url: '/api/cognition/overview',
      headers: {},
      aborted: true,
      on() { return closedReq; },
      off() { return closedReq; },
      removeListener() { return closedReq; },
    } as unknown as IncomingMessage;
    const closedRes = {
      setHeader() {},
      on() { return closedRes; },
      off() { return closedRes; },
      removeListener() { return closedRes; },
      destroyed: true,
      writableEnded: false,
      writeHead() { return closedRes; },
      end() { return closedRes; },
    } as unknown as ServerResponse;
    let jsonCalls = 0;
    const handled = await handleCognitionObservabilityApi(
      closedReq,
      closedRes,
      new URL('/api/cognition/overview', 'http://127.0.0.1'),
      {
        isAuthorized: () => true,
        readRegistry: () => { registryCalls += 1; return registry; },
        jsonRes: () => { jsonCalls += 1; },
      },
    );
    expect(handled).toBe(true);
    expect(registryCalls).toBe(0);
    expect(jsonCalls).toBe(0);
  });

  it('degrades a plugin if its verified target identity changes mid-flight', async () => {
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'restarting-plugin': makePluginRecord('restarting-plugin', { endpoint: '/health' }),
      },
    };
    let resolveCount = 0;
    const r = makeRes();
    const req = makeReq('GET', '/api/cognition/overview');

    await handleCognitionObservabilityApi(req.req, r.res, req.url, {
      isAuthorized: () => true,
      readRegistry: () => registry,
      resolveTarget: () => {
        resolveCount += 1;
        return {
          ok: true,
          host: '127.0.0.1',
          port: 49997,
          token: 'R'.repeat(43),
          pid: resolveCount === 1 ? 1001 : 1002,
          processStart: resolveCount === 1 ? 'boot-old' : 'boot-new',
        };
      },
      request: async () => new Response(JSON.stringify(makeHealthyPayload('L1')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      jsonRes: r.jsonRes,
    });

    expect(r.read().status).toBe(200);
    expect(r.read().json.plugins).toEqual([]);
    expect(r.read().json.degradedPlugins).toEqual([
      { pluginId: 'restarting-plugin', error: 'cognition_telemetry_service_unavailable' },
    ]);
  });

  it('degrades only the plugin whose target resolver throws and still returns the aggregate', async () => {
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'throwing-plugin': makePluginRecord('throwing-plugin', { endpoint: '/health' }),
        'unavailable-plugin': makePluginRecord('unavailable-plugin', { endpoint: '/health' }),
      },
    };
    const r = makeRes();
    const req = makeReq('GET', '/api/cognition/overview');

    await expect(handleCognitionObservabilityApi(req.req, r.res, req.url, {
      isAuthorized: () => true,
      readRegistry: () => registry,
      resolveTarget: (pluginId: string) => {
        if (pluginId === 'throwing-plugin') throw new Error('resolver exploded');
        return { ok: false, status: 503, error: 'plugin_service_unavailable' };
      },
      jsonRes: r.jsonRes,
    })).resolves.toBe(true);

    expect(r.read().status).toBe(200);
    expect(r.read().json.plugins).toEqual([]);
    expect(r.read().json.degradedPlugins).toEqual([
      { pluginId: 'throwing-plugin', error: 'cognition_telemetry_service_unavailable' },
      { pluginId: 'unavailable-plugin', error: 'cognition_telemetry_service_unavailable' },
    ]);
  });

  it('strips displayName containing callback secrets, C0/C1 control sequences, C1-obfuscated secrets, or lone surrogates', async () => {
    const registry: PluginRegistryFile = {
      schemaVersion: 1,
      plugins: {
        'p-token-url': makePluginRecord('p-token-url', {
          displayName: 'Brain http://127.0.0.1:9999/?token=DISPLAY_SECRET_1',
        }),
        'p-oauth-url': makePluginRecord('p-oauth-url', {
          displayName: 'http://127.0.0.1:9768/oauth/callback?code=DISPLAY_SECRET_2',
        }),
        'p-c1-ansi': makePluginRecord('p-c1-ansi', {
          displayName: 'Alpha\u009b31mBrain',
        }),
        'p-c1-obfuscated': makePluginRecord('p-c1-obfuscated', {
          displayName: 'http://127.0.0.1:9768/oauth/callback?c\u0085ode=DISPLAY_SECRET_3',
        }),
        'p-c0-ctrl': makePluginRecord('p-c0-ctrl', {
          displayName: 'Alpha\u0007Brain',
        }),
        'p-lone-surrogate': makePluginRecord('p-lone-surrogate', {
          displayName: 'Alpha \uD800 Brain',
        }),
        'p-degraded-secret': makePluginRecord('p-degraded-secret', {
          displayName: 'http://127.0.0.1:9999/?viewToken=DEGRADED_DISPLAY_SECRET',
        }),
        'p-clean': makePluginRecord('p-clean', {
          displayName: 'Clean 🚀 Brain',
        }),
      },
    };

    const r = makeRes();
    const req = makeReq('GET', '/api/cognition/overview');
    await handleCognitionObservabilityApi(req.req, r.res, req.url, {
      isAuthorized: () => true,
      readRegistry: () => registry,
      resolveTarget: (pluginId) => {
        if (pluginId === 'p-degraded-secret') {
          return { ok: false, status: 503, error: 'plugin_service_unavailable' };
        }
        return {
          ok: true,
          host: '127.0.0.1',
          port: 49996,
          token: 'D'.repeat(43),
          pid: process.pid,
          processStart: 'boot-disp',
        };
      },
      request: async () => new Response(JSON.stringify(makeHealthyPayload('L1')), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
      jsonRes: r.jsonRes,
    });

    const out = r.read();
    expect(out.status).toBe(200);
    const byId = new Map<string, { displayName?: string }>(
      out.json.plugins.map((entry: { pluginId: string; displayName?: string }) => [entry.pluginId, entry]),
    );
    for (const unsafeId of [
      'p-token-url',
      'p-oauth-url',
      'p-c1-ansi',
      'p-c1-obfuscated',
      'p-c0-ctrl',
      'p-lone-surrogate',
    ]) {
      expect(byId.get(unsafeId)?.displayName).toBeUndefined();
    }
    expect(byId.get('p-clean')?.displayName).toBe('Clean 🚀 Brain');
    expect(out.json.degradedPlugins).toEqual([
      { pluginId: 'p-degraded-secret', error: 'cognition_telemetry_service_unavailable' },
    ]);
    expect(out.body).not.toContain('DISPLAY_SECRET');
    expect(out.body).not.toContain('DEGRADED_DISPLAY_SECRET');
    expect(out.body).not.toContain('\u009b');
  });
});
