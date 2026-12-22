import { expect, it } from 'vitest';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parseBytedcliHostApiProxyRoutes } from '../src/core/bytedcli-host-api-proxy.js';
import { redactChildEnv } from '../src/utils/child-env.js';
import { createBytedcliHostApiRunner } from '../src/core/bytedcli-skill-api-transport.js';

it('normalizes and freezes exact host rules without reading process configuration later', () => {
  const routes = parseBytedcliHostApiProxyRoutes(JSON.stringify([{ hostname: 'Service.Example.Test', proxy: 'http://fixture:private@127.0.0.1:9476' }]));
  expect(routes).toEqual([{ hostname: 'service.example.test', proxy: 'http://fixture:private@127.0.0.1:9476' }]);
  expect(Object.isFrozen(routes)).toBe(true);
  expect(Object.isFrozen(routes[0])).toBe(true);
  expect(parseBytedcliHostApiProxyRoutes(undefined)).toEqual([]);
  expect(parseBytedcliHostApiProxyRoutes('')).toEqual([]);
});

it.each([
  'not-json', '{}', '[null]', '[{"hostname":"*.bytedance.net","proxy":"http://relay.test"}]',
  '[{"hostname":"service.example.test.evil/","proxy":"http://relay.test"}]',
  '[{"hostname":"service.test","proxy":"socks5://relay.test"}]',
  '[{"hostname":"service.test","proxy":"http://relay.test/path"}]',
  '[{"hostname":"service.test","proxy":"http://relay.test?secret=private"}]',
  '[{"hostname":"service.test","proxy":"http://relay.test","extra":"private"}]',
  '[{"hostname":"service.test","proxy":"http://relay.test"},{"hostname":"SERVICE.TEST","proxy":"http://other.test"}]',
])('rejects malformed or ambiguous routing without disclosing the value: %s', value => {
  expect(() => parseBytedcliHostApiProxyRoutes(value)).toThrow('invalid host API proxy routes');
  try { parseBytedcliHostApiProxyRoutes(value); } catch (error) { expect(String(error)).not.toContain('private'); }
});

it('keeps host proxy credentials out of CLI child environments', () => {
  expect(redactChildEnv({ BOTMUX_BYTEDCLI_API_PROXY_ROUTES: 'private-route', KEEP: 'yes' }))
    .toEqual({ KEEP: 'yes' });
});

it('a full dedicated CONNECT proxy does not block an unmatched HTTPS request', async () => {
  const root = mkdtempSync(join(tmpdir(), 'host-api-proxy-'));
  const sockets = new Set<import('node:net').Socket>();
  let connections = 0, upstreamCalls = 0;
  const proxy = createHttpServer();
  proxy.on('connect', (_request, socket) => {
    connections++;
    socket.on('error', () => {}); sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.write(connections <= 32 ? 'HTTP/1.1 200 Connection Established\r\n\r\n'
      : 'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    if (connections > 32) socket.end();
  });
  let target: ReturnType<typeof createHttpsServer> | undefined;
  const clients: import('node:net').Socket[] = [];
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(root, 'key'),
      '-out', join(root, 'cert'), '-days', '1', '-subj', '/CN=other.test', '-addext', 'subjectAltName=DNS:other.test'], { stdio: 'ignore' });
    target = createHttpsServer({ key: readFileSync(join(root, 'key')), cert: readFileSync(join(root, 'cert')) }, (_request, response) => {
      upstreamCalls++; response.end('{"success":true,"data":{"reached":true}}');
    });
    await new Promise<void>(resolve => target!.listen(0, '127.0.0.1', resolve));
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxy.address() as AddressInfo).port;
    for (let i = 0; i < 32; i++) clients.push(await new Promise((resolve, reject) => {
      const request = httpRequest({ hostname: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: 'service.example.test:443', agent: false });
      request.once('error', reject); request.once('connect', (response, socket) => {
        if (response.statusCode !== 200) reject(new Error('fixture capacity mismatch'));
        else { socket.on('error', () => {}); resolve(socket); }
      }); request.end();
    }));
    const transport: typeof httpsRequest = ((url: string, options: any, callback: any) => httpsRequest(url, {
      ...options, lookup: (_host: string, lookupOptions: { all?: boolean }, callback: any) =>
        callback(null, lookupOptions.all ? [{ address: '127.0.0.1', family: 4 }] : '127.0.0.1', 4),
    }, callback)) as typeof httpsRequest;
    const runner = createBytedcliHostApiRunner({ SSL_CERT_FILE: join(root, 'cert') }, () => true, transport,
      [{ hostname: 'service.example.test', proxy: `http://127.0.0.1:${proxyPort}` }]);
    const invoke = (url: string) => runner({ descriptor: { url, realm: 'bytecloud', method: 'GET', headers: {} } as any,
      lease: { jwt: 'fixture-private-jwt', realm: 'bytecloud' } as any, signal: AbortSignal.timeout(5_000),
      outputLimitBytes: 4096, onDispatch() {}, reserveOutput: () => true });
    await expect(invoke('https://service.example.test/api/auth/me?view=draft')).rejects.toMatchObject({ code: 'upstream_failed' });
    expect(connections).toBe(33);
    const result = await invoke(`https://other.test:${(target.address() as AddressInfo).port}/api/read`);
    expect(result.exitCode).toBe(0); expect(upstreamCalls).toBe(1); expect(connections).toBe(33);
  } finally {
    for (const socket of [...clients, ...sockets]) socket.destroy();
    target?.closeAllConnections();
    await Promise.all([new Promise<void>(resolve => proxy.close(() => resolve())),
      new Promise<void>(resolve => target ? target.close(() => resolve()) : resolve())]);
    rmSync(root, { recursive: true, force: true });
  }
}, 15_000);
