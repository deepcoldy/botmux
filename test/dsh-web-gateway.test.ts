import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import { expect, it } from 'vitest';
import { DshWebSession } from '../src/services/dsh-web-session.js';
import type { DshJournalEvent } from '../src/services/dsh-web-gateway.js';

it.skipIf(process.platform === 'win32').each([false, true])('reconciles a Gateway disconnect (ACK without journal: %s)', async ackWithoutJournal => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-gateway-'));
  const tokenFile = join(directory, 'token');
  const token = 'A'.repeat(43);
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const sessionId = 'session-gateway-test';
  const journal: Array<{ type: 'event'; event: DshJournalEvent }> = [];
  const append = (type: string, data: Record<string, unknown>) => {
    journal.push({ type: 'event', event: { seq: journal.length, type, data } });
  };
  let submitted = 0;
  let historyReads = 0;
  let connections = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/connect') {
      if (url.searchParams.get('token') !== token || url.searchParams.get('interactions') !== 'none') {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(302, { location: './api/remote.mux', 'set-cookie': 'dsh-test=peer; HttpOnly' }).end();
      return;
    }
    if (req.headers.cookie !== 'dsh-test=peer') { res.writeHead(401).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const request = body.payload.args.request;
    const result = (value: unknown) => res.end(JSON.stringify({ rpcId: body.rpcId, result: { ok: true, value } }));
    switch (url.pathname) {
      case '/api/session/state':
        return result({ cursor: journal.length - 1 });
      case '/api/session/projections':
        return result({ values: { workingDirectory: directory } });
      case '/api/session/events':
        historyReads++;
        return result({ cursor: request.throughSeq, hasMore: false, records: journal.slice(0, request.beforeSeq) });
      case '/api/session/prompt': {
        submitted++;
        if (ackWithoutJournal && submitted === 1) {
          result({ accepted: true });
          setImmediate(() => { for (const peer of ws.clients) peer.terminate(); });
          return;
        }
        const message = { id: 'input-1', source: { rpcId: request.requestId } };
        append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] });
        append('turn/start', { turn: 1 });
        append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
        append('user/message', message);
        append('assistant/message', { message: { content: [{ type: 'text', text: 'already executed' }] } });
        append('turn/end', { turn: 1, reason: { kind: 'completed' } });
        for (const peer of ws.clients) peer.terminate();
        req.socket.destroy();
        return;
      }
      default: res.writeHead(404).end();
    }
  });
  const ws = new WebSocketServer({ server, path: '/api/remote.mux' });
  ws.on('connection', (peer, request) => {
    if (request.headers.cookie !== 'dsh-test=peer') { peer.terminate(); return; }
    connections++;
    peer.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      if (frame.type !== 'open' || frame.endpoint !== 'session/follow') return;
      peer.send(JSON.stringify({ type: 'item', streamId: frame.streamId, value: {
        type: 'snapshot', header: { id: sessionId }, cursor: journal.length - 1,
        records: journal.slice(-2), hasMore: journal.length > 2,
      } }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const session = new DshWebSession({ base: new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`),
    tokenFile, sessionId, cwd: directory, canCreate: false });
  try {
    expect(await session.initialize()).toBe(true);
    const output: DshJournalEvent[] = [];
    expect(await session.prompt({ requestId: 'turn-1', content: 'test', signal: AbortSignal.timeout(4_000),
      event: event => output.push(event) })).toBe('completed');
    expect(submitted).toBe(ackWithoutJournal ? 2 : 1);
    expect(connections).toBe(ackWithoutJournal ? 3 : 2);
    expect(historyReads).toBe(1);
    expect(output.map(event => event.type)).toEqual(['assistant/message', 'turn/end']);
  } finally {
    session.close();
    for (const peer of ws.clients) peer.terminate();
    await new Promise<void>(resolve => ws.close(() => resolve()));
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
