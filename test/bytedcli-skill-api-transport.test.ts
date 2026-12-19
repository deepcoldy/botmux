import { afterEach, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliExecutor, redactBytedcliOutput } from '../src/core/bytedcli-executor.js';
import { createBytedcliHostApiRunner, BYTEDCLI_ERROR_BODY_TIMEOUT_MS, extractExactCodeSignals } from '../src/core/bytedcli-skill-api-transport.js';
import { BytedcliBrokerError } from '../src/core/bytedcli-broker-process.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { parseBytedcliExecResponse } from '../src/cli/bytedcli-exec-protocol.js';
const PREFIXED_JWT = 'ERR_eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwcm9iZSJ9.c2ln';
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
it('routes only the exact service host before dispatch while retaining ordinary proxy exclusions', async () => {
 const seen: Array<{ url: string; proxy: string }> = [];
 const server = createServer((_request, response) => response.end('{"success":true,"data":{}}'));
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const port = (server.address() as any).port;
 const transport: any = (url: string, options: any, callback: any) => {
  seen.push({ url, proxy: options.agent.getProxyForUrl(url) });
  return httpRequest({ hostname: '127.0.0.1', port, signal: options.signal }, callback);
 };
 const routes = [{ hostname: 'service.example.test', proxy: 'http://selfdo-proxy.test:9476' }];
 const runner = createBytedcliHostApiRunner({ HTTPS_PROXY: 'http://ordinary.test:8118', NO_PROXY: '.example.test,.bytedance.net,open.feishu.cn' }, () => true, transport, routes);
 routes[0].proxy = 'http://changed.test:9';
 vi.stubEnv('HTTPS_PROXY', 'http://ambient.test:9');
 try {
  for (const host of ['service.example.test', 'SERVICE.EXAMPLE.TEST', 'service.example.test.evil.test', 'api.service.example.test', 'gateway.example.test', 'bits.bytedance.net', 'open.feishu.cn', 'external.test']) {
   await runner({ descriptor: { url: `https://${host}/api/read`, realm: 'bytecloud', method: 'GET', headers: {} } as any,
    lease: { jwt: 'fixture-jwt', realm: 'bytecloud' } as any, signal: new AbortController().signal,
    outputLimitBytes: 4096, onDispatch() {}, reserveOutput: () => true });
  }
  expect(seen.map(row => row.proxy)).toEqual(['http://selfdo-proxy.test:9476', 'http://selfdo-proxy.test:9476',
   'http://ordinary.test:8118', '', '', '', '', 'http://ordinary.test:8118']);
 } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
it.each(['success', 'redirect', 'too-large', 'stale'])('fixed HTTP fake traverses actual executor boundaries: %s', async mode => {
 const seen: any[] = [], audits: any[] = []; let current = true;
 const server = createServer((req,res) => {
  let body='';req.on('data', chunk=>body+=chunk);req.on('end',()=>{
   seen.push({method:req.method,path:req.url,headers:req.headers,body:JSON.parse(body)});
   if(mode==='redirect'){res.writeHead(302,{location:'https://untrusted.invalid'});res.end();}
   else if(mode==='too-large')res.end('x'.repeat(8192));
   else {if(mode==='stale')current=false;res.end(JSON.stringify({code:0,data:{value:'lease-secret',authorization:'unsafe'}}));}
  });
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=(server.address() as any).port;
 const root=mkdtempSync(join(tmpdir(),'skill-http-'));roots.push(root);
 const urls:string[]=[], proxies:string[]=[];
 const transport:any=(url:string,options:any,callback:any)=>{urls.push(url);proxies.push(options.agent.getProxyForUrl(url));
  return httpRequest({hostname:'127.0.0.1',port,path:new URL(url).pathname,method:options.method,headers:options.headers,signal:options.signal},callback);};
 const hostApi=createBytedcliHostApiRunner({HTTPS_PROXY:'http://frozen.test:8080'},()=>current,transport);
 vi.stubEnv('HTTPS_PROXY','http://evil.test:9');
 const lease:any={jwt:'lease-secret',kind:'actor',region:'cn',source:'local',accountFingerprint:'sha256:actor',expiresAt:Date.now()+120000,stillCurrent:async()=>undefined};
 const executor=new BytedcliExecutor({privateRoot:root,trustedCli:async()=>{throw new Error('native forbidden');},leases:{actor:async()=>lease,machine:async()=>lease},audit:{append:async row=>{audits.push(row);}},hostApi});
 try {
  const parsed=parseBytedcliOperation(['--json','skill-api','bits.release.owner.update','--request','{"ticketId":"123","version":"1","releaseApprovers":["alice"]}']);
  const operation={...parsed,outputLimitBytes:4096};
  const request:any={requestId:'request',operation,authority:{daemonBootId:'b',botAppId:'a',sessionId:'s',turnId:'t',workerGeneration:1,dispatchAttempt:1,policyFingerprint:'p',actor:{verifiedEmail:'a@fake.test',credentialOpenId:'ou_a',source:'local'},recheck:async()=>undefined}};
  const result=await executor.execute(request);
  expect(result.outcome).toBe(mode==='success'?'completed':'write_outcome_unknown');
  if (mode === 'too-large') expect(result.failureCode).toBe('output_limit');
  expect(audits[0]).toMatchObject({phase:'intent',effect:'write'});
  expect(seen).toHaveLength(1);expect(seen[0]).toMatchObject({method:'PUT',path:'/api/v1/cd/release_ticket/123',body:{version:'1',releaseApprovers:['alice']}});
  expect(urls).toEqual(['https://bits.bytedance.net/api/v1/cd/release_ticket/123']);expect(proxies).toEqual(['http://frozen.test:8080']);
  expect(Buffer.from(result.stdoutBase64,'base64').toString()).not.toContain('lease-secret');
  await executor.execute(request);expect(seen).toHaveLength(1);
 }finally{await executor.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

it('returns an SSE continuation when the host deliberately closes the bounded stream', async () => {
 vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
 const frame = 'data: {"value":"ok"}\n\n';
 const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(frame); });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const port = (server.address() as any).port;
 let received!: () => void;
 const gotFrame = new Promise<void>(resolve => { received = resolve; });
 const transport: any = (_url: string, options: any, callback: any) => httpRequest({
  hostname: '127.0.0.1', port, method: options.method, headers: options.headers, signal: options.signal,
 }, response => { callback(response); response.once('data', () => received()); });
 const runner = createBytedcliHostApiRunner({}, () => true, transport);
 try {
  const running = runner({ descriptor: { id: 'skill-api.custom.events', effect: 'read', realm: 'bytecloud', method: 'GET', url: 'https://api.example.test/events', headers: {}, responseMode: 'sse' },
   lease: { jwt: 'lease-secret', realm: 'bytecloud' } as any, signal: new AbortController().signal,
   outputLimitBytes: 4096, reserveOutput: () => true, onDispatch: () => {} });
  const finished = running.then(result => ({ result: JSON.parse(result.stdout.toString('utf8')) }), error => ({ error }));
  await gotFrame; await vi.advanceTimersByTimeAsync(15000);
  expect(await finished).toEqual({ result: { status: 'success', data: { events: frame, continued: true } } });
 } finally { vi.useRealTimers(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

it.each([
 { name: 'business failure with HTTP 200', status: 200, body: { success: false, code: 0, error: { code: 'RESOURCE_FORBIDDEN', message: 'lease-secret' } }, logId: '20261215123055A65CBE1E4AAA9D19B474', want: { httpStatus: 200, businessCode: 'RESOURCE_FORBIDDEN', logId: '20261215123055A65CBE1E4AAA9D19B474' } },
 { name: 'HTTP failure with a JSON error', status: 403, body: { error: { code: 'ACCESS_DENIED' } }, logId: 'upstream-request-123', want: { httpStatus: 403, businessCode: 'ACCESS_DENIED', logId: 'upstream-request-123' } },
 { name: 'numeric business error', status: 200, body: { code: 600013 }, logId: 'numeric-request', want: { httpStatus: 200, businessCode: '600013', logId: 'numeric-request' } },
 { name: 'non-JSON response', status: 502, body: '<html>lease-secret</html>', logId: 'gateway-request', want: { httpStatus: 502, logId: 'gateway-request' } },
 { name: 'credential in metadata', status: 503, body: { error: { code: 'lease-secret' } }, logId: 'lease-secret', want: { httpStatus: 503 } },
 { name: 'untrusted metadata shapes', status: 503, body: { error: { code: 'ACCESS_DENIED\nBearer hidden' } }, logId: 'https://unsafe.invalid/token', want: { httpStatus: 503 } },
 { name: 'read operation failure', status: 403, body: { error: { code: 'ACCESS_DENIED' } }, logId: 'read-request', want: { httpStatus: 403, businessCode: 'ACCESS_DENIED', logId: 'read-request' }, read: true },
 { name: 'error status with success-shaped body stays failed', status: 500, body: { ok: true, data: { ticketId: '123' } }, logId: 'status-success-shape', want: { httpStatus: 500, logId: 'status-success-shape' } },
 { name: 'top-level error_code business failure on HTTP 200', status: 200, body: { error_code: 600013, message: 'upstream denied' }, logId: 'error-code-log', want: { httpStatus: 200, businessCode: '600013', logId: 'error-code-log' } },
 { name: 'numeric-string code business failure on HTTP 200', status: 200, body: { code: '600013' }, logId: 'string-code-log', want: { httpStatus: 200, businessCode: '600013', logId: 'string-code-log' } },
 { name: 'non-integer numeric code still fails closed', status: 200, body: { code: 1.5 }, logId: 'float-code-log', want: { httpStatus: 200, businessCode: '1.5', logId: 'float-code-log' } },
 { name: 'unsafe integer code still fails closed', status: 200, body: { code: 9007199254740992 }, logId: 'big-code-log', want: { httpStatus: 200, businessCode: '9007199254740992', logId: 'big-code-log' } },
 { name: 'non-integer error_code still fails closed', status: 200, body: { error_code: 1.5 }, logId: 'float-ec-log', want: { httpStatus: 200, businessCode: '1.5', logId: 'float-ec-log' } },
 { name: 'negative numeric-string code fails', status: 200, body: { code: '-1' }, logId: 'neg-code-log', want: { httpStatus: 200, businessCode: '-1', logId: 'neg-code-log' } },
 { name: 'decimal numeric-string code fails', status: 200, body: { code: '1.5' }, logId: 'dec-code-log', want: { httpStatus: 200, businessCode: '1.5', logId: 'dec-code-log' } },
 { name: 'negative numeric-string error_code fails', status: 200, body: { error_code: '-1' }, logId: 'neg-ec-log', want: { httpStatus: 200, businessCode: '-1', logId: 'neg-ec-log' } },
 { name: 'exponent numeric-string code fails', status: 200, body: { code: '2e3' }, logId: 'exp-code-log', want: { httpStatus: 200, businessCode: '2e3', logId: 'exp-code-log' } },
 { name: 'exponent numeric-string error_code fails', status: 200, body: { error_code: '2e3' }, logId: 'exp-ec-log', want: { httpStatus: 200, businessCode: '2e3', logId: 'exp-ec-log' } },
 { name: 'leading-dot nonzero string code fails', status: 200, body: { code: '.5' }, logId: 'dot5-code-log', want: { httpStatus: 200, logId: 'dot5-code-log' } },
 { name: 'leading-dot nonzero string error_code fails', status: 200, body: { error_code: '.5' }, logId: 'dot5-ec-log', want: { httpStatus: 200, logId: 'dot5-ec-log' } },
 { name: 'nonzero error_code wins over success code 0', status: 200, body: { code: 0, error_code: 600013 }, logId: 'mixed-code-log', want: { httpStatus: 200, businessCode: '600013', logId: 'mixed-code-log' } },
 { name: 'nonzero error_code wins over nested success code 0', status: 200, body: { error: { code: 0 }, error_code: 600013 }, logId: 'mixed-nested-log', want: { httpStatus: 200, businessCode: '600013', logId: 'mixed-nested-log' } },
 { name: 'long decimal just above 200 is not success', status: 200, body: { code: '200.0000000000000000001' }, logId: 'dec200p1-log', want: { httpStatus: 200, businessCode: '200.0000000000000000001', logId: 'dec200p1-log' } },
 { name: 'long decimal just below 200 is not success', status: 200, body: { code: '199.9999999999999999999' }, logId: 'dec199-log', want: { httpStatus: 200, businessCode: '199.9999999999999999999', logId: 'dec199-log' } },
 { name: 'tiny nonzero decimal that underflows Number is still failure', status: 200, body: { error_code: '0.000000000000000000001' }, logId: 'tiny-ec-log', want: { httpStatus: 200, businessCode: '0.000000000000000000001', logId: 'tiny-ec-log' } },
 { name: 'prefixed JWT business code is stripped', status: 200, body: { success: false, error: { code: PREFIXED_JWT } }, logId: 'prefix-jwt-log', want: { httpStatus: 200, logId: 'prefix-jwt-log' } },
])('retains safe upstream diagnostics through executor and audit: $name', async fixture => {
 let calls = 0;
 const audits: any[] = [];
 const server = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
   calls++;
   res.writeHead(fixture.status, { 'x-tt-logid': fixture.logId });
   res.end(typeof fixture.body === 'string' ? fixture.body : JSON.stringify(fixture.body));
  });
 });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 const port = (server.address() as any).port;
 const transport: any = (url: string, options: any, callback: any) => httpRequest({
  hostname: '127.0.0.1', port, path: new URL(url).pathname, method: options.method,
  headers: options.headers, signal: options.signal,
 }, callback);
 const root = mkdtempSync(join(tmpdir(), 'skill-diagnostics-')); roots.push(root);
 const lease: any = { jwt: 'lease-secret', kind: 'actor', region: 'cn', source: 'local', accountFingerprint: 'sha256:actor', expiresAt: Date.now() + 120000, stillCurrent: async () => undefined };
 const executor = new BytedcliExecutor({ privateRoot: root,
  trustedCli: async () => { throw new Error('native forbidden'); },
  leases: { actor: async () => lease, machine: async () => ({ ...lease, kind: 'machine', source: 'machine' }) },
  audit: { append: async row => { audits.push(row); } },
  hostApi: createBytedcliHostApiRunner({}, () => true, transport),
 });
 const request: any = { requestId: 'diagnostic-request',
  operation: parseBytedcliOperation('read' in fixture && fixture.read
   ? ['--json', 'skill-api', 'bits.release.get', '--request', '{"ticketId":"123"}']
   : ['--json', 'skill-api', 'bits.release.owner.update', '--request', '{"ticketId":"123","version":"1","releaseApprovers":["alice"]}']),
  authority: { daemonBootId: 'b', botAppId: 'a', sessionId: 's', turnId: 't', workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'p', actor: { verifiedEmail: 'a@fake.test', credentialOpenId: 'ou_a', source: 'local' }, recheck: async () => undefined },
 };
 try {
  const result = parseBytedcliExecResponse(await executor.execute(request));
  const read = 'read' in fixture && fixture.read;
  expect(result).toMatchObject(read
   ? { outcome: 'rejected', errorCode: 'upstream_failed', upstream: fixture.want, exitCode: 77 }
   : { outcome: 'write_outcome_unknown', errorCode: 'write_outcome_unknown', failureCode: 'upstream_failed', upstream: fixture.want, exitCode: 77 });
  expect(result.upstream).toEqual(fixture.want);
  expect(result.stdoutBase64).toBe('');
  expect(audits.at(-1)).toMatchObject({ phase: 'result', outcome: read ? 'rejected' : 'write_outcome_unknown', upstream: fixture.want });
  if (!read) expect(audits.at(-1).failureCode).toBe('upstream_failed');
  expect(JSON.stringify([result, audits])).not.toContain('lease-secret');
  expect(JSON.stringify([result, audits])).not.toContain('hidden');
  expect(JSON.stringify([result, audits])).not.toContain('unsafe.invalid');
  expect(JSON.stringify([result, audits])).not.toContain(PREFIXED_JWT);
  expect(await executor.execute(request)).toEqual(result);
  expect(calls).toBe(1);
 } finally {
  await executor.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
 }
});

it('fails a stalled non-2xx error body fast with header diagnostics', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  let gotByte: () => void = () => {};
  const byteReceived = new Promise<void>(resolve => { gotByte = resolve; });
  const server = createServer((_req, res) => {
    res.writeHead(502, { 'x-tt-logid': 'stalled-logid' });
    res.write(Buffer.from('x'));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as any).port;
  const transport: any = (_url: string, options: any, callback: any) => httpRequest({
    hostname: '127.0.0.1', port, path: '/api', method: options.method, headers: options.headers, signal: options.signal,
  }, response => { callback(response); response.once('data', () => gotByte()); });
  const root = mkdtempSync(join(tmpdir(), 'skill-stall-')); roots.push(root);
  const audits: any[] = [];
  const lease: any = { jwt: 'lease-secret', kind: 'actor', region: 'cn', source: 'local', accountFingerprint: 'sha256:actor', expiresAt: Date.now() + 120000, stillCurrent: async () => undefined };
  const executor = new BytedcliExecutor({ privateRoot: root, trustedCli: async () => { throw new Error('native forbidden'); },
    leases: { actor: async () => lease, machine: async () => lease }, audit: { append: async row => { audits.push(row); } },
    hostApi: createBytedcliHostApiRunner({}, () => true, transport) });
  const operation = { ...parseBytedcliOperation(['--json', 'skill-api', 'bits.release.owner.update', '--request', '{"ticketId":"123","version":"1","releaseApprovers":["alice"]}']), outputLimitBytes: 4096, timeoutMs: 120000 };
  const request: any = { requestId: 'stall-request', operation, authority: { daemonBootId: 'b', botAppId: 'a', sessionId: 's', turnId: 't', workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'p', actor: { verifiedEmail: 'a@fake.test', credentialOpenId: 'ou_a', source: 'local' }, recheck: async () => undefined } };
  try {
    const pending = executor.execute(request);
    await byteReceived;
    await vi.advanceTimersByTimeAsync(BYTEDCLI_ERROR_BODY_TIMEOUT_MS + 1);
    const result = parseBytedcliExecResponse(await pending);
    expect(result).toMatchObject({ outcome: 'write_outcome_unknown', errorCode: 'write_outcome_unknown', failureCode: 'upstream_failed', upstream: { httpStatus: 502, logId: 'stalled-logid' }, exitCode: 77 });
    expect(audits.at(-1)).toMatchObject({ phase: 'result', outcome: 'write_outcome_unknown', failureCode: 'upstream_failed', upstream: { httpStatus: 502, logId: 'stalled-logid' } });
  } finally {
    vi.useRealTimers();
    await executor.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('strips lease-secret-shaped metadata at the executor redaction layer even past the transport', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skill-redact-')); roots.push(root);
  const audits: any[] = [];
  const lease: any = { jwt: 'lease-secret', kind: 'actor', region: 'cn', source: 'local', accountFingerprint: 'sha256:actor', expiresAt: Date.now() + 120000, stillCurrent: async () => undefined };
  const hostApi: any = async (input: any) => { input.onDispatch(); throw new BytedcliBrokerError('upstream_failed', { httpStatus: 500, businessCode: 'prefix-lease-secret' }); };
  const executor = new BytedcliExecutor({ privateRoot: root, trustedCli: async () => { throw new Error('native forbidden'); },
    leases: { actor: async () => lease, machine: async () => lease }, audit: { append: async row => { audits.push(row); } }, hostApi });
  const operation = parseBytedcliOperation(['--json', 'skill-api', 'bits.release.owner.update', '--request', '{"ticketId":"123","version":"1","releaseApprovers":["alice"]}']);
  const request: any = { requestId: 'redact-request', operation, authority: { daemonBootId: 'b', botAppId: 'a', sessionId: 's', turnId: 't', workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'p', actor: { verifiedEmail: 'a@fake.test', credentialOpenId: 'ou_a', source: 'local' }, recheck: async () => undefined } };
  try {
    const result = parseBytedcliExecResponse(await executor.execute(request));
    expect(result.failureCode).toBe('upstream_failed');
    expect(JSON.stringify([result, audits])).not.toContain('lease-secret');
  } finally {
    await executor.close();
  }
});

it('redacts a JWT even when a prefix is glued to the header segment', () => {
  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwcm9iZSJ9.c2ln';
  // Underscore is a word character, so the `\b` in maskCredentialShapes does
  // not fire on `ERR_<jwt>`; the unanchored JWS pass must catch it.
  const underscore = redactBytedcliOutput(Buffer.from(`ERR_${token}`), []).toString('utf8');
  expect(underscore).not.toContain(token);
  expect(underscore).toContain('[REDACTED]');
  for (const text of [`prefix-${token}`, token]) {
    const out = redactBytedcliOutput(Buffer.from(text), []).toString('utf8');
    expect(out).not.toContain(token);
    expect(out).toMatch(/\[REDACTED\]|‹hidden›/);
  }
});

it('normalizes leading-zero and trailing-zero decimal-string success codes', async () => {
  for (const code of ['00', '0200', '200.0', '0.000']) {
    const server = createServer((_req, res) => { res.writeHead(200); res.end(JSON.stringify({ code })); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const transport: any = (_url: string, options: any, callback: any) => httpRequest({
      hostname: '127.0.0.1', port, path: '/api', method: options.method, headers: options.headers, signal: options.signal,
    }, callback);
    const root = mkdtempSync(join(tmpdir(), 'skill-code-ok-')); roots.push(root);
    const lease: any = { jwt: 'lease-secret', kind: 'actor', region: 'cn', source: 'local', accountFingerprint: 'sha256:actor', expiresAt: Date.now() + 120000, stillCurrent: async () => undefined };
    const executor = new BytedcliExecutor({ privateRoot: root, trustedCli: async () => { throw new Error('native forbidden'); },
      leases: { actor: async () => lease, machine: async () => lease }, audit: { append: async () => {} },
      hostApi: createBytedcliHostApiRunner({}, () => true, transport) });
    const operation = parseBytedcliOperation(['--json', 'skill-api', 'bits.release.owner.update', '--request', '{"ticketId":"123","version":"1","releaseApprovers":["alice"]}']);
    const request: any = { requestId: `ok-${code}`, operation, authority: { daemonBootId: 'b', botAppId: 'a', sessionId: 's', turnId: 't', workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'p', actor: { verifiedEmail: 'a@fake.test', credentialOpenId: 'ou_a', source: 'local' }, recheck: async () => undefined } };
    try {
      const result = parseBytedcliExecResponse(await executor.execute(request));
      expect(result.outcome).toBe('completed');
    } finally {
      await executor.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});

it('redacts long prefixed JWTs without corrupting normal hyphenated text', () => {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', pad: 'a'.repeat(400) })).toString('base64url');
  const token = `ERR_${header}.eyJzdWIiOiJ4In0.c2ln`;
  const redacted = redactBytedcliOutput(Buffer.from(token), []).toString('utf8');
  expect(redacted).not.toContain(header);
  expect(redacted).toContain('[REDACTED]');
  const phrase = 'disk-usage-analysis risk-assessment task-scheduler';
  expect(redactBytedcliOutput(Buffer.from(phrase), []).toString('utf8')).toBe(phrase);
  expect(redactBytedcliOutput(Buffer.from('ERR_ghp_1234567890'), []).toString('utf8')).toContain('[REDACTED]');
  // A token prefix glued directly after a letter is part of a normal word.
  expect(redactBytedcliOutput(Buffer.from('xsk-abcdefgh'), []).toString('utf8')).toBe('xsk-abcdefgh');
});

it('structurally redacts prefix/empty-signature/JWE runs without matching identifiers', () => {
  const spaceHeader = Buffer.from(' {"alg":"none"}').toString('base64url');
  const ws = `ERR_${spaceHeader}.eyJzdWIiOiJ4In0.sig`;
  expect(redactBytedcliOutput(Buffer.from(ws), []).toString('utf8')).not.toContain(spaceHeader);
  const emptySig = 'ERR_eyJhbGciOiJIUzI1NiJ9.e30.';
  expect(redactBytedcliOutput(Buffer.from(emptySig), []).toString('utf8')).toBe('[REDACTED]');
  const jweHeader = Buffer.from(JSON.stringify({ alg: 'RSA-OAEP', enc: 'A256GCM' })).toString('base64url');
  const jwe = `${jweHeader}.encryptedKey.iv.ciphertext.authTag`;
  const jweOut = redactBytedcliOutput(Buffer.from(jwe), []).toString('utf8');
  expect(jweOut).not.toContain('ciphertext');
  expect(jweOut).not.toContain('authTag');
  expect(jweOut).toBe('[REDACTED]');
  const identifier = 'surveyJson.schema.v1';
  expect(redactBytedcliOutput(Buffer.from(identifier), []).toString('utf8')).toBe(identifier);
  // Prefix length mod 4 shifts base64 grouping; every non-aligned prefix must
  // still be redacted (0/1/2/3 alignment offsets).
  const hdr = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
  const pay = Buffer.from(JSON.stringify({ sub: 'x' })).toString('base64url');
  const standard = `${hdr}.${pay}.sig`;
  for (const prefix of ['X', 'XX', 'XXX', 'XXXX', 'XXXXX', 'prefix-']) {
    const out = redactBytedcliOutput(Buffer.from(prefix + standard), []).toString('utf8');
    expect(out).not.toContain(standard);
  }
  // A trailing sentence dot is absorbed into the run but must not defeat JWS.
  const trailing = redactBytedcliOutput(Buffer.from(`ERR_${standard}.`), []).toString('utf8');
  expect(trailing).not.toContain(hdr);
  expect(trailing).toContain('[REDACTED]');
});

it('extracts exact root/error code signals with path and unicode-key awareness', async () => {
  const unicodeKey = extractExactCodeSignals('{"\\u0063ode":200.0000000000000000001}');
  expect(unicodeKey.code?.numeric).toBe(true);
  expect(unicodeKey.code?.exact).toContain('200.0000000000000000001');
  const nested = extractExactCodeSignals('{"code":0,"metadata":{"code":600013}}');
  expect(nested.code?.exact).toBe('0');
  expect(nested.errorCode).toBeUndefined();
  const exponent = extractExactCodeSignals('{"error_code":1e-999}');
  expect(exponent.errorCode?.numeric).toBe(true);
  expect(exponent.errorCode?.exact).not.toBe('0');
  const errorNested = extractExactCodeSignals('{"error":{"code":"ACCESS_DENIED"},"error_code":600013}');
  expect(errorNested.errorNestedCode?.exact).toBe('ACCESS_DENIED');
  expect(errorNested.errorCode?.exact).toBe('600013');
  // Multi-field error object with commas must terminate and still find code
  // (the prior hand-rolled inner scan could spin forever on the comma).
  const multi = extractExactCodeSignals('{"error":{"code":"X","message":"m","retry":true},"code":0}');
  expect(multi.errorNestedCode?.exact).toBe('X');
  expect(multi.code?.exact).toBe('0');
  // Absurd exponent must not allocate a huge decimal or throw.
  const huge = extractExactCodeSignals('{"code":1e-100000000000000000000}');
  expect(huge.code?.numeric).toBe(true);
  expect(huge.code?.exact).toContain('1e-');
  // Negative exponent keeps the faithful raw lexeme.
  expect(extractExactCodeSignals('{"code":2e-2}').code?.exact).toBe('2e-2');
  // Empty/nested containers must each consume their own close so a later root
  // code is still found (regression: double-consuming nested `]`/`}`).
  for (const body of [
    '{"metadata":{},"code":200.0000000000000000001}',
    '{"metadata":{"x":{}},"code":200.0000000000000000001}',
    '{"metadata":[[[]]],"code":200.0000000000000000001}',
    '{"metadata":[],"code":200.0000000000000000001}',
  ]) {
    expect(extractExactCodeSignals(body).code?.exact).toBe('200.0000000000000000001');
  }
  // Leading-dot decimals are valid numeric tokens.
  expect(extractExactCodeSignals('{"code":".5"}').code?.exact).toBe('.5');
  expect(extractExactCodeSignals('{"error_code":".000"}').errorCode?.exact).toBe('.000');
});

it('fails closed on extreme raw JSON number lexemes despite parse rounding', async () => {
  for (const rawBody of ['{"code":1e-999}', '{"code":200.0000000000000000001}', '{"error_code":1e-999}']) {
    const server = createServer((_req, res) => { res.writeHead(200); res.end(rawBody); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as any).port;
    const transport: any = (_url: string, options: any, callback: any) => httpRequest({
      hostname: '127.0.0.1', port, path: '/api', method: options.method, headers: options.headers, signal: options.signal,
    }, callback);
    const root = mkdtempSync(join(tmpdir(), 'skill-raw-num-')); roots.push(root);
    const lease: any = { jwt: 'lease-secret', kind: 'actor', region: 'cn', source: 'local', accountFingerprint: 'sha256:actor', expiresAt: Date.now() + 120000, stillCurrent: async () => undefined };
    const executor = new BytedcliExecutor({ privateRoot: root, trustedCli: async () => { throw new Error('native forbidden'); },
      leases: { actor: async () => lease, machine: async () => lease }, audit: { append: async () => {} },
      hostApi: createBytedcliHostApiRunner({}, () => true, transport) });
    const operation = parseBytedcliOperation(['--json', 'skill-api', 'bits.release.owner.update', '--request', '{"ticketId":"123","version":"1","releaseApprovers":["alice"]}']);
    const request: any = { requestId: `raw-${rawBody.length}`, operation, authority: { daemonBootId: 'b', botAppId: 'a', sessionId: 's', turnId: 't', workerGeneration: 1, dispatchAttempt: 1, policyFingerprint: 'p', actor: { verifiedEmail: 'a@fake.test', credentialOpenId: 'ou_a', source: 'local' }, recheck: async () => undefined } };
    try {
      const result = parseBytedcliExecResponse(await executor.execute(request));
      expect(result.outcome).toBe('write_outcome_unknown');
    } finally {
      await executor.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
});
