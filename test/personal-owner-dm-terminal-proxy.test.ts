import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createTerminalFrontProxy, TERMINAL_CONTROL_HEADER, TERMINAL_ROUTE_HOP_HEADER } from '../src/dashboard/terminal-front-proxy.js';
import {
  issueTerminalControlGrant,
  signPersonalOwnerDmProof,
  verifyPersonalOwnerDmProof,
  verifyTerminalControlGrant,
  TERMINAL_OWNER_DM_PROOF_HEADER,
} from '../src/core/terminal-control-grant.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';

const servers: Server[] = [];
const sockets = new Set<Socket>();
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

function listen(server: Server): Promise<number> {
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    resolve(typeof address === 'object' && address ? address.port : 0);
  }));
}

const PEER_SECRET = 'owner-dm-peer-secret';
const EDGE_SECRET = 'owner-dm-edge-secret';
const OWNER_SECRET = 'owner-dm-owner-secret';

function grantManager(secret: string) {
  return {
    grantForProxy: (actor: any, sessionId: string) => ({
      scope: actor.terminalCapability === 'owner' ? 'write' : 'read',
      token: issueTerminalControlGrant(secret, {
        scope: actor.terminalCapability === 'owner' ? 'write' : 'read',
        sessionId,
        userId: actor.userId,
        authSessionId: actor.authSessionId,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      }),
    }),
    registerReadSocket: () => undefined,
  } as any;
}

async function remoteOwnerFixture(protocol: 'http' | 'upgrade', invalidProof = false) {
  const ownerFrontSeen: Array<Record<string, unknown>> = [];
  const workerSeen: Array<Record<string, unknown>> = [];
  const ownerFront = createServer((req, res) => {
    ownerFrontSeen.push(req.headers);
    ownerProxy.handleHttp(req, res, new URL(req.url ?? '/', 'http://owner-front'));
  });
  ownerFront.on('upgrade', (req, socket, head) => {
    ownerFrontSeen.push(req.headers);
    ownerProxy.handleUpgrade(req, socket, head);
  });
  const ownerProxy = createTerminalFrontProxy({
    resolvePort: () => workerPort,
    resolveActor: () => null,
    personalOwnerDmUnionId: (sessionId, turnId) =>
      sessionId === 'sess-owner' && turnId === 'om_personal_turn' ? 'on_owner' : undefined,
    ownerDmProof: (sessionId, turnId, capability) => signPersonalOwnerDmProof(PEER_SECRET, {
      sessionId, turnId, ownerUnionId: 'on_owner', capability: capability ?? 'controlled',
    }),
    verifyOwnerDmProof: (sessionId, turnId, capability, proof) => verifyPersonalOwnerDmProof(PEER_SECRET, {
      sessionId, turnId, ownerUnionId: 'on_owner', capability,
    }, proof),
    control: grantManager(OWNER_SECRET),
    isAuthSessionLive: () => false,
    revalidateAuthSession: async () => false,
  });
  servers.push(ownerFront);
  const ownerFrontPort = await listen(ownerFront);

  const worker = createServer((req, res) => {
    workerSeen.push(req.headers);
    const grant = req.headers[TERMINAL_CONTROL_HEADER];
    const verified = typeof grant === 'string'
      ? verifyTerminalControlGrant(OWNER_SECRET, grant, 'sess-owner')
      : { ok: false };
    if (verified.ok !== true) {
      res.writeHead(403).end('forbidden');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ headers: req.headers, url: req.url }));
  });
  worker.on('upgrade', (req, socket) => {
    workerSeen.push(req.headers);
    const grant = req.headers[TERMINAL_CONTROL_HEADER];
    const verified = typeof grant === 'string'
      ? verifyTerminalControlGrant(OWNER_SECRET, grant, 'sess-owner')
      : { ok: false };
    if (verified.ok !== true) {
      socket.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
      return;
    }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
  });
  servers.push(worker);
  const workerPort = await listen(worker);

  const edgeProxy = createTerminalFrontProxy({
    resolvePort: () => undefined,
    resolveRemoteTarget: async () => ({ host: '127.0.0.1', port: ownerFrontPort }),
    resolveActor: () => ({
      userId: 'edge-owner',
      authSessionId: 'edge-auth',
      expiresAt: Date.now() + 60_000,
      terminalCapability: 'owner',
      principalUnionId: 'on_owner',
    }),
    personalOwnerDmUnionId: (sessionId, turnId) =>
      sessionId === 'sess-owner' && turnId === 'om_personal_turn' ? 'on_owner' : undefined,
    ownerDmProof: (sessionId, turnId, capability) => invalidProof ? 'invalid-peer-proof' : signPersonalOwnerDmProof(PEER_SECRET, {
      sessionId, turnId, ownerUnionId: 'on_owner', capability: capability ?? 'controlled',
    }),
    verifyOwnerDmProof: (sessionId, turnId, capability, proof) => verifyPersonalOwnerDmProof(PEER_SECRET, {
      sessionId, turnId, ownerUnionId: 'on_owner', capability,
    }, proof),
    control: grantManager(EDGE_SECRET),
    isAuthSessionLive: authSessionId => authSessionId === 'edge-auth',
    revalidateAuthSession: async authSessionId => authSessionId === 'edge-auth',
  });
  const edge = createServer((req, res) => {
    edgeProxy.handleHttp(req, res, new URL(req.url ?? '/', 'http://edge'));
  });
  edge.on('upgrade', (req, socket, head) => edgeProxy.handleUpgrade(req, socket, head));
  servers.push(edge);
  const edgePort = await listen(edge);
  return { edgePort, ownerFrontSeen, workerSeen };
}

describe('personal-substitute owner-DM terminal links', () => {
  function collectButtons(node: unknown, out: any[] = []): any[] {
    if (!node || typeof node !== 'object') return out;
    if ((node as any).tag === 'button') out.push(node);
    for (const value of Object.values(node as Record<string, unknown>)) {
      if (Array.isArray(value)) value.forEach(child => collectButtons(child, out));
      else if (value && typeof value === 'object') collectButtons(value, out);
    }
    return out;
  }

  function primaryActionRow(card: string): any[] {
    const parsed = JSON.parse(card);
    const row = parsed.elements.find((element: any) =>
      element.tag === 'action' && Array.isArray(element.actions)
      && element.actions.some((button: any) => button.type === 'primary' && button.multi_url));
    return row?.actions ?? [];
  }

  it('renders the terminal entry as a direct URL button and keeps write capabilities out', () => {
    const tokenlessSsoUrl = 'https://t-m1.example.com/s/sess-owner?twinTurn=om_personal_turn';
    const card = buildStreamingCard(
      { sessionId: 'sess-owner', personalSubstituteOwnerDm: { chatType: 'p2p', senderName: 'Example Sender' } },
      'om_root',
      tokenlessSsoUrl,
      'Owner task',
      '',
      'working',
      'claude-code',
      'screenshot',
      'owner-nonce',
      'img_example',
      false,
      false,
      'en',
      undefined,
      'https://terminal.example/?token=write-secret',
    );
    const buttons = collectButtons(JSON.parse(card));
    const terminalButton = buttons.find(button => button.multi_url);
    expect(terminalButton, 'a direct URL terminal button must exist').toBeDefined();
    expect(terminalButton.multi_url.url).toBe(tokenlessSsoUrl);
    expect(terminalButton.value).toBeUndefined();
    // The primary action row leads with the direct terminal URL button.
    const primary = primaryActionRow(card);
    expect(primary[0].multi_url?.url).toBe(tokenlessSsoUrl);
    expect(primary[0].value).toBeUndefined();
    // The explicit write-link callback survives only in the more-actions panel.
    const writeLinkButtons = buttons.filter(button => button.value?.action === 'get_write_link');
    expect(writeLinkButtons).toHaveLength(1);
    expect(primary.some((button: any) => button.value?.action === 'get_write_link')).toBe(false);
    // No bearer capability from the suppressed writable URL may be serialized.
    expect(card).not.toContain('write-secret');
    expect(card).not.toContain('read-secret');
    expect(card).not.toContain('viewToken');
    expect(card).not.toContain('token=');
    for (const action of ['restart', 'compact_session', 'run_card_command', 'session_model_pick', 'set_reasoning_effort']) {
      expect(card).not.toContain(`"action":"${action}"`);
    }
    expect(card).toContain('"action":"stop_turn"');
    expect(card).toContain('"action":"close"');
    expect(card).toContain('"action":"toggle_display"');
    expect(card).toContain('"action":"toggle_keys_panel"');
  });

  it('never serializes a non-SSO bearer fallback or the new dead link control', () => {
    const card = buildStreamingCard(
      { sessionId: 'sess-owner', personalSubstituteOwnerDm: { chatType: 'p2p', senderName: 'Example Sender' } },
      'om_root',
      'https://terminal.example/s/sess-owner?viewToken=read-secret',
      'Owner task',
      '',
      'working',
      'claude-code',
      'screenshot',
      'owner-nonce',
      'img_example',
      false,
      false,
      'en',
      undefined,
      'https://terminal.example/?token=write-secret',
    );
    expect(card).not.toContain('read-secret');
    expect(card).not.toContain('write-secret');
    const buttons = collectButtons(JSON.parse(card));
    expect(buttons.filter(button => button.multi_url)).toHaveLength(0);
    // Defense at the builder boundary retains only the historical authenticated
    // primary callback; the newly added more-panel control stays hidden.
    const callbacks = buttons.filter(button => button.value?.action === 'get_write_link');
    expect(callbacks).toHaveLength(1);
    expect(callbacks[0].type).toBe('primary');
  });

  it('keeps the direct terminal URL button across key-panel and classic-layout re-renders', () => {
    const tokenlessSsoUrl = 'https://t-m1.example.com/s/sess-owner?twinTurn=om_personal_turn';
    const base = {
      session: { sessionId: 'sess-owner', personalSubstituteOwnerDm: { chatType: 'p2p', senderName: 'Example Sender' } },
      rootId: 'om_root',
      title: 'Owner task',
      status: 'working' as const,
      locale: 'en' as const,
      writableTerminalUrl: 'https://terminal.example/?token=write-secret',
    };
    for (const extra of [
      { keysPanelOpen: true, foldedLayout: true },
      { keysPanelOpen: false, foldedLayout: false },
    ]) {
      const card = buildStreamingCard(
        base.session,
        base.rootId,
        tokenlessSsoUrl,
        base.title,
        '',
        base.status,
        'claude-code',
        'screenshot',
        'owner-nonce',
        'img_example',
        false,
        false,
        base.locale,
        undefined,
        base.writableTerminalUrl,
        false, // localCliReady
        undefined, // usage
        undefined, // runtimeDisplayName
        undefined, // serviceTierBadge
        undefined, // silentIdle
        undefined, // dshRuntime
        [], // hiddenButtons
        false, // screenshotUnavailable
        undefined, // substituteControl
        extra.keysPanelOpen,
        undefined, // codexAppStopTarget
        extra.foldedLayout,
      );
      const buttons = collectButtons(JSON.parse(card));
      const terminalButtons = buttons.filter(button => button.multi_url);
      expect(terminalButtons, `layout ${JSON.stringify(extra)}`).toHaveLength(1);
      expect(terminalButtons[0].multi_url.url).toBe(tokenlessSsoUrl);
      expect(terminalButtons[0].value).toBeUndefined();
      // Terminal stays the first button in both folded and classic layouts.
      expect(buttons[0].multi_url?.url).toBe(tokenlessSsoUrl);
      expect(buttons[0].value).toBeUndefined();
      expect(buttons.filter(button => button.value?.action === 'get_write_link')).toHaveLength(1);
    }
  });

  it('keeps the model-pin notice but omits the unpin control from owner-DM cards', () => {
    const card = buildStreamingCard(
      { sessionId: 'sess-owner', personalSubstituteOwnerDm: { chatType: 'p2p', senderName: 'Example Sender' } },
      'om_root',
      'https://t-m1.example.com/s/sess-owner?twinTurn=om_personal_turn',
      'Owner task',
      '',
      'working',
      'claude-code',
      'hidden',
      'owner-nonce',
      undefined,
      false,
      false,
      'en',
      undefined,
      undefined,
      false,
      { modelPin: { model: 'opus', source: 'topic', setAt: 1 } } as any,
    );
    const buttons = collectButtons(JSON.parse(card));
    expect(buttons.some(button => button.value?.action === 'session_model_unpin')).toBe(false);
    expect(card).toContain('📌');
  });

  it('allows only the frozen owner union and fail-closes every forwarded or ambiguous request', async () => {
    let upstreamHits = 0;
    let grantCalls = 0;
    let principalUnionId: string | undefined = 'on_owner';
    const worker = createServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(200).end('private terminal');
    });
    servers.push(worker);
    const workerPort = await listen(worker);
    const proxy = createTerminalFrontProxy({
      resolvePort: () => workerPort,
      resolveActor: () => principalUnionId ? {
        userId: 'platform-user',
        authSessionId: 'platform-auth',
        expiresAt: Date.now() + 60_000,
        terminalCapability: 'owner',
        principalUnionId,
      } : null,
      personalOwnerDmUnionId: (sessionId, turnId) =>
        sessionId === 'sess-owner' && turnId === 'om_personal_turn' ? 'on_owner' : undefined,
      control: {
        grantForProxy: () => {
          grantCalls += 1;
          return { scope: 'write', token: 'internal-only-grant' };
        },
      } as any,
    });
    const front = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://front');
      if (!proxy.handleHttp(req, res, url)) res.writeHead(404).end();
    });
    servers.push(front);
    const frontPort = await listen(front);

    const owner = await fetch(`http://127.0.0.1:${frontPort}/s/sess-owner?twinTurn=om_personal_turn`);
    expect(owner.status).toBe(200);
    expect(await owner.text()).toBe('private terminal');
    expect(upstreamHits).toBe(1);
    expect(grantCalls).toBe(1);

    for (const path of [
      '/s/sess-owner?twinTurn=om_personal_turn',
      '/s/sess-owner?twinTurn=om_other_turn',
      '/s/sess-owner?twinTurn=om_personal_turn&twinTurn=om_personal_turn',
    ]) {
      principalUnionId = 'on_other_user';
      expect((await fetch(`http://127.0.0.1:${frontPort}${path}`)).status).toBe(403);
    }
    principalUnionId = undefined;
    expect((await fetch(`http://127.0.0.1:${frontPort}/s/sess-owner?twinTurn=om_personal_turn`)).status).toBe(403);
    expect(upstreamHits).toBe(1);
    expect(grantCalls).toBe(1);
  });

  it('re-mints an owner-local grant across replicas without forwarding browser or edge credentials', async () => {
    const { edgePort, ownerFrontSeen, workerSeen } = await remoteOwnerFixture('http');
    const response = await fetch(`http://127.0.0.1:${edgePort}/s/sess-owner/?twinTurn=om_personal_turn`, {
      headers: {
        cookie: 'botmux_session=browser-secret',
        authorization: 'Bearer browser-secret',
        referer: 'https://example.com/private',
        'x-botmux-role': 'owner',
        'x-botmux-actor': 'on_attacker',
        'x-botmux-owner-dm-proof': 'forged-browser-proof',
      },
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { headers: Record<string, unknown>; url: string };
    const delegated = ownerFrontSeen[0]!;
    expect(delegated[TERMINAL_ROUTE_HOP_HEADER]).toBe('1');
    expect(verifyPersonalOwnerDmProof(PEER_SECRET, {
      sessionId: 'sess-owner', turnId: 'om_personal_turn', ownerUnionId: 'on_owner', capability: 'owner',
    }, delegated[TERMINAL_OWNER_DM_PROOF_HEADER] as string)).toBe('owner');
    for (const name of ['cookie', 'authorization', 'referer', 'x-botmux-role', 'x-botmux-actor']) {
      expect(delegated[name]).toBeUndefined();
    }

    const workerHeaders = workerSeen[0]!;
    const grant = workerHeaders[TERMINAL_CONTROL_HEADER];
    expect(typeof grant).toBe('string');
    expect(verifyTerminalControlGrant(OWNER_SECRET, grant as string, 'sess-owner').ok).toBe(true);
    expect(verifyTerminalControlGrant(EDGE_SECRET, grant as string, 'sess-owner').ok).not.toBe(true);
    expect(workerHeaders[TERMINAL_OWNER_DM_PROOF_HEADER]).toBeUndefined();
    expect(workerHeaders.cookie).toBeUndefined();
    expect(workerHeaders.authorization).toBeUndefined();
    expect(body.url).toContain('twinTurn=om_personal_turn');
    expect(body.url).not.toContain('token=');
    expect(body.url).not.toContain('viewToken=');
  });

  it('re-mints the same owner-local grant for a remote WebSocket upgrade', async () => {
    const { edgePort, ownerFrontSeen, workerSeen } = await remoteOwnerFixture('upgrade');
    const socket = connect(edgePort, '127.0.0.1');
    let raw = '';
    socket.on('data', chunk => {
      raw += chunk.toString();
      if (raw.includes('101 Switching Protocols')) socket.destroy();
    });
    const closed = new Promise<void>((resolve, reject) => {
      socket.on('close', resolve);
      socket.on('error', reject);
    });
    socket.write(
      'GET /s/sess-owner/?twinTurn=om_personal_turn HTTP/1.1\r\nHost: edge\r\n'
      + 'cookie: botmux_session=browser-secret\r\n'
      + 'x-botmux-owner-dm-proof: forged-browser-proof\r\n'
      + 'Upgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
    await closed;
    expect(raw).toContain('HTTP/1.1 101 Switching Protocols');
    const delegated = ownerFrontSeen[0]!;
    expect(delegated[TERMINAL_ROUTE_HOP_HEADER]).toBe('1');
    expect(verifyPersonalOwnerDmProof(PEER_SECRET, {
      sessionId: 'sess-owner', turnId: 'om_personal_turn', ownerUnionId: 'on_owner', capability: 'owner',
    }, delegated[TERMINAL_OWNER_DM_PROOF_HEADER] as string)).toBe('owner');
    const workerHeaders = workerSeen[0]!;
    const grant = workerHeaders[TERMINAL_CONTROL_HEADER];
    expect(verifyTerminalControlGrant(OWNER_SECRET, grant as string, 'sess-owner').ok).toBe(true);
    expect(verifyTerminalControlGrant(EDGE_SECRET, grant as string, 'sess-owner').ok).not.toBe(true);
    expect(workerHeaders[TERMINAL_OWNER_DM_PROOF_HEADER]).toBeUndefined();
    expect(workerHeaders.cookie).toBeUndefined();
  });

  it.each(['http', 'upgrade'] as const)('fails closed for an invalid peer proof: %s', async protocol => {
    const { edgePort, workerSeen } = await remoteOwnerFixture(protocol, true);
    let status: number | string;
    if (protocol === 'http') {
      status = (await fetch(`http://127.0.0.1:${edgePort}/s/sess-owner/?twinTurn=om_personal_turn`)).status;
    } else {
      const socket = connect(edgePort, '127.0.0.1');
      let raw = '';
      socket.on('data', chunk => { raw += chunk.toString(); });
      const closed = new Promise<void>((resolve, reject) => {
        socket.on('close', resolve);
        socket.on('error', reject);
      });
      socket.write(
        'GET /s/sess-owner/?twinTurn=om_personal_turn HTTP/1.1\r\nHost: edge\r\n'
        + 'Upgrade: websocket\r\nConnection: Upgrade\r\n'
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      );
      await closed;
      status = raw.includes('403') ? 403 : raw.slice(0, 30);
    }
    expect(status).toBe(403);
    expect(workerSeen).toHaveLength(0);
  });
});
