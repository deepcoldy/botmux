import { createServer, connect as netConnect, type Server, type Socket } from 'node:net';
import type { Locale } from '../i18n/index.js';
import { logger } from '../utils/logger.js';
import {
  terminalStatusHtml,
  localeFromAcceptLanguage,
  type TerminalStatusKind,
  type TerminalSuspendedStatus,
} from './terminal-status-page.js';
import type { TerminalWakeDecision, TerminalWakeIntent, TerminalWakeRequest } from './terminal-wake-policy.js';

/**
 * Single fixed reverse-proxy port per daemon. Each session's xterm.js web
 * terminal runs on its own dynamically-assigned worker port, which makes SSH
 * port-forwarding painful on dev machines (one `ssh -L` per topic). This proxy
 * fronts all of a daemon's session terminals under one stable port, routing by
 * sub-path: `http://host:{proxyPort}/s/{sessionId}/...` → the worker's port.
 * Forward one port, reach every session.
 *
 * This is a RAW TCP reverse proxy, not an HTTP one: it peeks only the request
 * line of the first bytes to route + rewrite the path, then splices the two
 * sockets and copies bytes verbatim. Both a plain page load and a WebSocket
 * upgrade are just byte streams, so the same code path serves both.
 *
 * Why raw TCP rather than `http.createServer` + `http.request`: Bun's node:http
 * has two upgrade black holes (first hit on Bun 1.3.14, STILL OPEN on the 1.4
 * pin — tracked upstream as oven-sh/bun#9882 / #25156 / #25278, which also break
 * `http-proxy` and `vite` dev proxy):
 *   1. a client `http.request()` never emits the `'upgrade'` event on a 101, and
 *   2. the socket handed to a server `'upgrade'` listener is write-only-to-void —
 *      `write()` returns true, its callback fires, yet no bytes reach the client.
 * Either one silently drops every terminal WebSocket. Raw sockets rely on none
 * of that machinery, so this proxy behaves identically on Node and Bun. (Do NOT
 * simplify to node:http on a Bun upgrade until #9882 closes and it's re-verified.)
 */

export interface TerminalProxyOptions {
  port: number;
  host?: string;
  /** Resolve a sessionId to its live worker HTTP port (undefined if not running). */
  resolvePort: (sessionId: string) => number | undefined;
  /**
   * Optional on-demand wake: when `resolvePort` finds no live worker, re-fork it
   * (re-attaching the surviving tmux/zellij pane) and resolve once its port is
   * up. Lets terminals open after a quiet restart without first messaging the
   * session. Returns undefined when there's nothing to wake. Slow path only.
   */
  ensureWorkerPort?: (sessionId: string) => Promise<number | undefined>;
  /** Run the cold-path decision and fork together after any queued bot mutation. */
  withWakeAdmission?: <T>(sessionId: string, wake: () => Promise<T>) => Promise<T>;
  /** Describe why a worker port is unavailable so the browser receives a
   * useful terminal state instead of an undifferentiated 502 body. */
  resolveSessionState?: (sessionId: string) =>
    'starting' | 'closed' | 'not-found' | 'unavailable';
  /** Resolve the owning bot's locale for daemon-rendered status pages. */
  resolveStatusPageLocale?: (sessionId: string) => Locale | undefined;
  /** Read-only, in-memory suspend detail and a fresh recovery check. Invoked only
   * after the wake policy has authorized a suspended status page or wake POST. */
  resolveSuspendedStatus?: (sessionId: string) => TerminalSuspendedStatus | undefined;
  /** Validate a card/write capability before revealing session state. */
  authorizeStatusPage?: (
    sessionId: string,
    capability: { viewToken?: string; token?: string },
  ) => boolean;
  /**
   * Authorize a worker-less request or an explicit wake POST. A parked
   * session can offer the wake form only to a credential that may submit it.
   * Without this callback, only the historical transparent wake is supported.
   */
  authorizeWake?: (sessionId: string, request: TerminalWakeRequest) => TerminalWakeDecision;
  /** Max upward port probes when `port` is taken (EADDRINUSE). Default 20; 0 disables. */
  maxProbe?: number;
}

export interface TerminalProxyHandle {
  port: number;
  close: () => Promise<void>;
}

/**
 * Split a request URL of the form `/s/{sessionId}{rest}` into its sessionId and
 * the remainder that should be forwarded to the worker. The remainder always
 * starts with `/` so the worker sees a normal request (`/`, `/?token=x`, …).
 * Returns null when the URL is not a session route.
 */
export function parseTarget(rawUrl: string): { sessionId: string; rest: string } | null {
  if (!rawUrl.startsWith('/s/')) return null;
  const after = rawUrl.slice(3);
  const m = /^([^/?#]+)(.*)$/.exec(after);
  if (!m || !m[1]) return null;
  const sessionId = m[1];
  let rest = m[2] ?? '';
  // '' → '/', '?x' → '/?x', '#x' → '/#x'; an explicit '/...' is kept as-is.
  if (rest === '' || rest[0] === '?' || rest[0] === '#') rest = '/' + rest;
  return { sessionId, rest };
}

export function isTerminalWakePost(method: string | undefined, target: ReturnType<typeof parseTarget>): boolean {
  return method === 'POST' && target !== null && (target.rest === '/' || target.rest.startsWith('/?'));
}

/**
 * Parse the HTTP request line `METHOD SP request-target SP HTTP/x.y`. Returns the
 * three parts, or null when the line isn't a well-formed request line. Only the
 * request-target is rewritten; method + version are replayed verbatim.
 */
function parseRequestLine(line: string): { method: string; target: string; version: string } | null {
  // Split on single spaces; a request-target never contains a space, so a 3-part
  // split is exact for HTTP/1.x. Reject anything else (garbage / TLS bytes).
  const first = line.indexOf(' ');
  const last = line.lastIndexOf(' ');
  if (first <= 0 || last <= first) return null;
  const method = line.slice(0, first);
  const target = line.slice(first + 1, last);
  const version = line.slice(last + 1);
  if (!/^HTTP\/\d\.\d$/.test(version)) return null;
  return { method, target, version };
}

/** Drain any remaining request body so the peer can receive the response and finish closing. */
function endDirectResponse(sock: Socket, payload: string): void {
  if (sock.destroyed) return;
  const deadline = setTimeout(() => sock.destroy(), 5_000);
  deadline.unref();
  sock.once('close', () => clearTimeout(deadline));
  try {
    sock.resume();
    sock.end(payload);
  } catch {
    sock.destroy();
  }
}

function writeHttpError(sock: Socket, status: number, reason: string, body: string): void {
  const payload =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    'content-type: text/plain; charset=utf-8\r\n' +
    'connection: close\r\n' +
    '\r\n' +
    body;
  endDirectResponse(sock, payload);
}

const statusLines: Record<TerminalStatusKind, string> = {
  starting: '503 Service Unavailable',
  suspended: '503 Service Unavailable',
  unavailable: '503 Service Unavailable',
  forbidden: '403 Forbidden',
  closed: '410 Gone',
  'not-found': '404 Not Found',
};

function writeStatusPage(
  sock: Socket,
  page: TerminalStatusKind | 'wake-form',
  locale: Locale | undefined,
  method: string,
  rest: string,
  intent: TerminalWakeIntent,
  documentNavigation: boolean,
  suspended?: TerminalSuspendedStatus,
): void {
  const canWake = page === 'wake-form' && (suspended?.recovery ?? 'recoverable') === 'recoverable';
  const kind = page === 'wake-form' ? 'suspended' : page;
  const body = terminalStatusHtml(kind, locale, canWake, canWake ? terminalRootFormAction(rest) : undefined, suspended);
  // A browser navigation must receive the HTML itself: some embedded WebViews
  // replace any 4xx/5xx navigation body with their native error page. Keep the
  // strict wire error for WS upgrades, unauthorized pages, assets/API calls and
  // non-page requests. An authenticated wake POST that rechecks as
  // non-recoverable is also a form navigation, so its fresh status page uses 200
  // rather than being discarded.
  const browserPage = documentNavigation
    || (intent === 'explicit-wake' && page === 'wake-form');
  const status = kind !== 'forbidden' && browserPage ? '200 OK' : statusLines[kind];
  const payload =
    `HTTP/1.1 ${status}\r\n` +
    'content-type: text/html; charset=utf-8\r\n' +
    'cache-control: no-store\r\n' +
    `referrer-policy: ${canWake ? 'strict-origin' : 'no-referrer'}\r\n` +
    `content-length: ${Buffer.byteLength(body)}\r\n` +
    'connection: close\r\n' +
    '\r\n' +
    (method === 'HEAD' ? '' : body);
  endDirectResponse(sock, payload);
}

function terminalRootFormAction(rest: string): string | undefined {
  const url = new URL('http://terminal.local' + rest);
  if (url.pathname === '/') return undefined;
  // Resolve from the containing directory, including empty directory segments.
  // A relative action keeps Dashboard and WeCom's browser-visible prefix.
  const depth = url.pathname.slice(1).split('/').length - 1;
  return (depth ? '../'.repeat(depth) : './') + url.search;
}

function redirectAfterWake(sock: Socket, rest: string): void {
  // A query-only reference retains the browser's path, including a rewritten
  // front-proxy prefix and the presence or absence of a trailing slash.
  const location = new URL(rest, 'http://terminal.local').search || '?';
  endDirectResponse(sock, `HTTP/1.1 303 See Other\r\nlocation: ${location}\r\ncache-control: no-store\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
}

/** Header lines → lower-cased name map. A repeated header becomes an array,
 * which every credential check treats as absent (fail closed). */
function requestHeaders(headerLines: string[]): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const line of headerLines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    const previous = headers[name];
    headers[name] = previous === undefined
      ? value
      : [...(Array.isArray(previous) ? previous : [previous]), value];
  }
  return headers;
}

/**
 * Distinguish a terminal document navigation (root and nested extensionless
 * pages used by WeCom/embedded shells) from assets/API calls. The path rules
 * cover clients that send a wildcard Accept header; content-negotiation
 * headers refine the remaining extensionless routes.
 */
function isTerminalDocumentRequest(
  method: string,
  rest: string,
  headers: Record<string, string | string[]>,
): boolean {
  if (method !== 'GET' && method !== 'HEAD') return false;
  let pathname: string;
  try {
    pathname = new URL(rest, 'http://terminal.local').pathname;
  } catch {
    return false;
  }
  if (pathname.startsWith('/api/')) return false;

  const fetchDest = headers['sec-fetch-dest'];
  if (fetchDest !== undefined) {
    const dest = Array.isArray(fetchDest) ? fetchDest[0] : fetchDest;
    if (dest && dest !== 'document' && dest !== 'empty') return false;
  }
  const accept = headers.accept;
  if (accept !== undefined) {
    const value = Array.isArray(accept) ? accept[0] : accept;
    if (value && !value.includes('text/html') && !value.includes('*/*')) return false;
  }

  if (pathname === '/' || pathname.endsWith('/')) return true;
  const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (/\.[a-z0-9]{1,8}$/i.test(lastSegment)) return false;
  return true;
}

function requestCapability(rest: string): { viewToken?: string; token?: string } {
  try {
    const url = new URL(rest, 'http://terminal.local');
    const viewToken = url.searchParams.get('viewToken') || undefined;
    const token = url.searchParams.get('token') || undefined;
    return {
      ...(viewToken ? { viewToken } : {}),
      ...(token ? { token } : {}),
    };
  } catch {
    return {};
  }
}

export function startTerminalProxy(opts: TerminalProxyOptions): Promise<TerminalProxyHandle> {
  const host = opts.host ?? '0.0.0.0';

  type Route = number | TerminalStatusKind | 'wake-form' | 'wake-authorized' | 'redirect' | undefined;
  const suspendedStatus = (sessionId: string): TerminalSuspendedStatus | undefined => {
    if (!opts.resolveSuspendedStatus) return undefined;
    try { return opts.resolveSuspendedStatus(sessionId); }
    catch { return { recovery: 'unavailable' }; }
  };
  const recoveryBlocksWake = (sessionId: string): boolean => {
    const recovery = suspendedStatus(sessionId)?.recovery;
    return recovery !== undefined && recovery !== 'recoverable';
  };
  const resolvePortMaybeWake = async (
    sessionId: string,
    intent: TerminalWakeIntent,
    request: () => TerminalWakeRequest,
  ): Promise<Route> => {
    const explicit = intent === 'explicit-wake';
    let wakeAuthorized = false;
    if (!explicit) {
      const live = opts.resolvePort(sessionId);
      if (live) return live;
      if (!opts.ensureWorkerPort) return undefined;
    }
    const wake = async (): Promise<Route> => {
      const decision = opts.authorizeWake?.(sessionId, request()) ?? (explicit ? 'deny' : 'wake');
      if (decision === 'deny') {
        // Do not distinguish an unknown row from an existing unauthorized one:
        // the status/body pair must not become a session-existence oracle.
        return 'forbidden';
      }
      if (decision !== 'wake') return decision;
      wakeAuthorized = opts.authorizeWake !== undefined;
      if (!explicit) {
        const port = await opts.ensureWorkerPort?.(sessionId);
        // The wake policy already authenticated cookie / signed-grant callers.
        // Do not re-run a query-only page check after a cold start failed.
        return port ?? (wakeAuthorized ? 'wake-authorized' : undefined);
      }

      const state = opts.resolveSessionState?.(sessionId);
      if (state === 'closed' || state === 'not-found') return state;
      if (opts.resolvePort(sessionId)) return 'redirect';
      // The form can outlive its worktree. Recheck immediately before forking so
      // an authorized click never starts a worker in a directory already gone.
      if (recoveryBlocksWake(sessionId)) return 'wake-form';
      try {
        if (await opts.ensureWorkerPort?.(sessionId)) return 'redirect';
      } catch { /* A failed wake can race session closure or deletion. */ }
      // The directory may have disappeared during the asynchronous start. Give
      // that race the same readable non-recoverable page as the preflight check.
      if (recoveryBlocksWake(sessionId)) return 'wake-form';
      const afterWake = opts.resolveSessionState?.(sessionId);
      return afterWake === 'closed' || afterWake === 'not-found' ? afterWake : 'unavailable';
    };
    try { return await (opts.withWakeAdmission ? opts.withWakeAdmission(sessionId, wake) : wake()); }
    catch { return explicit ? 'forbidden' : wakeAuthorized ? 'wake-authorized' : undefined; }
  };

  // Guard against a client that opens a connection and never sends a complete
  // request line: cap the buffered preamble and give it a short deadline so a
  // stuck/hostile peer can't pin a socket + its routing timer open forever.
  const REQUEST_LINE_CAP = 64 * 1024;
  const REQUEST_LINE_TIMEOUT_MS = 30_000;

  const server: Server = createServer((client: Socket) => {
    let routed = false;
    let preamble: Buffer = Buffer.alloc(0);

    const routeTimer = setTimeout(() => {
      if (!routed) { routed = true; client.destroy(); }
    }, REQUEST_LINE_TIMEOUT_MS);
    routeTimer.unref?.();

    const onData = (chunk: Buffer) => {
      if (routed) return;
      preamble = preamble.length ? Buffer.concat([preamble, chunk]) : chunk;
      // Buffer to the END OF THE HEADER BLOCK (\r\n\r\n), not just the request
      // line: we must inspect + rewrite headers before forwarding. Routing on the
      // request line alone and byte-splicing the rest verbatim is WRONG under
      // HTTP keep-alive — the client can reuse one connection for a second
      // request to a DIFFERENT session, which would ride the splice to the first
      // request's worker (open A → 200, then open B on the same socket → served
      // by A → 403). See the fix below: force Connection: close on plain HTTP so
      // each connection serves exactly one request→response.
      const headerEnd = preamble.indexOf('\r\n\r\n');
      if (headerEnd < 0) {
        if (preamble.length > REQUEST_LINE_CAP) { routed = true; clearTimeout(routeTimer); client.destroy(); }
        return; // keep buffering until the full header block arrives
      }
      routed = true;
      clearTimeout(routeTimer);
      client.removeListener('data', onData);
      // Pause before the async port resolve so bytes arriving in the gap (a
      // pipelined WS client sends frames right after the handshake) are buffered,
      // not dropped; `.pipe()` resumes the socket and replays them.
      client.pause();

      const lineEnd = preamble.indexOf('\r\n');
      const requestLine = preamble.subarray(0, lineEnd).toString('latin1');
      const headerBlock = preamble.subarray(lineEnd + 2, headerEnd).toString('latin1');
      const bodyAndRest = preamble.subarray(headerEnd + 4); // bytes after \r\n\r\n
      const parsedLine = parseRequestLine(requestLine);
      const parsed = parsedLine ? parseTarget(parsedLine.target) : null;
      if (!parsedLine || !parsed) {
        writeHttpError(client, 404, 'Not Found', 'not found');
        return;
      }

      // Is this a WebSocket/Upgrade request? Then the connection legitimately
      // stays open for the upgraded protocol (a single request per connection —
      // no keep-alive reuse), so forward the headers as-is (they carry the
      // Upgrade/Connection/Sec-WebSocket-* handshake the worker needs).
      const headerLines = headerBlock.length ? headerBlock.split('\r\n') : [];
      const isUpgrade = headerLines.some((l) => /^upgrade\s*:/i.test(l));

      const capability = requestCapability(parsed.rest);
      const headers = requestHeaders(headerLines);
      const intent: TerminalWakeIntent = isUpgrade ? 'upgrade'
        : isTerminalWakePost(parsedLine.method, parsed) ? 'explicit-wake'
        : parsedLine.method === 'GET' || parsedLine.method === 'HEAD' ? 'page' : 'other';
      const documentNavigation = !isUpgrade
        && isTerminalDocumentRequest(parsedLine.method, parsed.rest, headers);
      resolvePortMaybeWake(
        parsed.sessionId, intent,
        () => ({ capability, headers, intent }),
      ).then((route) => {
        if (route === 'redirect') {
          redirectAfterWake(client, parsed.rest);
          return;
        }
        if (route === 'wake-authorized') {
          if (!opts.resolveSessionState) {
            writeHttpError(client, 502, 'Bad Gateway', 'session not running');
            return;
          }
          route = opts.resolveSessionState(parsed.sessionId);
        }
        if (route === undefined) {
          if (!opts.resolveSessionState) {
            writeHttpError(client, 502, 'Bad Gateway', 'session not running');
            return;
          }
          const state = opts.resolveSessionState(parsed.sessionId);
          const authorized = opts.authorizeStatusPage?.(parsed.sessionId, capability) ?? true;
          route = authorized || state === 'not-found' ? state : 'forbidden';
        }
        if (typeof route !== 'number') {
          const needsSuspendedDetail = (route === 'suspended' || route === 'wake-form')
            && (intent === 'page' || intent === 'explicit-wake');
          const resolved = needsSuspendedDetail ? suspendedStatus(parsed.sessionId) : undefined;
          const suspended = route === 'suspended' && intent === 'page'
            ? { ...resolved, readOnly: true }
            : resolved;
          const pageLocale = route === 'forbidden'
            ? localeFromAcceptLanguage(headers['accept-language'])
            : opts.resolveStatusPageLocale?.(parsed.sessionId);
          writeStatusPage(
            client, route, pageLocale, parsedLine.method, parsed.rest,
            intent, documentNavigation, suspended,
          );
          return;
        }

        // Rewrite ONLY the request-target (strip the `/s/{sessionId}` prefix).
        const rewrittenLine = `${parsedLine.method} ${parsed.rest} ${parsedLine.version}`;
        let forwardedHeaders: string[];
        if (isUpgrade) {
          forwardedHeaders = headerLines; // verbatim — preserve the WS handshake
        } else {
          // Plain HTTP: force Connection: close so this connection serves exactly
          // one request→response and can never be reused for a second (possibly
          // different-session) request that our one-shot router would misroute.
          forwardedHeaders = headerLines.filter((l) => !/^(connection|keep-alive|proxy-connection)\s*:/i.test(l));
          forwardedHeaders.push('Connection: close');
        }
        const head = `${rewrittenLine}\r\n${forwardedHeaders.join('\r\n')}${forwardedHeaders.length ? '\r\n' : ''}\r\n`;

        const upstream = netConnect({ host: '127.0.0.1', port: route }, () => {
          upstream.write(head);
          if (bodyAndRest.length) upstream.write(bodyAndRest);
          // Opaque byte splice both ways from here — the response body (or every
          // WS frame) flows through untouched. For plain HTTP the upstream sees
          // Connection: close and ends the response by closing, which tears down
          // this connection — exactly one request served, no misrouting.
          upstream.pipe(client);
          client.pipe(upstream);
        });
        const cleanup = () => { upstream.destroy(); client.destroy(); };
        upstream.on('error', () => {
          if (!client.destroyed) writeHttpError(client, 502, 'Bad Gateway', 'proxy error');
          upstream.destroy();
        });
        client.on('error', cleanup);
        upstream.on('close', () => {
          // pipe() ends the client after a clean EOF. Let pending writes drain
          // before closing it, or the HTTP response tail can be truncated.
          if (!upstream.readableEnded) client.destroy();
        });
        client.on('close', () => upstream.destroy());
      }).catch(() => {
        if (!client.destroyed) writeHttpError(client, 502, 'Bad Gateway', 'proxy error');
      });
    };

    client.on('data', onData);
    client.on('error', () => { clearTimeout(routeTimer); client.destroy(); });
  });

  // When the preferred port is taken, probe upward to the next free port so the
  // proxy always comes up on a single stable-ish port (the daemon advertises the
  // actually-bound port via getTerminalProxyPort, so links auto-follow). After
  // maxProbe exhausted attempts it rejects → daemon falls back to direct ports.
  const maxProbe = opts.maxProbe ?? 20;

  return new Promise<TerminalProxyHandle>((resolve, reject) => {
    let port = opts.port;
    let attempts = 0;
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE' && attempts < maxProbe) {
        attempts++;
        logger.warn(`[terminal-proxy] port ${port} in use, trying ${port + 1}`);
        port++;
        setImmediate(tryListen);
        return;
      }
      reject(err);
    };
    const tryListen = () => {
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        const bound = (server.address() as { port: number }).port;
        // Runtime error handler for post-bind failures.
        server.on('error', (err) => logger.error(`[terminal-proxy] server error: ${(err as Error).message}`));
        resolve({
          port: bound,
          close: () => new Promise<void>((r) => server.close(() => r())),
        });
      });
    };
    tryListen();
  });
}
