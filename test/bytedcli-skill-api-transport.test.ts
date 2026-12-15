import { afterEach, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { createBytedcliHostApiRunner } from '../src/core/bytedcli-skill-api-transport.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { parseBytedcliExecResponse } from '../src/cli/bytedcli-exec-protocol.js';
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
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
  const running = runner({ descriptor: { id: 'skill-api.mindai.tasks.events', effect: 'read', realm: 'bytecloud', method: 'GET', url: 'https://api.example.test/events', headers: {} },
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
  expect(await executor.execute(request)).toEqual(result);
  expect(calls).toBe(1);
 } finally {
  await executor.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
 }
});
