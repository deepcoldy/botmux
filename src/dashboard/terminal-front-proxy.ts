import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import type { Duplex } from 'node:stream';
import { requestLiteralIp, requestLiteralLoopback } from '../core/loopback-target.js';
import { isTerminalWakePost, parseTarget } from '../core/terminal-proxy.js';
import { terminalStatusHtml, localeFromAcceptLanguage } from '../core/terminal-status-page.js';
import { TERMINAL_OWNER_DM_PROOF_HEADER, TERMINAL_VIEW_FORWARD_HEADER, TERMINAL_WAKE_HEADER } from '../core/terminal-control-grant.js';
import { TERMINAL_PLATFORM_READONLY_HINT_HEADER } from '../core/terminal-write-auth.js';
import type {
  TerminalControlManager,
  TerminalDashboardActor,
  TerminalProxyGrant,
} from './terminal-control.js';

export const TERMINAL_CONTROL_HEADER = 'x-botmux-terminal-control';
export const TERMINAL_ROUTE_HOP_HEADER = 'x-botmux-terminal-route-hop';
export { TERMINAL_VIEW_FORWARD_HEADER };
/** Cleared once response or upgrade headers arrive so live streams stay unbounded. */
export const TERMINAL_UPSTREAM_RESPONSE_TIMEOUT_MS = 30_000;
/** An explicit POST waits for the daemon's cold start (up to 40s) before redirecting. */
const TERMINAL_WAKE_RESPONSE_TIMEOUT_MS = 50_000;
/**
 * P1-2：upgrade 请求收到非 101 回应 = 一次拒绝，不是长连接。清掉唯一那道计时器
 * 之后，一个不结束 body 的上游能把上游 socket 与浏览器 socket 一起挂死，没有任
 * 何东西会回收它们。所以这条路保留总时限 + idle 时限（只有 idle 时限时，每 N 秒
 * 滴一个字节就能永久续命），并给拒绝体加一个上限——预览那一跳早就有了。
 */
export const TERMINAL_UPGRADE_REJECTION_TIMEOUT_MS = 15_000;
export const TERMINAL_UPGRADE_REJECTION_IDLE_TIMEOUT_MS = 10_000;
export const MAX_TERMINAL_UPGRADE_REJECTION_BYTES = 64 * 1024;

export interface TerminalFrontProxyOptions {
  resolvePort(sessionId: string): number | undefined;
  /** #2062: resolve a live terminal owned by another replica. The returned
   * literal-IP endpoint is that replica's Dashboard port, not a raw worker port.
   * Only primary multi-replica deployments install it; without it every request
   * takes the synchronous local-only path, exactly as before cross-Pod routing. */
  resolveRemoteTarget?(sessionId: string): Promise<{ host: string; port: number } | undefined>;
  /** #2062: whether this replica's own row has a live worker for the Session.
   * Consulted only together with resolveRemoteTarget: a live local worker is
   * served locally without a shared-store read, while a dormant local row first
   * yields to a live owner elsewhere and otherwise still cold-starts locally. */
  isLocalTerminalLive?(sessionId: string): boolean;
  resolveActor(req: IncomingMessage): TerminalDashboardActor | null;
  /** Exact personal-substitute turn owner for token-free owner-DM terminal
   * links. Missing union identity is always fail-closed. */
  personalOwnerDmUnionId?(sessionId: string, turnId: string): string | undefined;
  /** First-hop proof used to re-mint the same scoped grant on the owning replica. */
  ownerDmProof?(sessionId: string, turnId: string, capability: TerminalDashboardActor['terminalCapability']): string | null | undefined;
  verifyOwnerDmProof?(
    sessionId: string,
    turnId: string,
    capability: TerminalDashboardActor['terminalCapability'] | undefined,
    proof: string | string[] | undefined,
  ): 'controlled' | 'owner' | 'readonly' | false;
  control: TerminalControlManager;
  /** P1-5: resolve which auth session a bound `?viewToken=` read capability
   * belongs to (null for anything that is not a valid bound capability for
   * this session). Lets the proxy refuse revoked capabilities and index the
   * bridged socket for logout-time closing. */
  viewCapabilityAuthSession?(sessionId: string, viewToken: string): string | null;
  /** P1-5: liveness of the auth session behind a bound capability. `false`
   * means logout/expiry already revoked it — the request is refused even
   * though the worker's stateless check would still accept the signature. */
  isAuthSessionLive?(authSessionId: string): boolean;
  /** Native channel ACLs live in another process; recheck after the upstream
   * handshake before exposing any response bytes. Omitted for legacy actors. */
  revalidateAuthSession?(authSessionId: string): Promise<boolean>;
  /** P1-5: countersign an accepted view capability for the loopback hop. Only
   * emitted after liveness passed, so the header IS the statement "the
   * component holding the revocation state let this one through". Without it
   * the worker refuses the capability, which is what makes a raw view URL
   * aimed at the worker port or the daemon's own `/s/` proxy fail closed. */
  viewCapabilityForwardProof?(viewToken: string): string | undefined;
  /** #2004: sign the "this requester is authenticated" proof the daemon's
   * terminal proxy needs before it wakes a suspended session. Only attached for
   * a signed-in actor; the worker never reads it. */
  wakeProof?(sessionId: string): string | null | undefined;
}

function terminalRemoteHeaders(headers: OutgoingHttpHeaders): OutgoingHttpHeaders {
  const forwarded: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    // A peer Dashboard has a different machine-local management/auth secret.
    // Forward only protocol headers plus the URL capability; ambient browser
    // credentials must never cross the replica boundary.
    if (value === undefined || sensitiveBrowserHeader(name)) continue;
    forwarded[name] = value;
  }
  forwarded[TERMINAL_ROUTE_HOP_HEADER] = '1';
  // Only the peer-signed owner-delegation proof crosses the replica hop. It is
  // stripped again before the owning replica talks to its own worker.
  if (headers[TERMINAL_OWNER_DM_PROOF_HEADER]) {
    forwarded[TERMINAL_OWNER_DM_PROOF_HEADER] = headers[TERMINAL_OWNER_DM_PROOF_HEADER];
  }
  return forwarded;
}

function safeDecodeSessionId(raw: string): string | undefined {
  let decoded: string;
  try { decoded = decodeURIComponent(raw); } catch { return undefined; }
  return decoded && decoded.length <= 512 && !/[\\/\0]/.test(decoded) ? decoded : undefined;
}

export function parseTerminalFrontPath(pathname: string): { sessionId: string } | null {
  if (!pathname.startsWith('/s/')) return null;
  const raw = pathname.slice(3).split('/')[0];
  const sessionId = safeDecodeSessionId(raw);
  return sessionId ? { sessionId } : null;
}

function sensitiveBrowserHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'cookie'
    || lower === 'authorization'
    || lower === 'proxy-authorization'
    || lower === 'referer'
    || lower === 'forwarded'
    || lower.startsWith('x-forwarded-')
    || lower.startsWith('x-botmux-');
}

/**
 * Authenticated Dashboard requests are converted to one signed loopback grant.
 * Client-supplied cookies/role/grant headers are removed first. Token/viewToken
 * query capabilities remain supported for legacy direct links and are handled
 * independently by the worker.
 */
export function terminalForwardHeaders(
  headers: IncomingHttpHeaders,
  grant: string | undefined,
  options: { stripBrowserCredentials?: boolean } = {},
): OutgoingHttpHeaders {
  if (!grant && !options.stripBrowserCredentials) {
    // Legacy query capabilities and platform headers retain their historical
    // behavior, but an unauthenticated browser may never supply/replay the new
    // internal grant header itself.
    const forwarded = { ...headers };
    delete forwarded[TERMINAL_CONTROL_HEADER];
    delete forwarded[TERMINAL_WAKE_HEADER];
    return forwarded;
  }
  const forwarded: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || sensitiveBrowserHeader(name)) continue;
    forwarded[name] = value;
  }
  if (grant) forwarded[TERMINAL_CONTROL_HEADER] = grant;
  return forwarded;
}

function plainError(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
  });
  res.end(message);
}

/** A route miss has no authenticated daemon state to display. Only the terminal
 * document itself gets a generic readable page; nested assets and non-navigation
 * methods retain their plain 404, and upgrades never enter this HTTP handler. */
function terminalRootPageNavigation(req: IncomingMessage, url: URL): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const target = parseTarget(url.pathname + url.search);
  return target !== null && (target.rest === '/' || target.rest.startsWith('/?'));
}

function terminalStatusPage(
  req: IncomingMessage,
  res: ServerResponse,
  kind: 'not-found' | 'forbidden',
  status: 200 | 403,
): void {
  const locale = localeFromAcceptLanguage(req.headers['accept-language']);
  const body = terminalStatusHtml(kind, locale);
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'connection': 'close',
    'content-length': Buffer.byteLength(body),
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function terminalNotFoundPage(req: IncomingMessage, res: ServerResponse): void {
  terminalStatusPage(req, res, 'not-found', 200);
}

function terminalForbiddenPage(req: IncomingMessage, res: ServerResponse): void {
  terminalStatusPage(req, res, 'forbidden', 403);
}

function socketError(socket: Duplex, status: number, message: string): void {
  if (socket.destroyed) return;
  const body = message;
  const reason = status === 403 ? 'Forbidden'
    : status === 404 ? 'Not Found'
    : status === 409 ? 'Conflict'
    : 'Bad Gateway';
  socket.end([
    `HTTP/1.1 ${status} ${reason}`,
    'content-type: text/plain; charset=utf-8',
    'cache-control: no-store',
    'connection: close',
    `content-length: ${Buffer.byteLength(body)}`,
    '',
    body,
  ].join('\r\n'));
}

type PreparedTerminalRequest =
  | { sessionId: string; port: number | undefined; revoked: true }
  | {
      sessionId: string;
      port: number | undefined;
      revoked: false;
      actor: TerminalDashboardActor | null;
      proxyGrant: TerminalProxyGrant | undefined;
      /** Auth session whose read stream this bridge would carry — registered so
       * logout/expiry of that authentication closes the socket immediately. */
      readAuthSessionId: string | undefined;
      /** A valid peer owner-delegation proof is the authentication basis. Its
       * synthetic actor has no corresponding local Dashboard login session. */
      ownerDmDelegated: boolean;
      headers: OutgoingHttpHeaders;
    };

/**
 * P1-4: the auth session this bridge belongs to, or `undefined` when the
 * request is authorized by something other than a dashboard authentication.
 *
 * An explicit `?token=` / `?viewToken=` query capability that did NOT resolve
 * to a bound view capability is deliberately excluded: P1-6 made that token the
 * SOLE authorization basis, so the opener's ambient authentication must not
 * decide its fate in either direction. Everything else — a bound view
 * capability, an injected read grant, an injected write grant (leased or the
 * platform owner's fixed one) — lives and dies with its auth session. A valid
 * peer owner-delegation proof instead stands on its own: looking up its synthetic
 * id in this replica's login store would falsely revoke every remote upgrade.
 */
function bridgeAuthSession(
  prepared: Extract<PreparedTerminalRequest, { revoked: false }>,
): string | undefined {
  if (prepared.ownerDmDelegated) return undefined;
  return prepared.readAuthSessionId
    ?? (prepared.proxyGrant ? prepared.actor?.authSessionId : undefined);
}

export function createTerminalFrontProxy(options: TerminalFrontProxyOptions): {
  handleHttp(req: IncomingMessage, res: ServerResponse, url: URL): boolean;
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean;
} {
  const prepare = (req: IncomingMessage, url: URL): PreparedTerminalRequest | null => {
    const parsed = parseTerminalFrontPath(url.pathname);
    if (!parsed) return null;
    const port = options.resolvePort(parsed.sessionId);
    const actor = options.resolveActor(req);
    let authorizedActor = actor;
    let ownerDmProof: string | undefined;
    let ownerDmDelegated = false;
    // A token-free personal owner-DM link carries only the exact turn. The
    // platform-injected principal must match that turn's frozen owner union;
    // a peer-signed delegation may replace the principal on the owning replica.
    const twinTurns = url.searchParams.getAll('twinTurn');
    if (twinTurns.length > 0) {
      const turnId = twinTurns.length === 1 ? twinTurns[0] : '';
      const ownerUnionId = turnId
        ? options.personalOwnerDmUnionId?.(parsed.sessionId, turnId)
        : undefined;
      const actorMatches = !!ownerUnionId && actor?.principalUnionId === ownerUnionId;
      if (actorMatches && ownerUnionId) {
        ownerDmProof = options.ownerDmProof?.(parsed.sessionId, turnId, actor?.terminalCapability) ?? undefined;
      } else if (ownerUnionId) {
        const capability = options.verifyOwnerDmProof?.(
          parsed.sessionId,
          turnId,
          actor?.terminalCapability,
          req.headers[TERMINAL_OWNER_DM_PROOF_HEADER],
        );
        if (capability) {
          ownerDmDelegated = true;
          authorizedActor = {
            userId: `personal-owner-dm:${turnId}`,
            authSessionId: `personal-owner-dm:${turnId}`,
            expiresAt: Number.MAX_SAFE_INTEGER,
            terminalCapability: capability,
            principalUnionId: ownerUnionId,
          };
          ownerDmProof = typeof req.headers[TERMINAL_OWNER_DM_PROOF_HEADER] === 'string'
            ? req.headers[TERMINAL_OWNER_DM_PROOF_HEADER]
            : undefined;
        } else {
          authorizedActor = null;
        }
      } else {
        authorizedActor = null;
      }
      if (!ownerUnionId || !authorizedActor) return { ...parsed, port, revoked: true };
    }
    // An explicit `?token=` / `?viewToken=` query capability — no matter who
    // carries it, platform/H5 actors included — is the SOLE authorization basis
    // for the request (P1-6). No internal grant is injected next to it: a
    // platform teammate/guest opening a correct write link used to receive a
    // read grant that silently outranked the token at the worker, turning the
    // explicitly issued 「操作链接」 read-only. Ambient Cookie / X-Botmux-Role
    // headers are stripped for the same reason in the other direction: a wrong
    // token must not become writable by borrowing the opener's owner ambient.
    const hasExplicitQueryCapability = url.searchParams.has('token')
      || url.searchParams.has('viewToken');
    // P1-5: a bound view capability names the auth session it was minted for.
    // Refuse it once that authentication ended (logout/expiry) — the worker's
    // stateless signature/expiry check alone would still accept it.
    let readAuthSessionId: string | undefined;
    let viewForwardProof: string | undefined;
    if (hasExplicitQueryCapability) {
      const viewToken = url.searchParams.get('viewToken');
      const boundAuthSession = viewToken
        ? options.viewCapabilityAuthSession?.(parsed.sessionId, viewToken) ?? null
        : null;
      if (boundAuthSession && viewToken) {
        if (options.isAuthSessionLive?.(boundAuthSession) === false) {
          return { ...parsed, port, revoked: true };
        }
        readAuthSessionId = boundAuthSession;
        // Countersign only what this proxy just validated as live. The proof is
        // bound to the exact capability string, so it can neither be moved onto
        // a different grant nor be replayed by a browser that never sees it.
        viewForwardProof = options.viewCapabilityForwardProof?.(viewToken);
      }
    }
    // P1-6: an explicit `?token=`/`?viewToken=` query capability is normally the
    // SOLE authorization basis — no proxy grant is injected next to it, so a wrong
    // token can't borrow the opener's owner ambient. But a `?viewToken=` READ link
    // is the one the Feishu card hands the owner, and stripping the owner's proxy
    // grant there regressed the pre-3.16 behavior "owner logs in → can operate":
    // the viewToken forced read-only and the owner's platform identity was dropped
    // (#933). Carve out exactly that case — a verified platform OWNER opening a
    // viewToken-only link (never `?token=`, which keeps its independent-capability
    // path) still gets the signed WRITE grant. This does NOT reopen P1-6: the grant
    // is minted here from `actor` — whose owner role is itself gated on the
    // platform-injected dashboard-token cookie matching this machine's live secret
    // (resolveDashboardIdentity), a value a viewToken holder does not possess — and
    // travels as an HMAC-signed `X-Botmux-Terminal-Control` header, never as a
    // passed-through client cookie/role. A guest/teammate viewToken opener has no
    // owner actor, so this branch does not fire and they stay read-only.
    const ownerWithViewToken = authorizedActor?.terminalCapability === 'owner'
      && url.searchParams.has('viewToken')
      && !url.searchParams.has('token');
    const proxyGrant = authorizedActor && (!hasExplicitQueryCapability || ownerWithViewToken)
      ? options.control.grantForProxy(authorizedActor, parsed.sessionId)
      : undefined;
    if (authorizedActor && proxyGrant?.scope === 'read') readAuthSessionId = authorizedActor.authSessionId;
    const headers = terminalForwardHeaders(req.headers, proxyGrant?.token, {
      // Validate the explicit capability at the worker, but do not also send
      // the legacy management cookie: a garbage `?token=` must not become a
      // writable request merely because its opener is the owner Dashboard.
      stripBrowserCredentials: hasExplicitQueryCapability,
    });
    if (ownerDmProof) headers[TERMINAL_OWNER_DM_PROOF_HEADER] = ownerDmProof;
    // Set AFTER the header build, which drops every client-supplied `x-botmux-*`
    // on this path: a browser can never smuggle its own forward proof through.
    if (viewForwardProof) headers[TERMINAL_VIEW_FORWARD_HEADER] = viewForwardProof;
    // #933 回归修复：`terminalCapability === 'readonly'` 只可能来自平台注入身份
    // （teammate/guest —— legacy/H5 都是 'controlled'，平台 owner 是 'owner'）。上面
    // 两条路都已把平台注入的 Cookie / X-Botmux-Role 剥掉（P1-6 strip 或换内部 grant），
    // worker 便判不出「平台认证过的只读访客」→ platformReadonly 恒 false → 只读终端页
    // 上的「owner 登录后可操作 →」SSO 引导消失，冷打开卡片链接的人困在无登录入口的
    // 只读页里。补一个仅展示用的提示头（授权判定完全不读它，见常量注释）；同样设在
    // terminalForwardHeaders 之后，客户端自带的同名头已被整片丢弃、无法夹带。
    if (actor?.terminalCapability === 'readonly') {
      headers[TERMINAL_PLATFORM_READONLY_HINT_HEADER] = '1';
    }
    // #2004：daemon 唤醒挂起会话前先认身份。显式 query capability 会让上面剥掉全部
    // 浏览器凭据，daemon 看不出「这是登录过的人」，所以对已鉴权的身份（本机登录 /
    // H5 / 平台 SSO，含只读访客）另附一枚唤醒证明；平台免登录访客不附。同样设在
    // terminalForwardHeaders 之后，客户端自带的同名头已被丢弃。
    if (authorizedActor && !authorizedActor.anonymous) {
      const proof = options.wakeProof?.(parsed.sessionId);
      if (proof) headers[TERMINAL_WAKE_HEADER] = proof;
    }
    return { ...parsed, port, revoked: false, actor: authorizedActor, proxyGrant, readAuthSessionId, ownerDmDelegated, headers };
  };

  /** #2062 routing decision. `local` is the pre-#2062 behaviour and the only
   * outcome when no remote resolver is installed (single-replica deployments)
   * or when the request already crossed one replica hop (no second hop). */
  type TerminalRoutePlan =
    | { kind: 'none' }
    | { kind: 'local'; port: number }
    | { kind: 'remote-first'; fallbackPort?: number };
  const planRoute = (req: IncomingMessage, prepared: PreparedTerminalRequest | null): TerminalRoutePlan => {
    if (!prepared) return { kind: 'none' };
    const canRouteRemote = options.resolveRemoteTarget !== undefined
      && req.headers[TERMINAL_ROUTE_HOP_HEADER] !== '1';
    if (!canRouteRemote) return prepared.port ? { kind: 'local', port: prepared.port } : { kind: 'none' };
    if (prepared.port && options.isLocalTerminalLive?.(prepared.sessionId) !== false) {
      return { kind: 'local', port: prepared.port };
    }
    return { kind: 'remote-first', ...(prepared.port ? { fallbackPort: prepared.port } : {}) };
  };

  const pipeHttp = (
    req: IncomingMessage,
    res: ServerResponse,
    open: (onResponse: (up: IncomingMessage) => void) => ReturnType<typeof requestLiteralLoopback>,
    authSessionId?: string,
  ): void => {
    const upstream = open(up => {
      void (async () => {
      if (authSessionId && options.revalidateAuthSession && !await options.revalidateAuthSession(authSessionId)) {
        upstream.destroy(); up.destroy(); plainError(res, 403, 'authentication ended'); return;
      }
      upstream.setTimeout(0);
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
      })().catch(() => { upstream.destroy(); up.destroy(); if (!res.headersSent) plainError(res, 403, 'authentication ended'); else res.end(); });
    });
    const timeout = isTerminalWakePost(req.method, parseTarget(req.url ?? ''))
      ? TERMINAL_WAKE_RESPONSE_TIMEOUT_MS
      : TERMINAL_UPSTREAM_RESPONSE_TIMEOUT_MS;
    upstream.setTimeout(timeout, () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent) plainError(res, 502, 'terminal proxy error');
      else res.end();
    });
    req.on('aborted', () => upstream.destroy());
    // A completed POST can lose its client while the worker is still starting.
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    req.pipe(upstream);
  };

  const handleHttp = (req: IncomingMessage, res: ServerResponse, url: URL): boolean => {
    if (!(url.pathname === '/s' || url.pathname.startsWith('/s/'))) return false;
    const prepared = prepare(req, url);
    const plan = planRoute(req, prepared);
    if (prepared?.revoked) {
      plainError(res, 403, 'view capability revoked');
      return true;
    }
    if (!prepared || plan.kind === 'none') {
      const rootPage = terminalRootPageNavigation(req, url);
      if (prepared?.actor && !prepared.actor.anonymous && rootPage) {
        terminalNotFoundPage(req, res);
      } else if (prepared && rootPage) {
        // Without a signed-in actor, "missing" and "not allowed" must remain
        // indistinguishable; render the same HTML status family as the daemon.
        terminalForbiddenPage(req, res);
      } else {
        plainError(res, 404, 'session terminal not available');
      }
      return true;
    }
    const localOptions = {
      method: req.method,
      path: req.url,
      headers: Object.fromEntries(Object.entries(prepared.headers)
        .filter(([name]) => name !== TERMINAL_OWNER_DM_PROOF_HEADER)),
    };
    if (plan.kind === 'local') {
      pipeHttp(req, res, onResponse => requestLiteralLoopback(
        { host: '127.0.0.1', port: plan.port },
        localOptions,
        onResponse,
      ), bridgeAuthSession(prepared));
      return true;
    }
    // Hold the body while the shared route store is consulted.
    req.pause();
    void (async () => {
      const remote = await options.resolveRemoteTarget!(prepared.sessionId);
      if (remote) {
        pipeHttp(req, res, onResponse => requestLiteralIp(remote, {
          method: req.method,
          path: req.url,
          headers: terminalRemoteHeaders(prepared.headers),
        }, onResponse), bridgeAuthSession(prepared));
      } else if (plan.fallbackPort) {
        pipeHttp(req, res, onResponse => requestLiteralLoopback(
          { host: '127.0.0.1', port: plan.fallbackPort! },
          localOptions,
          onResponse,
        ), bridgeAuthSession(prepared));
      } else {
        if (prepared.actor && !prepared.actor.anonymous && terminalRootPageNavigation(req, url)) {
          terminalNotFoundPage(req, res);
        } else if (terminalRootPageNavigation(req, url)) {
          terminalForbiddenPage(req, res);
        } else {
          plainError(res, 404, 'session terminal not available');
        }
        return;
      }
      req.resume();
    })().catch(() => {
      if (!res.headersSent) plainError(res, 502, 'terminal proxy error');
      else res.end();
    });
    return true;
  };

  const handleUpgrade = (req: IncomingMessage, clientSocket: Duplex, head: Buffer): boolean => {
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { return false; }
    if (!(url.pathname === '/s' || url.pathname.startsWith('/s/'))) return false;
    // Install this synchronously for every claimed upgrade path. Browser
    // disconnects can race DNS/connect/401/404/502 handling; an EventEmitter
    // `error` without a listener would otherwise terminate the Dashboard.
    let upstreamRequest: ReturnType<typeof requestLiteralLoopback> | undefined;
    let bridgedSocket: Duplex | undefined;
    clientSocket.on('error', () => {
      upstreamRequest?.destroy();
      bridgedSocket?.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    });
    const prepared = prepare(req, url);
    const plan = planRoute(req, prepared);
    if (!prepared || plan.kind === 'none') {
      socketError(clientSocket, 404, 'session terminal not available');
      return true;
    }
    if (prepared.revoked) {
      socketError(clientSocket, 403, 'view capability revoked');
      return true;
    }

    const startUpgrade = (
      upstream: ReturnType<typeof requestLiteralLoopback>,
    ) => {
      let responded = false;
      upstreamRequest = upstream;
      upstream.setTimeout(TERMINAL_UPSTREAM_RESPONSE_TIMEOUT_MS, () => upstream.destroy());
      upstream.on('upgrade', (upRes, upstreamSocket, upstreamHead) => {
      void (async () => {
      responded = true;
      bridgedSocket = upstreamSocket;
      upstream.setTimeout(0);
      upstreamSocket.setTimeout(0);

      // P1-4: the liveness check in `prepare` is a snapshot taken BEFORE the
      // dial. Between it and this upstream 101 sits a real worker handshake
      // (the response timeout alone allows 30s of daemon wake-up), and a
      // logout / expiry / rotation / unbind landing inside that window revokes
      // nothing here: the socket exists only as a local variable, so the
      // revocation sweep walks the authSession→socket index and finds it
      // absent. Registering it afterwards would file a live bridge under an
      // already-dead auth session, where no future revocation reaches it
      // either — it would survive until the worker's own read-capability
      // expiry, up to ten more minutes.
      //
      // Re-check here, in the same synchronous tick that registers the socket.
      // Revocation always deletes the session from the liveness authority
      // BEFORE it sweeps the index (see DashboardSessionStore.endHash and
      // dashboard.ts's endDashboardAuthSession), so the two possible orders are
      // now: we register first and the sweep closes us, or the sweep already
      // ran and this check refuses. There is no third order that leaks.
      const authSessionId = bridgeAuthSession(prepared);
      if (authSessionId && options.revalidateAuthSession && !await options.revalidateAuthSession(authSessionId)) {
        upstreamSocket.destroy(); socketError(clientSocket, 403, 'authentication ended'); return;
      }
      if (authSessionId !== undefined && options.isAuthSessionLive?.(authSessionId) === false) {
        // Nothing is relayed: no 101, no registration, and the upstream socket
        // dies so the worker does not keep a half-open bridge either.
        upstreamSocket.destroy();
        socketError(clientSocket, 403, 'authentication ended');
        return;
      }
      let acquisition: string | undefined;
      if (prepared.actor && prepared.proxyGrant?.scope === 'write' && prepared.proxyGrant.acquisition) {
        const registered = options.control.registerWritableSocket(
          prepared.actor,
          prepared.sessionId,
          clientSocket,
          prepared.proxyGrant.acquisition,
        );
        acquisition = registered.acquisition;
        if (!registered.registered) {
          // The worker may have accepted a grant that was valid when the dial
          // began but was released/expired/replaced during its async handshake.
          // Never relay that 101: revoke the matching old lease (if any) and
          // make the browser reconnect through the now-read-only path.
          // `disconnect` is acquisition-scoped, so if the reason we could not
          // register is that a NEWER acquisition took the lease over, this call
          // is a no-op instead of collateral damage.
          options.control.disconnect(
            prepared.actor,
            prepared.sessionId,
            prepared.proxyGrant.acquisition,
          );
          upstreamSocket.destroy();
          socketError(clientSocket, 409, 'terminal control expired');
          return;
        }
      }

      // P1-5: index the stream under its auth session so logout/expiry closes
      // it now rather than at the worker's grant-expiry timer. A leased write
      // bridge is already carried by its lease's own socket set; everything
      // else (bound view capability, injected read grant, and the platform
      // owner's fixed write grant, which has no lease behind it) is indexed
      // here — otherwise the liveness re-check above would only have moved the
      // leak one tick later instead of closing it.
      const deregisterBridgeSocket = authSessionId !== undefined && !acquisition
        ? options.control.registerReadSocket(authSessionId, clientSocket)
        : undefined;

      const lines = [`HTTP/1.1 ${upRes.statusCode ?? 101} ${upRes.statusMessage ?? 'Switching Protocols'}`];
      const raw = upRes.rawHeaders;
      for (let i = 0; i + 1 < raw.length; i += 2) lines.push(`${raw[i]}: ${raw[i + 1]}`);
      lines.push('', '');
      clientSocket.write(lines.join('\r\n'));
      if (upstreamHead.length) clientSocket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);

      let disconnected = false;
      const releaseOnDisconnect = () => {
        if (disconnected) return;
        disconnected = true;
        deregisterBridgeSocket?.();
        if (prepared.actor && acquisition) {
          options.control.disconnect(prepared.actor, prepared.sessionId, acquisition);
        }
      };

      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
      const cleanup = () => {
        releaseOnDisconnect();
        upstreamSocket.destroy();
        clientSocket.destroy();
      };
      upstreamSocket.on('error', cleanup);
      upstreamSocket.on('close', () => { releaseOnDisconnect(); clientSocket.destroy(); });
      clientSocket.on('close', () => { releaseOnDisconnect(); upstreamSocket.destroy(); });
      })().catch(() => { upstreamSocket.destroy(); socketError(clientSocket, 403, 'authentication ended'); });
      });
      upstream.on('response', upRes => {
      responded = true;
      // P1-2：拒绝体必须在限期内读完，且有上限（见常量注释）。
      let settled = false;
      let totalTimer: ReturnType<typeof setTimeout> | undefined;
      const disarm = (): void => {
        settled = true;
        if (totalTimer) clearTimeout(totalTimer);
        totalTimer = undefined;
      };
      const abandon = (): void => {
        if (settled) return;
        disarm();
        upRes.destroy();
        upstream.destroy();
        clientSocket.destroy();
      };
      upstream.setTimeout(TERMINAL_UPGRADE_REJECTION_IDLE_TIMEOUT_MS, abandon);
      totalTimer = setTimeout(abandon, TERMINAL_UPGRADE_REJECTION_TIMEOUT_MS);
      totalTimer.unref?.();
      // 客户端先走时也要回收上游。升级请求的 socket 被 http server 摘掉 data 监听
      // 后是暂停态，且 http server 建的 socket 是 allowHalfOpen——不 `resume()` 就
      // 收不到 FIN，收到了也不会自动关。升级已被拒，客户端 FIN 即视为它走了。
      clientSocket.on('close', abandon);
      clientSocket.on('end', abandon);
      clientSocket.resume();
      const lines = [`HTTP/1.1 ${upRes.statusCode ?? 502} ${upRes.statusMessage ?? 'Bad Gateway'}`, 'connection: close'];
      const raw = upRes.rawHeaders;
      for (let i = 0; i + 1 < raw.length; i += 2) {
        const name = raw[i].toLowerCase();
        if (name === 'transfer-encoding' || name === 'content-length' || name === 'connection') continue;
        lines.push(`${raw[i]}: ${raw[i + 1]}`);
      }
      lines.push('', '');
      clientSocket.write(lines.join('\r\n'));
      let bodyBytes = 0;
      upRes.on('data', chunk => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bodyBytes += buffer.byteLength;
        if (bodyBytes > MAX_TERMINAL_UPGRADE_REJECTION_BYTES) {
          abandon();
          return;
        }
        clientSocket.write(buffer);
      });
      upRes.on('end', () => {
        if (settled) return;
        disarm();
        upstream.setTimeout(0);
        clientSocket.end();
      });
      upRes.on('error', () => { disarm(); clientSocket.destroy(); });
      });
      upstream.on('error', () => {
      if (!responded) socketError(clientSocket, 502, 'terminal proxy error');
      else clientSocket.destroy();
      });
      upstream.end();
    };

    const localUpgrade = (port: number) => requestLiteralLoopback({ host: '127.0.0.1', port }, {
      method: req.method,
      path: req.url,
      headers: Object.fromEntries(Object.entries(prepared.headers)
        .filter(([name]) => name !== TERMINAL_OWNER_DM_PROOF_HEADER)),
    });
    if (plan.kind === 'local') {
      startUpgrade(localUpgrade(plan.port));
      return true;
    }
    void (async () => {
      const remote = await options.resolveRemoteTarget!(prepared.sessionId);
      if (remote) {
        startUpgrade(requestLiteralIp(remote, {
          method: req.method,
          path: req.url,
          headers: terminalRemoteHeaders(prepared.headers),
        }));
        return;
      }
      if (plan.fallbackPort) {
        startUpgrade(localUpgrade(plan.fallbackPort));
        return;
      }
      socketError(clientSocket, 404, 'session terminal not available');
    })().catch(() => socketError(clientSocket, 502, 'terminal proxy error'));
    return true;
  };

  return { handleHttp, handleUpgrade };
}
