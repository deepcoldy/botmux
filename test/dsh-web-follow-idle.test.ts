import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { expect, it } from 'vitest';
import { DshGatewayUnavailable, DshWebGateway } from '../src/services/dsh-web-gateway.js';

// A follow stream that opens, delivers one snapshot, then goes silent must be
// torn down by the frame-idle watchdog instead of hanging the serial queue.
it('times out a follow stream that stops delivering frames', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-idle-'));
  const tokenFile = join(directory, 'token');
  writeFileSync(tokenFile, 'A'.repeat(43), { mode: 0o600 });

  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/connect') {
      res.writeHead(302, { location: './api/remote.mux', 'set-cookie': 'dsh-test=peer; HttpOnly' }).end();
      return;
    }
    res.writeHead(404).end();
  });
  const ws = new WebSocketServer({ server, path: '/api/remote.mux' });
  ws.on('connection', peer => {
    peer.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'open') {
        peer.send(JSON.stringify({
          type: 'item', streamId: frame.streamId,
          value: { type: 'snapshot', header: { id: 'session-idle' }, cursor: 0, records: [], hasMore: false },
        }));
        // Intentionally send nothing else: the Host is silently stalled.
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);

  const gateway = await DshWebGateway.connect(base, tokenFile);
  const signal = AbortSignal.timeout(3_000);
  try {
    const follow = gateway.follow('session-idle', signal, false, 60);
    const opening = (await follow.next()).value;
    expect(opening?.type).toBe('snapshot');
    await expect(follow.next()).rejects.toBeInstanceOf(DshGatewayUnavailable);
  } finally {
    gateway.close();
    for (const peer of ws.clients) peer.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
