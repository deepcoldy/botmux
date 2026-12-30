import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createTerminalFrontProxy } from '../src/dashboard/terminal-front-proxy.js';
import { buildStreamingCard } from '../src/im/lark/card-builder.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

function listen(server: Server): Promise<number> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    resolve(typeof address === 'object' && address ? address.port : 0);
  }));
}

describe('personal-substitute owner-DM terminal links', () => {
  it('never serializes bearer capabilities or route-changing controls into the owner card', () => {
    const card = buildStreamingCard(
      { sessionId: 'sess-owner', personalSubstituteOwnerDm: { chatType: 'p2p', senderName: 'Example Sender' } },
      'om_root',
      'https://terminal.example/?viewToken=read-secret',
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
    expect(card).not.toContain('terminal.example');
    expect(card).not.toContain('read-secret');
    expect(card).not.toContain('write-secret');
    expect(card).not.toContain('multi_url');
    for (const action of ['restart', 'compact_session', 'run_card_command', 'session_model_pick', 'set_reasoning_effort']) {
      expect(card).not.toContain(`"action":"${action}"`);
    }
    expect(card.match(/"action":"get_write_link"/g)).toHaveLength(1);
    expect(card).toContain('"action":"stop_turn"');
    expect(card).toContain('"action":"close"');
    expect(card).toContain('"action":"toggle_display"');
    expect(card).toContain('"action":"toggle_keys_panel"');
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
});
