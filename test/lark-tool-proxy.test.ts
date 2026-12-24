import { readFileSync, statSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { createConnection, createServer as createNetServer, type Server, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { createHostedLarkClient } from '../src/im/lark/hosted/hosted-client-factory.js';
import {
  buildLarkToolProxyOpenSslArgs,
  executeHostedLarkToolRequest,
  parseLarkToolProxyPorts,
  startLarkToolProxy,
  validateLarkToolProxyRequest,
  type LarkToolProxyRequest,
  type LarkToolProxyResponse,
} from '../src/core/lark-tool-proxy.js';
import { startMockStack, HOSTED_APP_ID, HOSTED_BOT_ID, HOSTED_HBT, HOSTED_GENERATION, HOSTED_INCARNATION,
  type MockStack } from './helpers/hosted-edge-mock.js';

async function getThroughProxy(env: NodeJS.ProcessEnv, caPem: string): Promise<{ status: number; body: string }> {
  const proxyUrl = new URL(env.LARKSUITE_CLI_PROXY_ADDRESS!);
  const tunnel = await new Promise<Socket>((resolve, reject) => {
    const sock = createConnection({ host: proxyUrl.hostname, port: Number(proxyUrl.port) }, () => {
      sock.write('CONNECT open.feishu.cn:443 HTTP/1.1\r\nHost: open.feishu.cn:443\r\n\r\n');
    });
    let head = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      sock.removeListener('data', onData);
      const statusLine = head.subarray(0, head.indexOf('\r\n')).toString('utf8');
      if (!statusLine.startsWith('HTTP/1.1 200')) {
        sock.destroy();
        reject(new Error('CONNECT failed: ' + statusLine));
        return;
      }
      resolve(sock);
    };
    sock.on('data', onData);
    sock.once('error', reject);
  });

  const tlsSocket = tlsConnect({
    socket: tunnel,
    servername: 'open.feishu.cn',
    ca: caPem,
    rejectUnauthorized: true,
  });
  await new Promise<void>((resolve, reject) => {
    tlsSocket.once('secureConnect', () => resolve());
    tlsSocket.once('error', reject);
  });

  const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpsRequest({
      hostname: 'open.feishu.cn',
      port: 443,
      path: '/open-apis/im/v1/chats?page_size=1',
      method: 'GET',
      createConnection: () => tlsSocket,
      headers: {
        Host: 'open.feishu.cn',
        Authorization: 'Bearer ' + env.LARKSUITE_CLI_TENANT_ACCESS_TOKEN,
        Connection: 'close',
      },
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.once('error', reject);
    req.end();
  });
  return response;
}

const okForward = async (): Promise<LarkToolProxyResponse> => ({
  status: 200, headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ code: 0, data: { ok: true } })).toString('base64'),
});

function listenOn(port: number): Promise<Server | undefined> {
  return new Promise(resolve => {
    const server = createNetServer();
    server.once('error', () => resolve(undefined));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
const closeServer = (server: Server) => new Promise<void>(r => server.close(() => r()));

/** A run of `count` loopback ports that are free right now. */
async function freePortRange(count: number): Promise<number[]> {
  for (let attempt = 0; attempt < 50; attempt++) {
    const base = 20_000 + Math.floor(Math.random() * 20_000);
    const ports = Array.from({ length: count }, (_, i) => base + i);
    const servers = await Promise.all(ports.map(listenOn));
    await Promise.all(servers.filter((s): s is Server => !!s).map(closeServer));
    if (servers.every(Boolean)) return ports;
  }
  throw new Error('no free loopback port range');
}

/** Ports of `ports` that something is listening on. */
async function busyPorts(ports: readonly number[]): Promise<number[]> {
  const busy: number[] = [];
  for (const port of ports) {
    const server = await listenOn(port);
    if (server) await closeServer(server); else busy.push(port);
  }
  return busy;
}

let stack: MockStack | undefined;
afterEach(async () => { await stack?.stop(); stack = undefined; });
describe('hosted native CLI proxy boundary', () => {
  it.each([
    { path: 'https://attacker.example/open-apis/im/v1/chats' },
    { path: '/open-apis/../../oauth/v3/token' },
    { path: '/open-apis/%2e%2e/oauth/v3/token' },
    { path: '/open-apis/spike/%252e%252e/oauth/v3/token' },
    { path: '/open-apis/im%2fv1/chats' },
    { path: '/open-apis/im\\v1/chats' },
    { path: '/open-apis/auth/v3/tenant_access_token%5finternal' },
    { path: '/open-apis/auth/v3/tenant_access_token%5Finternal' },
    { path: '/open-apis/auth/v3/%74enant_access_token/internal' },
    { path: '/open-apis/auth/v3/tenant_access_token%255finternal' },
    { path: '/open-apis/auth/v3/tenant_access_token%zzinternal' },
    { path: '/open-apis/auth/v3/tenant_access_token%c0%afinternal' },
    { headers: { authorization: 'Bearer caller-token' } },
    { headers: { cookie: 'session=caller' } },
    { body: 'bad-base64' },
    { method: 'CONNECT' },
  ])('rejects a request that crosses the hosted API boundary: %j', extra => {
    expect(() => validateLarkToolProxyRequest({ method: 'GET', path: '/open-apis/im/v1/chats', headers: {}, body: '', ...extra })).toThrow();
  });
  it('preserves real hosted adapter HTTP status and bytes without a tenant-token exchange', async () => {
    stack = await startMockStack();
    const originalExchanges = [...stack.tokenExchanges];
    const client = createHostedLarkClient({ appId: HOSTED_APP_ID, platformUrl: stack.edgeBase, hostedBotId: HOSTED_BOT_ID,
      credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
      generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }), allowLoopbackHttp: true });
    const result = await executeHostedLarkToolRequest(client, { method: 'GET', path: '/open-apis/im/v1/chats/oc_fixture', headers: {}, body: '' });
    expect(result.status).toBe(200);
    expect(JSON.parse(Buffer.from(result.body, 'base64').toString()).code).toBe(0);
    expect(stack.tokenExchanges).toEqual(originalExchanges);
    expect(stack.requests.filter(r => r.role === 'machine->edge')).toHaveLength(1);
  });
  it('uses the canonical form only for validation and forwards the original encoded business path', async () => {
    stack = await startMockStack();
    const client = createHostedLarkClient({ appId: HOSTED_APP_ID, platformUrl: stack.edgeBase, hostedBotId: HOSTED_BOT_ID,
      credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
      generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }), allowLoopbackHttp: true });
    const result = await executeHostedLarkToolRequest(client, { method: 'GET', path: '/open-apis/spike/%71uery-echo', headers: {}, body: '' });
    // The mock upstream deliberately does not decode this unknown route; its 404
    // proves that validation did not rewrite the forwarded business path.
    expect(result.status).toBe(404);
    expect(stack.requests.filter(r => r.role === 'machine->edge').map(r => r.path)).toEqual([
      `/v1/machine/hosted-bots/${HOSTED_APP_ID}/lark-proxy/open-apis/spike/%71uery-echo`,
    ]);
  });
  it('explicitly requests named_curve encoding when generating the ephemeral EC certificate', () => {
    const args = buildLarkToolProxyOpenSslArgs('/tmp/openssl.cnf', '/tmp/key.pem', '/tmp/cert.pem');
    const pkeyOpts: string[] = [];
    for (let i = 0; i < args.length - 1; i++) {
      if (args[i] === '-pkeyopt') pkeyOpts.push(args[i + 1]);
    }
    expect(pkeyOpts).toContain('ec_paramgen_curve:P-256');
    expect(pkeyOpts).toContain('ec_param_enc:named_curve');
  });
  it('preserves an outcome-unknown response status and structured body through the local proxy', async () => {
    const envelope = { code: -1, error: 'owner_document_edit_upstream_ambiguous',
      data: { outcome: 'unknown', retry: 'verify_revision_first' } };
    const proxy = await startLarkToolProxy({
      brand: 'feishu',
      forward: async () => ({ status: 409, headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(envelope)).toString('base64') }),
    });
    try {
      const response = await getThroughProxy(proxy.env, readFileSync(proxy.env.LARKSUITE_CLI_CA_PATH!, 'utf8'));
      expect(response.status).toBe(409);
      expect(JSON.parse(response.body)).toEqual(envelope);
    } finally {
      await proxy.close();
    }
  });
  it('starts a real HTTPS CONNECT proxy with an RFC 5480 named-curve EC certificate and forwards requests', async () => {
    const forwarded: LarkToolProxyRequest[] = [];
    const proxy = await startLarkToolProxy({
      brand: 'feishu',
      forward: async request => {
        forwarded.push(request);
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: Buffer.from(JSON.stringify({ code: 0, data: { ok: true } })).toString('base64'),
        };
      },
    });
    try {
      if (process.platform !== 'win32') {
        expect(statSync(proxy.env.LARKSUITE_CLI_CA_PATH!).mode & 0o777).toBe(0o600);
      }
      const caPem = readFileSync(proxy.env.LARKSUITE_CLI_CA_PATH!, 'utf8');
      const certDer = Buffer.from(caPem.replace(/-----[^-]+-----|\s+/g, ''), 'base64');
      // RFC 5480 AlgorithmIdentifier: SEQUENCE { OID id-ecPublicKey (1.2.840.10045.2.1), OID prime256v1 (1.2.840.10045.3.1.7) }
      const namedCurveSpkiAlgId = Buffer.from('301306072a8648ce3d020106082a8648ce3d030107', 'hex');
      expect(certDer.includes(namedCurveSpkiAlgId)).toBe(true);

      const response = await getThroughProxy(proxy.env, caPem);

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ code: 0, data: { ok: true } });
      expect(forwarded).toHaveLength(1);
      expect(forwarded[0].method).toBe('GET');
      expect(forwarded[0].path).toBe('/open-apis/im/v1/chats?page_size=1');
    } finally {
      await proxy.close();
    }
  });
});

describe('hosted native CLI proxy loopback ports', () => {
  it('parses an opt-in port range and rejects values a sandbox rule could not match', () => {
    expect(parseLarkToolProxyPorts(undefined)).toBeUndefined();
    expect(parseLarkToolProxyPorts('')).toBeUndefined();
    expect(parseLarkToolProxyPorts('49200-49203')).toEqual([49200, 49201, 49202, 49203]);
    expect(parseLarkToolProxyPorts(' 49200 - 49201 ')).toEqual([49200, 49201]);
    for (const bad of ['49200', '49201-49200', '49200-49200', '0-3', '65535-65536', 'a-b', '1-2000', '49200,49201']) {
      expect(() => parseLarkToolProxyPorts(bad), bad).toThrow(/BOTMUX_LARK_TOOL_PROXY_PORTS/);
    }
  });
  it('binds both listeners inside the configured range and still forwards requests', async () => {
    const ports = await freePortRange(4);
    const proxy = await startLarkToolProxy({ brand: 'feishu', forward: okForward, ports });
    try {
      const proxyPort = Number(new URL(proxy.env.LARKSUITE_CLI_PROXY_ADDRESS!).port);
      expect(ports).toContain(proxyPort);
      const busy = await busyPorts(ports);
      expect(busy).toHaveLength(2);
      expect(busy).toContain(proxyPort);
      const response = await getThroughProxy(proxy.env, readFileSync(proxy.env.LARKSUITE_CLI_CA_PATH!, 'utf8'));
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toEqual({ code: 0, data: { ok: true } });
    } finally {
      await proxy.close();
    }
    expect(await busyPorts(ports)).toEqual([]);
  });
  it('skips ports already in use, so concurrent calls share one range', async () => {
    const ports = await freePortRange(5);
    const occupied = (await listenOn(ports[0]))!;
    const first = await startLarkToolProxy({ brand: 'feishu', forward: okForward, ports });
    const second = await startLarkToolProxy({ brand: 'feishu', forward: okForward, ports });
    try {
      const proxyPorts = [first, second].map(p => Number(new URL(p.env.LARKSUITE_CLI_PROXY_ADDRESS!).port));
      expect(proxyPorts.every(port => ports.slice(1).includes(port))).toBe(true);
      expect(new Set(proxyPorts).size).toBe(2);
      expect(await busyPorts(ports)).toEqual(ports);
      for (const proxy of [first, second]) {
        const response = await getThroughProxy(proxy.env, readFileSync(proxy.env.LARKSUITE_CLI_CA_PATH!, 'utf8'));
        expect(response.status).toBe(200);
      }
    } finally {
      await first.close(); await second.close(); await closeServer(occupied);
    }
  });
  it('fails with a distinct error when every port in the range is taken', async () => {
    const ports = await freePortRange(2);
    const occupied = (await listenOn(ports[1]))!;
    try {
      await expect(startLarkToolProxy({ brand: 'feishu', forward: okForward, ports }))
        .rejects.toThrow('lark_tool_hosted_proxy_ports_exhausted');
      expect(await busyPorts(ports)).toEqual([ports[1]]);
    } finally {
      await closeServer(occupied);
    }
  });
});
