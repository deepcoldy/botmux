import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getJson, postJson } from '../src/platform/platform-http.js';

let server: Server;
let origin: string;

beforeEach(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"text":"');
      res.write('x'.repeat(1024));
      res.end('"}');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});

describe('platform HTTP optional response ceiling', () => {
  it('preserves the default unlimited compatibility behavior', async () => {
    const response = await getJson(`${origin}/default`);
    expect(response.status).toBe(200);
    expect((response.json as { text: string }).text).toHaveLength(1024);
  });

  it.each(['GET', 'POST'] as const)('rejects an over-limit %s response and closes the request', async method => {
    const call = method === 'GET'
      ? getJson(`${origin}/limited`, { maxResponseBytes: 64 })
      : postJson(`${origin}/limited`, {}, { maxResponseBytes: 64 });
    await expect(call).rejects.toThrow('response_too_large');
  });
});
