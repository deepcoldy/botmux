import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { WebSocketServer } from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deriveWorkerViewGeneration,
  issueTerminalControlGrant,
  signTerminalViewForward,
  signTerminalWakeProof,
  TERMINAL_VIEW_FORWARD_HEADER,
  TERMINAL_WAKE_HEADER,
  TERMINAL_WAKE_PROOF_TTL_MS,
  verifyTerminalWakeProof,
} from '../src/core/terminal-control-grant.js';
import { withBotTurnAdmission, withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { startTerminalProxy, type TerminalProxyHandle } from '../src/core/terminal-proxy.js';
import {
  authorizeTerminalWake,
  classifyTerminalWakeCredential,
  decideTerminalWake,
  terminalSessionSuspended,
  type TerminalWakeCredentialInput,
} from '../src/core/terminal-wake-policy.js';
import {
  deriveTerminalCardViewToken,
  deriveTerminalWriteToken,
} from '../src/core/terminal-write-auth.js';
import { WecomTerminalFront } from '../src/dashboard/wecom/terminal.js';
import { createTerminalFrontProxy } from '../src/dashboard/terminal-front-proxy.js';
import {
  TerminalControlManager,
  type TerminalDashboardActor,
} from '../src/dashboard/terminal-control.js';
import {
  terminalViewCapabilityAuthSession,
  terminalViewForwardProof,
} from '../src/dashboard/terminal-view-capability.js';

const SECRET = 'terminal-wake-policy-secret';
const SID = 'sess-wake';
const EPOCH = 'card-epoch-1';
const DASHBOARD_TOKEN = 'live-dashboard-token';
const NOW = 1_800_000_000_000;

function classify(overrides: Partial<TerminalWakeCredentialInput> = {}) {
  return classifyTerminalWakeCredential({
    secret: SECRET,
    sessionId: SID,
    session: { terminalCardEpoch: EPOCH },
    live: undefined,
    capability: {},
    headers: {},
    getDashboardToken: () => DASHBOARD_TOKEN,
    now: NOW,
    ...overrides,
  });
}

function grant(scope: 'read' | 'write', sessionId = SID, expiresAt = NOW + 60_000): string {
  return issueTerminalControlGrant(SECRET, {
    scope,
    sessionId,
    userId: 'platform:scope:guest',
    authSessionId: 'scope:guest',
    issuedAt: NOW - 1_000,
    expiresAt,
  });
}

/** What the Dashboard view-link API hands a browser: a read grant pinned to the
 * worker boot that was live when it was minted. */
function centralViewGrant(sessionId = SID, issuedAt = NOW - 1_000, expiresAt = issuedAt + 61_000): string {
  return issueTerminalControlGrant(SECRET, {
    scope: 'read',
    sessionId,
    userId: 'dashboard:viewer',
    authSessionId: 'auth-viewer',
    issuedAt,
    expiresAt,
    audience: 'central',
    workerGeneration: deriveWorkerViewGeneration(SECRET, 'previous-boot-view')!,
  });
}

describe('terminal wake proof', () => {
  it('verifies only for the session, secret and time window it was signed for', () => {
    const proof = signTerminalWakeProof(SECRET, SID, NOW)!;
    expect(verifyTerminalWakeProof(SECRET, SID, proof, NOW)).toBe(true);
    expect(verifyTerminalWakeProof(SECRET, SID, proof, NOW + TERMINAL_WAKE_PROOF_TTL_MS)).toBe(true);
    expect(verifyTerminalWakeProof(SECRET, SID, proof, NOW + TERMINAL_WAKE_PROOF_TTL_MS + 1)).toBe(false);
    expect(verifyTerminalWakeProof(SECRET, 'other-session', proof, NOW)).toBe(false);
    expect(verifyTerminalWakeProof('another-secret', SID, proof, NOW)).toBe(false);
  });

  it('rejects a re-timestamped, malformed or repeated value', () => {
    const proof = signTerminalWakeProof(SECRET, SID, NOW)!;
    const mac = proof.split('.')[1];
    expect(verifyTerminalWakeProof(SECRET, SID, `${NOW + 1}.${mac}`, NOW)).toBe(false);
    expect(verifyTerminalWakeProof(SECRET, SID, mac, NOW)).toBe(false);
    expect(verifyTerminalWakeProof(SECRET, SID, '', NOW)).toBe(false);
    expect(verifyTerminalWakeProof(SECRET, SID, undefined, NOW)).toBe(false);
    expect(verifyTerminalWakeProof(SECRET, SID, [proof, proof], NOW)).toBe(false);
  });

  it('is not a terminal control grant', () => {
    // A wake proof only lets the daemon wake; it must never read as access.
    const proof = signTerminalWakeProof(SECRET, SID, NOW)!;
    expect(classify({ headers: { 'x-botmux-terminal-control': proof } })).toBe('none');
  });
});

describe('classifyTerminalWakeCredential', () => {
  it('treats a write link as authenticated and a wrong one as nothing', () => {
    expect(classify({ capability: { token: deriveTerminalWriteToken(SECRET, SID) } })).toBe('authenticated');
    expect(classify({ capability: { token: deriveTerminalWriteToken(SECRET, 'other') } })).toBe('none');
  });

  it('treats the front proxy wake proof as authenticated even next to a bare read link', () => {
    const viewToken = deriveTerminalCardViewToken(SECRET, SID, EPOCH);
    expect(classify({
      capability: { viewToken },
      headers: { [TERMINAL_WAKE_HEADER]: signTerminalWakeProof(SECRET, SID, NOW)! },
    })).toBe('authenticated');
    expect(classify({
      capability: { viewToken },
      headers: { [TERMINAL_WAKE_HEADER]: signTerminalWakeProof(SECRET, 'other', NOW)! },
    })).toBe('read-link');
  });

  it('treats this host\'s Dashboard login cookie as authenticated, reading the token only when needed', () => {
    let reads = 0;
    const getDashboardToken = () => { reads++; return DASHBOARD_TOKEN; };
    expect(classify({
      headers: { cookie: `a=b; botmux_dashboard_token=${DASHBOARD_TOKEN}` },
      getDashboardToken,
    })).toBe('authenticated');
    expect(classify({ headers: { cookie: 'botmux_dashboard_token=stale' }, getDashboardToken })).toBe('none');
    expect(reads).toBe(2);
    expect(classify({ headers: {}, getDashboardToken })).toBe('none');
    expect(reads).toBe(2);
  });

  it('fails closed when the dashboard token cannot be read', () => {
    expect(classify({
      headers: { cookie: `botmux_dashboard_token=${DASHBOARD_TOKEN}` },
      getDashboardToken: () => { throw new Error('rotating'); },
    })).toBe('none');
  });

  it('splits signed terminal grants by scope', () => {
    expect(classify({ headers: { 'x-botmux-terminal-control': grant('write') } })).toBe('authenticated');
    // Read grant without the wake proof = the platform's anonymous read-only visitor.
    expect(classify({ headers: { 'x-botmux-terminal-control': grant('read') } })).toBe('read-link');
    expect(classify({ headers: { 'x-botmux-terminal-control': grant('write', 'other') } })).toBe('none');
    expect(classify({ headers: { 'x-botmux-terminal-control': grant('write', SID, NOW - 1) } })).toBe('none');
  });

  it('treats a card or live worker read capability as a bare read link', () => {
    expect(classify({
      capability: { viewToken: deriveTerminalCardViewToken(SECRET, SID, EPOCH) },
    })).toBe('read-link');
    expect(classify({
      live: { workerViewToken: 'boot-view', workerCardViewToken: null },
      capability: { viewToken: 'boot-view' },
    })).toBe('read-link');
    expect(classify({
      capability: { viewToken: deriveTerminalCardViewToken(SECRET, SID, 'rotated-away') },
    })).toBe('none');
  });

  it('recognizes a Dashboard view-link grant only with the front proxy countersignature (#2341)', () => {
    const viewToken = centralViewGrant();
    const forwarded = (token: string, proof = signTerminalViewForward(SECRET, token)!) => classify({
      capability: { viewToken: token },
      headers: { [TERMINAL_VIEW_FORWARD_HEADER]: proof },
    });
    expect(forwarded(viewToken)).toBe('view-grant');
    expect(classify({ capability: { viewToken } })).toBe('none');
    expect(forwarded(viewToken, signTerminalViewForward(SECRET, centralViewGrant('other'))!)).toBe('none');
    expect(forwarded(centralViewGrant('other'))).toBe('none');
    expect(forwarded(centralViewGrant(SID, NOW - 120_000))).toBe('none');
    // A loopback read grant has no audience and must never travel in a URL.
    expect(forwarded(grant('read'))).toBe('none');
  });

  it('gives nothing to a request without credentials or for an unknown session', () => {
    expect(classify()).toBe('none');
    expect(classify({
      session: undefined,
      capability: { token: deriveTerminalWriteToken(SECRET, SID) },
    })).toBe('none');
  });
});

describe('terminalSessionSuspended / decideTerminalWake', () => {
  it('counts only a deliberately parked session with no worker coming up', () => {
    expect(terminalSessionSuspended({ worker: null, session: { suspendedColdResume: true } })).toBe(true);
    expect(terminalSessionSuspended({ worker: { killed: true }, session: { suspendedColdResume: true } })).toBe(true);
    expect(terminalSessionSuspended({ worker: { killed: false }, session: { suspendedColdResume: true } })).toBe(false);
    expect(terminalSessionSuspended({ worker: null, session: {} })).toBe(false);
    expect(terminalSessionSuspended(undefined)).toBe(false);
  });

  it('keeps transparent restart recovery for a valid login or card but refuses obsolete grants', () => {
    for (const intent of ['page', 'upgrade'] as const) {
      expect(decideTerminalWake('authenticated', false, intent)).toBe('wake');
      expect(decideTerminalWake('read-link', false, intent)).toBe('wake');
      expect(decideTerminalWake('view-grant', false, intent)).toBe('deny');
      expect(decideTerminalWake('none', false, intent)).toBe('deny');
    }
  });
});

const servers: Server[] = [];
const proxies: TerminalProxyHandle[] = [];

async function closeProxies() {
  for (const proxy of proxies.splice(0)) await proxy.close();
}

afterEach(async () => {
  await closeProxies();
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
});

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

function rawUpgrade(port: number, path: string, cookie?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + (cookie ? `Cookie: ${cookie}\r\n` : '')
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    socket.setTimeout(3000, () => socket.destroy(new Error('terminal upgrade did not finish')));
    let raw = '';
    socket.on('data', chunk => {
      raw += chunk.toString();
      if (raw.startsWith('HTTP/1.1 101 ') && raw.includes('\r\n\r\n')) socket.destroy();
    });
    socket.on('close', () => resolve(raw));
    socket.on('error', reject);
  });
}

const terminal = `/s/${SID}`;
const cardQuery = `?viewToken=${deriveTerminalCardViewToken(SECRET, SID, EPOCH)}`;
const writeQuery = `?token=${deriveTerminalWriteToken(SECRET, SID)}`;
const cardLink = terminal + '/' + cardQuery;
const dashboardCookie = `botmux_dashboard_token=${DASHBOARD_TOKEN}`;
const signedIn: TerminalDashboardActor = {
  userId: 'viewer', authSessionId: 'viewer-login', expiresAt: Number.MAX_SAFE_INTEGER, terminalCapability: 'readonly',
};

type SessionPhase = 'parked' | 'restored' | 'live' | 'closed' | 'not-found';

async function sessionProxy(phase: SessionPhase = 'parked') {
  const state = { phase, starts: true, wakes: 0 };
  const worker = createServer((req, res) => {
    res.writeHead(req.method === 'GET' ? 200 : 405, { connection: 'close' }).end('worker');
  });
  const ws = new WebSocketServer({ server: worker });
  ws.on('connection', client => client.close());
  const workerPort = await listen(worker);
  const proxy = await startTerminalProxy({
    port: 0,
    host: '127.0.0.1',
    resolvePort: () => state.phase === 'live' ? workerPort : undefined,
    ensureWorkerPort: async () => {
      state.wakes++;
      if (!state.starts) return undefined;
      state.phase = 'live';
      return workerPort;
    },
    resolveSessionState: () => state.phase === 'closed' || state.phase === 'not-found' ? state.phase : 'starting',
    resolveStatusPageLocale: () => 'zh',
    authorizeStatusPage: () => false,
    authorizeWake: (sessionId, request) => authorizeTerminalWake({
      ...request,
      secret: SECRET,
      sessionId,
      session: state.phase === 'not-found' ? undefined : { terminalCardEpoch: EPOCH },
      live: undefined,
      getDashboardToken: () => DASHBOARD_TOKEN,
    }, state.phase === 'parked'),
  });
  proxies.push(proxy);
  return { port: proxy.port, state };
}

async function dashboardFront(port: number, actor: TerminalDashboardActor | null) {
  const front = createTerminalFrontProxy({
    resolvePort: () => port,
    resolveActor: () => actor,
    control: new TerminalControlManager({ secret: SECRET, audit: { append() {} } }),
    viewCapabilityAuthSession: (sid, token) => terminalViewCapabilityAuthSession(SECRET, sid, token),
    isAuthSessionLive: () => true,
    viewCapabilityForwardProof: token => terminalViewForwardProof(SECRET, token),
    wakeProof: sid => signTerminalWakeProof(SECRET, sid),
  });
  const server = createServer((req, res) => {
    if (!front.handleHttp(req, res, new URL(req.url!, 'http://front'))) res.writeHead(404).end();
  });
  server.on('upgrade', (req, socket, head) => {
    if (!front.handleUpgrade(req, socket, head)) socket.destroy();
  });
  return listen(server);
}

function url(port: number, path: string) {
  return `http://127.0.0.1:${port}${path}`;
}

const postForm = /<form\b[^>]*\bmethod=["']post["']/i;

async function wakeFormTarget(response: Response): Promise<string> {
  expect(response.status).toBe(200);
  const form = (await response.text()).match(/<form\b[^>]*>/i)?.[0] ?? '';
  expect(form).toMatch(postForm);
  const action = form.match(/\baction=["']([^"']*)["']/i)?.[1] ?? '';
  return new URL(action.replaceAll('&amp;', '&'), response.url).href;
}

async function submit(page: string, cookie?: string) {
  return fetch(page, { method: 'POST', redirect: 'manual', headers: cookie ? { cookie } : {} });
}

function expectRedirect(response: Response, page: string) {
  expect(response.status).toBe(303);
  expect(response.headers.get('cache-control')).toBe('no-store');
  const location = response.headers.get('location');
  expect(location).toBeTruthy();
  const target = new URL(location!, page);
  const source = new URL(page);
  expect([target.origin, target.pathname, target.search]).toEqual([source.origin, source.pathname, source.search]);
  return target;
}

describe('explicit terminal wake', () => {
  it.each(['direct', 'dashboard'])('drains wake POST bodies before closing the %s proxy', async via => {
    const { port, state } = await sessionProxy();
    const page = url(via === 'direct' ? port : await dashboardFront(port, null), terminal);
    const body = Buffer.alloc(256 * 1024, 'x');
    const options = { method: 'POST', redirect: 'manual' as const, body };

    const denied = await fetch(page, options);
    expect(denied.status).toBe(403);
    const html = await denied.text();
    expect(html).toMatch(/<\/html>$/);
    expect(denied.headers.get('content-length')).toBe(String(Buffer.byteLength(html)));
    expect(state.wakes).toBe(0);

    const allowed = await fetch(page + writeQuery, options);
    expectRedirect(allowed, page + writeQuery);
    expect(await allowed.text()).toBe('');
    expect(state.wakes).toBe(1);

    // Clean peers finish before the five-second drain deadline.
    await closeProxies();
  }, 3_000);

  it.each(['GET', 'upgrade'])('leaves a session parked if a bot mutation suspends it while %s is queued', async method => {
    let suspended = false;
    let wakes = 0;
    let arrived!: () => void;
    const arrival = new Promise<void>(resolve => { arrived = resolve; });
    const mutation = withBotTurnMutation(SID, async () => {
      await arrival;
      suspended = true;
    });
    try {
      const proxy = await startTerminalProxy({
        port: 0, host: '127.0.0.1',
        resolvePort: () => { arrived(); return undefined; },
        withWakeAdmission: (_sessionId, wake) => withBotTurnAdmission(SID, wake),
        authorizeWake: (_sessionId, request) => decideTerminalWake('authenticated', suspended, request.intent),
        ensureWorkerPort: async () => { wakes++; return undefined; },
      });
      proxies.push(proxy);
      if (method === 'GET') {
        expect((await fetch(url(proxy.port, cardLink))).status).toBe(200);
      } else {
        expect(await rawUpgrade(proxy.port, cardLink)).toMatch(/^HTTP\/1\.1 503 /);
      }
      expect(wakes).toBe(0);
    } finally {
      arrived();
      await mutation;
    }
  });

  it.each([
    { credential: 'a write link', path: terminal + writeQuery, cookie: undefined },
    { credential: 'a local Dashboard login on a read link', path: cardLink, cookie: dashboardCookie },
  ])('rejects automatic wakes with $credential and accepts an explicit root POST', async ({ path, cookie }) => {
    const { port, state } = await sessionProxy();
    const page = url(port, path);
    const headers = cookie ? { cookie } : {};
    const loaded = await fetch(page, { headers });
    expect(loaded.status).toBe(200);
    expect(loaded.headers.get('cache-control')).toBe('no-store');
    expect(await loaded.text()).toMatch(postForm);
    expect((await fetch(page, { method: 'HEAD', headers })).status).toBe(200);
    const handshake = await rawUpgrade(port, path, cookie);
    expect(handshake).toMatch(/^HTTP\/1\.1 503 /);
    expect(handshake).not.toMatch(/<form\b/i);
    expect(state.wakes).toBe(0);

    const response = await submit(page, cookie);
    const target = expectRedirect(response, page);
    expect(response.headers.get('connection')).toBe('close');
    expect(await (await fetch(target, { headers })).text()).toBe('worker');
    expect(state.wakes).toBe(1);
  });

  it.each(['card', 'anonymous', 'view-grant', 'none', 'stale'] as const)(
    'with %s credentials, shows no wake control and refuses POST', async kind => {
      const session = await sessionProxy();
      let port = session.port;
      let path = cardLink;
      if (kind === 'anonymous') {
        port = await dashboardFront(port, { ...signedIn, anonymous: true });
        path = terminal;
      } else if (kind === 'view-grant') {
        port = await dashboardFront(port, null);
        path = terminal + '?viewToken=' + encodeURIComponent(centralViewGrant(SID, Date.now() - 1000));
      } else if (kind === 'none' || kind === 'stale') {
        path = terminal + (kind === 'none' ? '' : '?token=stale');
      }
      const pageStatus = kind === 'none' || kind === 'stale' ? 403 : 200;
      const upgradeStatus = kind === 'none' || kind === 'stale' ? 403 : 503;
      const page = url(port, path);
      const loaded = await fetch(page);
      expect(loaded.status).toBe(pageStatus);
      const html = await loaded.text();
      expect(html).toContain(pageStatus === 403
        ? 'data-botmux-terminal-status="forbidden"'
        : 'data-botmux-terminal-status="suspended"');
      if (pageStatus === 200) expect(html).toContain('data-access="read-only"');
      expect(html).not.toMatch(/<form\b/i);
      expect((await fetch(page, { method: 'HEAD' })).status).toBe(pageStatus);
      const handshake = await rawUpgrade(port, path);
      expect(handshake).toMatch(new RegExp(`^HTTP/1\\.1 ${upgradeStatus} `));
      expect(handshake).not.toMatch(/<form\b/i);
      expect((await submit(page)).status).toBe(403);
      expect(session.state.wakes).toBe(0);
    },
  );

  it('leaves a parked session asleep after a POST to a terminal subpath', async () => {
    const { port, state } = await sessionProxy();
    const response = await submit(url(port, terminal + '/resource' + writeQuery));
    expect([403, 503]).toContain(response.status);
    expect(state.wakes).toBe(0);
  });

  it.each([
    { phase: 'live', status: 303 }, { phase: 'closed', status: 410 }, { phase: 'not-found', status: 404 },
  ] as const)('checks the current state if the session became $phase after page load', async ({ phase, status }) => {
    const { port, state } = await sessionProxy();
    const page = url(port, terminal + writeQuery);
    expect((await fetch(page)).status).toBe(200);
    state.phase = phase;
    const response = await submit(page);
    expect(response.status).toBe(status);
    if (phase === 'live') {
      expectRedirect(response, page);
      expect((await submit(url(port, cardLink))).status).toBe(403);
    }
    expect(state.wakes).toBe(0);
  });

  it('only confirms deletion to authenticated wake submissions', async () => {
    const { port, state } = await sessionProxy('not-found');
    for (const path of [terminal, cardLink, terminal + '?token=stale']) {
      expect((await submit(url(port, path))).status).toBe(403);
    }
    expect((await submit(url(port, terminal), dashboardCookie)).status).toBe(404);
    const front = await dashboardFront(port, signedIn);
    expect((await submit(url(front, cardLink))).status).toBe(404);
    expect(state.wakes).toBe(0);
  });

  it('returns unavailable if the authorized wake cannot start a worker', async () => {
    const { port, state } = await sessionProxy();
    state.starts = false;
    const response = await submit(url(port, terminal + writeQuery));
    expect(response.status).toBe(503);
    expect(await response.text()).toContain('UNAVAILABLE');
    expect(response.headers.get('location')).toBeNull();
    expect(state.wakes).toBe(1);
  });

  it.each([
    { path: terminal, actor: signedIn },
    { path: cardLink, actor: signedIn },
    { path: terminal + writeQuery + '&label=a%2Fb&source=dashboard', actor: null },
  ])('preserves the visible Dashboard URL $path across GET, POST and redirect', async ({ path, actor }) => {
    const { port, state } = await sessionProxy();
    const frontPort = await dashboardFront(port, actor);
    const page = url(frontPort, path);
    const loaded = await fetch(page);
    expect(loaded.status).toBe(200);
    expect(await loaded.text()).toMatch(postForm);
    expect(await rawUpgrade(frontPort, path)).toMatch(/^HTTP\/1\.1 503 /);
    expect(state.wakes).toBe(0);
    const target = expectRedirect(await submit(page), page);
    expect(await (await fetch(target)).text()).toBe('worker');
    expect(state.wakes).toBe(1);
  });

  it('submits the wake form from a nested terminal document to the authorized root', async () => {
    const { port, state } = await sessionProxy();
    const query = writeQuery + '&label=red%26blue&folder=a%2Fb';
    const target = await wakeFormTarget(await fetch(url(port, terminal + '/nested/page' + query)));
    expect(target).toBe(url(port, terminal + '/' + query));
    expect(state.wakes).toBe(0);
    expectRedirect(await submit(target), target);
    expect(state.wakes).toBe(1);
  });

  it.each(['', 'nested/panel/'])('preserves the public WeCom prefix after loading /%s', async subpath => {
    const { port, state } = await sessionProxy();
    const wecom = new WecomTerminalFront({
      sessions: { terminal: async () => ({ nativeSessionId: SID, proxyPort: port, binding: 'terminal' }) },
      secret: SECRET, audit: { append() {} },
      resolveActor: () => ({ ...signedIn, kind: 'legacy-dashboard' }), isAuthSessionLive: () => true,
    });
    const front = await listen(createServer(async (req, res) => {
      if (!await wecom.http(req, res, new URL(req.url!, 'http://front'))) res.writeHead(404).end();
    }));
    const query = '?lang=en&label=red%26blue';
    const page = url(front, '/wecom-terminal/public-session/' + subpath + query);
    const action = await wakeFormTarget(await fetch(page));
    expect(action).toBe(url(front, '/wecom-terminal/public-session/' + query));
    expect(state.wakes).toBe(0);
    const target = expectRedirect(await submit(action), action);
    expect(await (await fetch(target)).text()).toBe('worker');
    expect(state.wakes).toBe(1);
  });

  it.each(['GET', 'upgrade'])('transparently restores a worker after a daemon restart on %s', async method => {
    const { port, state } = await sessionProxy('restored');
    if (method === 'GET') {
      expect(await (await fetch(url(port, terminal + writeQuery))).text()).toBe('worker');
    } else {
      expect(await rawUpgrade(port, cardLink)).toMatch(/^HTTP\/1\.1 101 /);
    }
    expect(state.wakes).toBe(1);
  });

  it.each(['dashboard-cookie', 'front-proxy-proof'] as const)(
    'keeps an authenticated %s request authorized when cold recovery fails', async via => {
      const { port, state } = await sessionProxy('restored');
      state.starts = false;
      const frontPort = via === 'front-proxy-proof' ? await dashboardFront(port, signedIn) : port;
      const cookie = via === 'dashboard-cookie' ? dashboardCookie : undefined;
      const headers = cookie ? { cookie } : {};
      const page = url(frontPort, terminal);

      const response = await fetch(page, { headers });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('data-botmux-terminal-status="starting"');
      expect(await rawUpgrade(frontPort, terminal, cookie)).toMatch(/^HTTP\/1\.1 503 /);
      expect(state.wakes).toBe(2);
    },
  );
});
