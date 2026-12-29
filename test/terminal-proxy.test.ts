// test/terminal-proxy.test.ts
import { describe, it, expect, afterEach } from 'vitest';
import { createServer, request as httpRequest, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { parseTarget, startTerminalProxy, type TerminalProxyHandle } from '../src/core/terminal-proxy.js';

let proxy: TerminalProxyHandle | null = null;
let upstream: Server | null = null;
let upstreamWss: WebSocketServer | null = null;

afterEach(async () => {
  if (proxy) await proxy.close();
  proxy = null;
  if (upstreamWss) upstreamWss.close();
  upstreamWss = null;
  if (upstream) await new Promise<void>(r => upstream!.close(() => r()));
  upstream = null;
});

/** Spin up a fake worker: HTTP echoes the path it received; WS echoes messages + reports path. */
async function startFakeWorker(): Promise<number> {
  upstream = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`worker-saw:${req.url}`);
  });
  upstreamWss = new WebSocketServer({ server: upstream });
  upstreamWss.on('connection', (ws, req) => {
    ws.send(`hello-path:${req.url}`);
    ws.on('message', (data) => ws.send(`echo:${data.toString()}`));
  });
  await new Promise<void>(r => upstream!.listen(0, '127.0.0.1', () => r()));
  return (upstream!.address() as { port: number }).port;
}

describe('parseTarget', () => {
  it('extracts sessionId and defaults rest to /', () => {
    expect(parseTarget('/s/abc')).toEqual({ sessionId: 'abc', rest: '/' });
  });
  it('handles trailing slash', () => {
    expect(parseTarget('/s/abc/')).toEqual({ sessionId: 'abc', rest: '/' });
  });
  it('preserves query when no path segment', () => {
    expect(parseTarget('/s/abc?token=x')).toEqual({ sessionId: 'abc', rest: '/?token=x' });
  });
  it('preserves trailing-slash + query', () => {
    expect(parseTarget('/s/abc/?token=x')).toEqual({ sessionId: 'abc', rest: '/?token=x' });
  });
  it('preserves sub-path', () => {
    expect(parseTarget('/s/abc/sub/path')).toEqual({ sessionId: 'abc', rest: '/sub/path' });
  });
  it('returns null for non-/s/ paths', () => {
    expect(parseTarget('/')).toBeNull();
    expect(parseTarget('/api/sessions')).toBeNull();
    expect(parseTarget('/s/')).toBeNull();
  });
  it('normalizes a leading fragment to a rooted path', () => {
    expect(parseTarget('/s/abc#frag')).toEqual({ sessionId: 'abc', rest: '/#frag' });
  });
});

describe('terminal proxy — HTTP', () => {
  it('strips /s/{id} prefix and forwards to the resolved worker port', async () => {
    const workerPort = await startFakeWorker();
    proxy = await startTerminalProxy({ port: 0, host: '127.0.0.1', resolvePort: () => workerPort });

    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/sess1/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('worker-saw:/');
  });

  it('preserves the token query string through the proxy', async () => {
    const workerPort = await startFakeWorker();
    proxy = await startTerminalProxy({ port: 0, host: '127.0.0.1', resolvePort: () => workerPort });

    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/sess1?token=secret`);
    expect(await res.text()).toBe('worker-saw:/?token=secret');
  });

  it('preserves the independent read-only view capability through the proxy', async () => {
    const workerPort = await startFakeWorker();
    proxy = await startTerminalProxy({ port: 0, host: '127.0.0.1', resolvePort: () => workerPort });

    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/sess1?viewToken=view-cap`);
    expect(await res.text()).toBe('worker-saw:/?viewToken=view-cap');
  });

  it('routes by sessionId via resolvePort', async () => {
    const workerPort = await startFakeWorker();
    const seen: string[] = [];
    proxy = await startTerminalProxy({
      port: 0,
      host: '127.0.0.1',
      resolvePort: (sid) => { seen.push(sid); return sid === 'known' ? workerPort : undefined; },
    });

    const ok = await fetch(`http://127.0.0.1:${proxy.port}/s/known/`);
    expect(ok.status).toBe(200);
    const bad = await fetch(`http://127.0.0.1:${proxy.port}/s/missing/`);
    expect(bad.status).toBe(502);
    expect(seen).toContain('known');
    expect(seen).toContain('missing');
  });

  it('returns 404 for non-session paths', async () => {
    proxy = await startTerminalProxy({ port: 0, host: '127.0.0.1', resolvePort: () => undefined });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/favicon.ico`);
    expect(res.status).toBe(404);
  });

  it('auto-increments to the next free port when the preferred port is taken', async () => {
    const blocker = createServer();
    await new Promise<void>(r => blocker.listen(0, '127.0.0.1', () => r()));
    const taken = (blocker.address() as { port: number }).port;
    try {
      const workerPort = await startFakeWorker();
      proxy = await startTerminalProxy({ port: taken, host: '127.0.0.1', resolvePort: () => workerPort });
      expect(proxy.port).toBeGreaterThan(taken);
      const res = await fetch(`http://127.0.0.1:${proxy.port}/s/sess1/`);
      expect(res.status).toBe(200);
    } finally {
      await new Promise<void>(r => blocker.close(() => r()));
    }
  });

  it('rejects when probing is disabled and the port is taken (maxProbe: 0)', async () => {
    const blocker = createServer();
    await new Promise<void>(r => blocker.listen(0, '127.0.0.1', () => r()));
    const taken = (blocker.address() as { port: number }).port;
    try {
      await expect(
        startTerminalProxy({ port: taken, host: '127.0.0.1', maxProbe: 0, resolvePort: () => undefined }),
      ).rejects.toThrow();
    } finally {
      await new Promise<void>(r => blocker.close(() => r()));
    }
  });
});

describe('terminal proxy — HTTP keep-alive misroute guard', () => {
  it('forces Connection: close so a keep-alive socket cannot be reused for a second (mis-routed) request', async () => {
    // REGRESSION: the raw TCP router reads the header block, routes on the request
    // line, then splices the socket to ONE worker. Under HTTP keep-alive a browser
    // reuses a single connection for its next request — which may target a
    // DIFFERENT session. If the splice stayed open, that second request would ride
    // to the FIRST session's worker (open A → 200, then open B on the same socket
    // → served by A → 403). The fix forces `Connection: close` on plain HTTP so
    // each connection serves exactly one request→response and the client must open
    // a fresh (correctly-routed) connection for the next request.
    const workerA = await startFakeWorker(); // module-level `upstream`, echoes worker-saw:{url}

    // A distinct worker B on its own port, so a misroute of sessB→workerA is
    // observable (workerA would echo the unstripped `/s/sessB/` path).
    const upstreamB = createServer((req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`B-saw:${req.url}`);
    });
    await new Promise<void>(r => upstreamB.listen(0, '127.0.0.1', () => r()));
    const workerB = (upstreamB.address() as { port: number }).port;

    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: (sid) => (sid === 'sessA' ? workerA : sid === 'sessB' ? workerB : undefined),
    });

    try {
      // ONE socket. Pipeline two keep-alive requests for two DIFFERENT sessions,
      // exactly as a browser reusing a connection would.
      const raw = await new Promise<string>((resolve, reject) => {
        const sock = connect(proxy!.port, '127.0.0.1', () => {
          sock.write(
            'GET /s/sessA/ HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n' +
            'GET /s/sessB/ HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n',
          );
        });
        let buf = '';
        sock.on('data', (d) => { buf += d.toString(); });
        sock.on('close', () => resolve(buf));
        sock.on('error', reject);
        setTimeout(() => resolve(buf), 2500);
      });

      // Exactly ONE response, from worker A with the `/s/sessA` prefix stripped.
      expect(raw).toContain('worker-saw:/');
      // The forwarded request carried `Connection: close`, so the worker closed
      // after one response — the client can't reuse this socket for sessB.
      expect(raw.toLowerCase()).toContain('connection: close');
      // The pipelined sessB request must NOT have been served on this socket:
      // no worker B content, and crucially no SECOND `worker-saw` from A echoing
      // sessB's unstripped path (which is what the keep-alive splice bug did).
      expect(raw).not.toContain('B-saw');
      expect(raw).not.toContain('worker-saw:/s/sessB');
      expect(raw.match(/worker-saw:/g)?.length ?? 0).toBe(1);
    } finally {
      await new Promise<void>(r => upstreamB.close(() => r()));
    }
  });

  it('routes two separate connections (browser behavior post-close) to their own workers', async () => {
    // With Connection: close the browser opens a fresh connection per request.
    // Prove each fresh connection is routed independently to the right worker.
    const workerA = await startFakeWorker();
    const upstreamB = createServer((req: IncomingMessage, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`B-saw:${req.url}`);
    });
    await new Promise<void>(r => upstreamB.listen(0, '127.0.0.1', () => r()));
    const workerB = (upstreamB.address() as { port: number }).port;

    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: (sid) => (sid === 'sessA' ? workerA : sid === 'sessB' ? workerB : undefined),
    });
    try {
      const a = await fetch(`http://127.0.0.1:${proxy.port}/s/sessA/`);
      const b = await fetch(`http://127.0.0.1:${proxy.port}/s/sessB/`);
      expect(await a.text()).toBe('worker-saw:/'); // sessA → worker A, prefix stripped
      expect(await b.text()).toBe('B-saw:/');       // sessB → worker B, prefix stripped
    } finally {
      await new Promise<void>(r => upstreamB.close(() => r()));
    }
  });
});

describe('terminal proxy — WebSocket', () => {
  it('proxies a WS upgrade to the worker with prefix stripped + view capability preserved', async () => {
    const workerPort = await startFakeWorker();
    proxy = await startTerminalProxy({ port: 0, host: '127.0.0.1', resolvePort: () => workerPort });

    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/s/sess1/?viewToken=abc`);
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => ws.send('ping'));
      ws.on('message', (data) => {
        messages.push(data.toString());
        if (messages.length === 2) resolve();
      });
      ws.on('error', reject);
      setTimeout(() => reject(new Error('ws timeout')), 3000);
    });
    ws.close();

    expect(messages[0]).toBe('hello-path:/?viewToken=abc');
    expect(messages[1]).toBe('echo:ping');
  });

  it('streams many sequential WS frames (raw byte splice, no per-frame buffering)', async () => {
    // A live terminal pushes a continuous stream of frames. The pre-Bun-fix HTTP
    // proxy relied on http.request's 'upgrade' event; the raw TCP splice must
    // carry an unbounded frame stream verbatim in both directions. Send 50 pings
    // and require all 50 echoes back in order — a byte splice keeps them intact.
    const workerPort = await startFakeWorker();
    proxy = await startTerminalProxy({ port: 0, host: '127.0.0.1', resolvePort: () => workerPort });

    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/s/sess1/`);
    const echoes: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => { for (let i = 0; i < 50; i++) ws.send(`m${i}`); });
      ws.on('message', (data) => {
        const s = data.toString();
        if (s.startsWith('echo:')) { echoes.push(s); if (echoes.length === 50) resolve(); }
      });
      ws.on('error', reject);
      setTimeout(() => reject(new Error(`ws frame stream timeout: got ${echoes.length}/50`)), 4000);
    });
    ws.close();

    expect(echoes).toHaveLength(50);
    expect(echoes[0]).toBe('echo:m0');
    expect(echoes[49]).toBe('echo:m49');
  });

  it('relays a non-101 upstream response verbatim and closes when the worker rejects the upgrade', async () => {
    upstream = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    upstream.on('upgrade', (_req, sock) => {
      sock.write('HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\nContent-Length: 9\r\n\r\nrejected!');
      sock.end();
    });
    await new Promise<void>(r => upstream!.listen(0, '127.0.0.1', () => r()));
    const workerPort = (upstream!.address() as { port: number }).port;
    proxy = await startTerminalProxy({ port: 0, host: '127.0.0.1', resolvePort: () => workerPort });

    const raw = await new Promise<string>((resolve, reject) => {
      const sock = connect(proxy!.port, '127.0.0.1', () => {
        sock.write(
          'GET /s/sess1/ HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      let buf = '';
      sock.on('data', d => { buf += d.toString(); });
      sock.on('close', () => resolve(buf));
      sock.on('error', reject);
      setTimeout(() => resolve(buf), 2500);
    });

    // The raw TCP splice forwards the worker's response byte-for-byte (status,
    // headers, body) and the worker's own socket close delimits it — no proxy-
    // side reconstruction. The pre-raw-TCP HTTP proxy had to re-frame here
    // (force `connection: close`, drop `content-length`) because de-chunking
    // through `http.request` lost the original framing; a byte splice keeps the
    // upstream's real framing intact, so the client sees the genuine 400.
    expect(raw).toContain('400 Bad Request');
    expect(raw).toContain('rejected!');
    // Content-Length is now preserved verbatim (9 = 'rejected!'.length), and the
    // connection still ends because the upstream closed its socket.
    expect(raw.toLowerCase()).toContain('content-length: 9');
  });

  it('destroys the socket when the session is unknown', async () => {
    proxy = await startTerminalProxy({ port: 0, host: '127.0.0.1', resolvePort: () => undefined });
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/s/missing/`);
    await new Promise<void>((resolve) => {
      ws.on('error', () => resolve());
      ws.on('close', () => resolve());
      setTimeout(resolve, 2000);
    });
    expect(ws.readyState).not.toBe(WebSocket.OPEN);
  });
});

describe('terminal proxy — on-demand wake (ensureWorkerPort)', () => {
  it('wakes a worker via ensureWorkerPort when no live worker is registered', async () => {
    const workerPort = await startFakeWorker();
    let woke = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,                       // nothing live
      ensureWorkerPort: async (sid) => { woke++; return sid === 'sleeping' ? workerPort : undefined; },
    });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/sleeping/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('worker-saw:/');
    expect(woke).toBe(1);
  });

  it('does NOT call ensureWorkerPort when a live worker exists (fast path)', async () => {
    const workerPort = await startFakeWorker();
    let woke = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => workerPort,
      ensureWorkerPort: async () => { woke++; return undefined; },
    });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/sess1/`);
    expect(res.status).toBe(200);
    expect(woke).toBe(0);
  });

  it('returns 502 when neither a live worker nor a wake is possible', async () => {
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
    });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/gone/`);
    expect(res.status).toBe(502);
  });

  it('renders a localized static page while an authorized session is starting', async () => {
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      resolveSessionState: () => 'starting',
      resolveStatusPageLocale: () => 'en',
      authorizeStatusPage: (_sessionId, capability) => capability.viewToken === 'card-view',
    });
    const res = await fetch(
      `http://127.0.0.1:${proxy.port}/s/sleeping/?viewToken=card-view`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('retry-after')).toBeNull();
    const html = await res.text();
    expect(html).toContain('Terminal is starting');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('Refresh this page later or reopen the Web Terminal from the latest card.');
    expect(html).not.toContain('location.reload');
    expect(html).not.toContain('<button');
  });

  it('renders a terminal-closed page only for an authorized card capability', async () => {
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      resolveSessionState: () => 'closed',
      authorizeStatusPage: (_sessionId, capability) => capability.viewToken === 'card-view',
    });
    const closed = await fetch(
      `http://127.0.0.1:${proxy.port}/s/closed/?viewToken=card-view`,
    );
    expect(closed.status).toBe(200);
    expect(closed.headers.get('cache-control')).toBe('no-store');
    const closedHtml = await closed.text();
    expect(closedHtml).toContain('该会话已关闭');
    expect(closedHtml).not.toContain('<button');

    const stale = await fetch(
      `http://127.0.0.1:${proxy.port}/s/closed/?viewToken=stale`,
    );
    expect(stale.status).toBe(403);
    expect(await stale.text()).toContain('终端链接已失效');
  });

  it('renders a not-found page for an authorized missing-session result', async () => {
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      resolveSessionState: () => 'not-found',
      authorizeStatusPage: () => true,
    });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/missing/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await res.text()).toContain('找不到该会话');
  });

  it.each([
    ['starting', 503], ['unavailable', 503], ['closed', 410], ['not-found', 404],
  ] as const)('returns 200 for an authorized %s document but keeps its WS rejection', async (state, upgradeStatus) => {
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      resolveSessionState: () => state,
      resolveStatusPageLocale: () => 'en',
      authorizeStatusPage: () => true,
    });
    const page = `http://127.0.0.1:${proxy.port}/s/session/?viewToken=read`;
    for (const method of ['GET', 'HEAD'] as const) {
      const response = await fetch(page, { method });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expect(response.headers.get('cache-control')).toBe('no-store');
      if (method === 'GET') expect(await response.text()).toContain(`data-botmux-terminal-status="${state}"`);
      else expect(await response.text()).toBe('');
    }
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/s/session/?viewToken=read`);
    const status = await new Promise<number | undefined>(resolve => {
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('open', () => resolve(101));
      ws.on('error', () => resolve(undefined));
    });
    ws.terminate();
    expect(status).toBe(upgradeStatus);
  });

  it('collapses an ensureWorkerPort error to 502 (not a crash)', async () => {
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => { throw new Error('boom'); },
    });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/x/`);
    expect(res.status).toBe(502);
  });

  it('wakes a worker for a WS upgrade too', async () => {
    const workerPort = await startFakeWorker();
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => workerPort,
    });
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/s/sleeping/?token=abc`);
    const messages: string[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => ws.send('ping'));
      ws.on('message', (data) => { messages.push(data.toString()); if (messages.length === 2) resolve(); });
      ws.on('error', reject);
      setTimeout(() => reject(new Error('ws timeout')), 3000);
    });
    ws.close();
    expect(messages[0]).toBe('hello-path:/?token=abc');
    expect(messages[1]).toBe('echo:ping');
  });
});

describe('terminal proxy — authenticate before waking (#2004)', () => {
  it('hands authorizeWake the parsed capability and lower-cased headers, and wakes only on "wake"', async () => {
    const workerPort = await startFakeWorker();
    const seen: Array<{ sessionId: string; capability: unknown; headers: Record<string, unknown> }> = [];
    let woke = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => { woke++; return workerPort; },
      authorizeWake: (sessionId, request) => {
        seen.push({ sessionId, ...request });
        return 'wake';
      },
    });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/sleeping/?viewToken=v1&token=t1`, {
      headers: { Cookie: 'botmux_dashboard_token=abc', 'X-Botmux-Terminal-Wake': 'proof' },
    });
    expect(await res.text()).toBe('worker-saw:/?viewToken=v1&token=t1');
    expect(woke).toBe(1);
    expect(seen).toHaveLength(1);
    expect(seen[0].sessionId).toBe('sleeping');
    expect(seen[0].capability).toEqual({ viewToken: 'v1', token: 't1' });
    expect(seen[0].headers.cookie).toBe('botmux_dashboard_token=abc');
    expect(seen[0].headers['x-botmux-terminal-wake']).toBe('proof');
  });

  it('passes a repeated header as an array so no credential check can pick one copy', async () => {
    let headers: Record<string, unknown> = {};
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      authorizeWake: (_sessionId, request) => { headers = request.headers; return 'deny'; },
    });
    await new Promise<void>((resolve, reject) => {
      const sock = connect(proxy!.port, '127.0.0.1', () => {
        sock.write('GET /s/x/ HTTP/1.1\r\nHost: a\r\nX-Botmux-Terminal-Wake: one\r\nx-botmux-terminal-wake: two\r\n\r\n');
      });
      sock.on('data', () => {});
      sock.on('close', () => resolve());
      sock.on('error', reject);
    });
    expect(headers['x-botmux-terminal-wake']).toEqual(['one', 'two']);
  });

  it('does not wake on "deny" or "suspended", for HTTP and WS alike', async () => {
    let woke = 0;
    let decision: 'deny' | 'suspended' = 'deny';
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => { woke++; return 1; },
      resolveSessionState: () => 'starting',
      resolveStatusPageLocale: () => 'en',
      authorizeStatusPage: () => false,
      authorizeWake: () => decision,
    });
    const denied = await fetch(`http://127.0.0.1:${proxy.port}/s/s1/`, {
      headers: { 'accept-language': 'en' },
    });
    expect(denied.status).toBe(403);
    expect(await denied.text()).toContain('Terminal link expired');

    decision = 'suspended';
    const suspended = await fetch(`http://127.0.0.1:${proxy.port}/s/s1/?viewToken=card`);
    expect(suspended.status).toBe(200);
    expect(suspended.headers.get('cache-control')).toBe('no-store');
    const html = await suspended.text();
    expect(html).toContain('Session suspended');
    expect(html).toContain('<html lang="en">');

    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/s/s1/?viewToken=card`);
    const status = await new Promise<number | undefined>((resolve) => {
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('open', () => resolve(101));
      ws.on('error', () => resolve(undefined));
    });
    ws.terminate();
    expect(status).toBe(503);
    expect(woke).toBe(0);
  });

  it('fails closed (no wake) when authorizeWake throws', async () => {
    let woke = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => { woke++; return 1; },
      authorizeWake: () => { throw new Error('secret unreadable'); },
    });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/s1/?token=t`);
    expect(res.status).toBe(502);
    expect(woke).toBe(0);
  });

  it('never consults authorizeWake while a live worker is registered', async () => {
    const workerPort = await startFakeWorker();
    let asked = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => workerPort,
      ensureWorkerPort: async () => undefined,
      authorizeWake: () => { asked++; return 'deny'; },
    });
    const res = await fetch(`http://127.0.0.1:${proxy.port}/s/live/`);
    expect(res.status).toBe(200);
    expect(asked).toBe(0);
  });
});

describe('terminal proxy — suspended reason and recovery', () => {
  it('renders authorized detail on page navigation while keeping WS upgrades strict', async () => {
    let detailReads = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      resolveSessionState: () => 'starting',
      resolveStatusPageLocale: () => 'en',
      authorizeWake: (_sessionId, request) => request.intent === 'page' ? 'wake-form' : 'suspended',
      resolveSuspendedStatus: () => {
        detailReads++;
        return { reason: 'live_worker_cap', maxLiveWorkers: 4, recovery: 'recoverable' };
      },
    });
    const path = `/s/s1/?token=write`;
    const page = await fetch(`http://127.0.0.1:${proxy.port}${path}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('data-suspend-reason="known"');
    expect(detailReads).toBe(1);
    const head = await fetch(`http://127.0.0.1:${proxy.port}${path}`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
    expect(detailReads).toBe(2);

    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}${path}`);
    const status = await new Promise<number | undefined>(resolve => {
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('open', () => resolve(101));
      ws.on('error', () => resolve(undefined));
    });
    ws.terminate();
    expect(status).toBe(503);
    // A background reconnect does not need (and must not receive) host detail.
    expect(detailReads).toBe(2);
  });

  it('does not resolve suspend detail for an unauthorized page', async () => {
    let detailReads = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      resolveSessionState: sessionId => sessionId === 'missing' ? 'not-found' : 'starting',
      authorizeWake: () => 'deny',
      resolveSuspendedStatus: () => { detailReads++; return { reason: 'host_pressure' }; },
    });
    const response = await fetch(`http://127.0.0.1:${proxy.port}/s/private/`);
    expect(response.status).toBe(403);
    const body = await response.text();
    expect(body).not.toContain('<section class="suspend-reason"');
    const missing = await fetch(`http://127.0.0.1:${proxy.port}/s/missing/`);
    expect(missing.status).toBe(403);
    expect(await missing.text()).toBe(body);
    expect(detailReads).toBe(0);
  });

  it('shows read-only guidance when recovery is possible, and a missing-directory page without a form', async () => {
    let recovery: 'recoverable' | 'missing-working-dir' = 'recoverable';
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      resolveSessionState: () => 'starting',
      authorizeWake: () => 'suspended',
      resolveSuspendedStatus: () => ({ reason: 'idle_timeout', recovery }),
    });
    const page = `http://127.0.0.1:${proxy.port}/s/s1/?viewToken=read`;
    const readOnly = await fetch(page);
    expect(readOnly.status).toBe(200);
    expect(await readOnly.text()).toContain('data-access="read-only"');

    recovery = 'missing-working-dir';
    const missing = await fetch(page);
    expect(missing.status).toBe(200);
    const html = await missing.text();
    expect(html).toContain('data-recovery="missing-working-dir"');
    expect(html).not.toContain('<form');
    expect(html).not.toContain('data-access="read-only"');
  });

  it('rechecks before an explicit wake and does not fork when the directory is already gone', async () => {
    let wakes = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => { wakes++; return undefined; },
      resolveSessionState: () => 'starting',
      authorizeWake: () => 'wake',
      resolveSuspendedStatus: () => ({ reason: 'idle_ttl', recovery: 'missing-working-dir' }),
    });
    const response = await fetch(`http://127.0.0.1:${proxy.port}/s/s1/?token=write`, {
      method: 'POST', redirect: 'manual',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('data-recovery="missing-working-dir"');
    expect(response.headers.get('location')).toBeNull();
    expect(wakes).toBe(0);
  });

  it('rechecks after a failed asynchronous start to catch deletion during the click', async () => {
    let recovery: 'recoverable' | 'missing-working-dir' = 'recoverable';
    let wakes = 0;
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => {
        wakes++;
        recovery = 'missing-working-dir';
        return undefined;
      },
      resolveSessionState: () => 'starting',
      authorizeWake: () => 'wake',
      resolveSuspendedStatus: () => ({ reason: 'idle_ttl', recovery }),
    });
    const response = await fetch(`http://127.0.0.1:${proxy.port}/s/s1/?token=write`, {
      method: 'POST', redirect: 'manual',
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('data-recovery="missing-working-dir"');
    expect(html).not.toContain('<form');
    expect(wakes).toBe(1);
  });

  it.each(['/xterm.js', '/api/state', '/api/'] as const)(
    'keeps the strict error status for non-document GET %s',
    async (path) => {
      proxy = await startTerminalProxy({
        port: 0, host: '127.0.0.1',
        resolvePort: () => undefined,
        ensureWorkerPort: async () => undefined,
        resolveSessionState: () => 'unavailable',
        authorizeWake: () => 'suspended',
        resolveSuspendedStatus: () => ({ reason: 'idle_timeout', recovery: 'recoverable' }),
      });
      const response = await fetch(`http://127.0.0.1:${proxy.port}/s/s1${path}`);
      expect(response.status).toBe(503);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(await response.text()).toContain('data-botmux-terminal-status="suspended"');

      const head = await fetch(`http://127.0.0.1:${proxy.port}/s/s1${path}`, { method: 'HEAD' });
      expect(head.status).toBe(503);
      expect(await head.text()).toBe('');
    },
  );

  it('keeps extensionless nested document navigations readable', async () => {
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      resolveSessionState: () => 'starting',
      authorizeWake: () => 'wake-form',
      resolveSuspendedStatus: () => ({ reason: 'idle_timeout', recovery: 'recoverable' }),
    });
    const response = await fetch(`http://127.0.0.1:${proxy.port}/s/s1/nested/page?token=write`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<form');
  });

  it('does not let a trailing slash override a non-document fetch destination', async () => {
    proxy = await startTerminalProxy({
      port: 0, host: '127.0.0.1',
      resolvePort: () => undefined,
      ensureWorkerPort: async () => undefined,
      resolveSessionState: () => 'unavailable',
      authorizeWake: () => 'suspended',
      resolveSuspendedStatus: () => ({ reason: 'idle_timeout', recovery: 'recoverable' }),
    });
    const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({
        host: '127.0.0.1',
        port: proxy!.port,
        path: '/s/s1/nested/',
        method: 'GET',
        headers: { 'sec-fetch-dest': 'script' },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk as Buffer));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
    expect(response.status).toBe(503);
    expect(response.body).toContain('data-botmux-terminal-status="suspended"');
  });
});
