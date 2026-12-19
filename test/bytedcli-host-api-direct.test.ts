import { expect, it } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https';
import { createServer as createTcpServer } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBytedcliHostApiDirectRoutes } from '../src/core/bytedcli-host-api-proxy.js';
import { createBytedcliHostApiRunner } from '../src/core/bytedcli-skill-api-transport.js';
import { redactChildEnv } from '../src/utils/child-env.js';
it('normalizes and freezes exact direct-family routes', () => {
  const routes = parseBytedcliHostApiDirectRoutes('[{"hostname":"Service.Example.Test","family":6}]');
  expect(routes).toEqual([{ hostname: 'service.example.test', family: 6 }]);
  expect(Object.isFrozen(routes)).toBe(true); expect(Object.isFrozen(routes[0])).toBe(true);
  expect(parseBytedcliHostApiDirectRoutes(undefined)).toEqual([]);
});
it.each(['{}','not-json','[null]','[{"hostname":"*.test","family":6}]',
  '[{"hostname":"service.test","family":0}]','[{"hostname":"service.test","family":"6"}]',
  '[{"hostname":"service.test","family":6,"proxy":"private"}]',
  '[{"hostname":"service.test","family":6},{"hostname":"SERVICE.TEST","family":4}]'])('rejects ambiguous direct routes without exposing configuration: %s', value => {
  expect(() => parseBytedcliHostApiDirectRoutes(value)).toThrow('invalid host API direct routes');
});
it('uses the configured family only for the exact direct host while retaining other proxy routes', async () => {
  const server = createServer((_req,res) => res.end('{"success":true}'));
  await new Promise<void>(yes => server.listen(0,'127.0.0.1',yes));
  const port = (server.address() as any).port, calls: any[] = [];
  const transport: any = (url: string, options: any, callback: any) => {
    calls.push({ host: new URL(url).hostname, proxy: options.agent.getProxyForUrl(url), family: options.family });
    return httpRequest({hostname:'127.0.0.1',port,signal:options.signal},callback);
  };
  const direct = [{ hostname:'service.example.test', family:6 as const }];
  const runner = createBytedcliHostApiRunner({HTTPS_PROXY:'http://ordinary.test:8118'},()=>true,transport,
    [{hostname:'other.example.test',proxy:'http://dedicated.test:8118'}],direct);
  direct[0]!.family = 4 as any;
  try {
    for (const host of ['service.example.test','SERVICE.EXAMPLE.TEST','service.example.test.evil.test','evil.service.example.test','other.example.test']) {
      const result = await runner({descriptor:{url:`https://${host}/read`,method:'GET',headers:{},realm:'bytecloud'} as any,
        lease:{jwt:'fixture-token',realm:'bytecloud'} as any,signal:AbortSignal.timeout(5000),outputLimitBytes:4096,reserveOutput:()=>true,onDispatch(){}});
      expect(result.exitCode).toBe(0);
    }
    expect(calls).toEqual([
      {host:'service.example.test',proxy:'',family:6},{host:'service.example.test',proxy:'',family:6},
      {host:'service.example.test.evil.test',proxy:'http://ordinary.test:8118',family:undefined},
      {host:'evil.service.example.test',proxy:'http://ordinary.test:8118',family:undefined},
      {host:'other.example.test',proxy:'http://dedicated.test:8118',family:undefined},
    ]);
  } finally { server.closeAllConnections(); await new Promise<void>(yes=>server.close(()=>yes())); }
});
it('refuses a host configured for both a dedicated proxy and direct routing before dispatch', () => {
  expect(()=>createBytedcliHostApiRunner({},()=>true,undefined,[{hostname:'service.test',proxy:'http://proxy.test'}],
    [{hostname:'service.test',family:6}])).toThrow();
});
it('removes host direct routing from CLI child environments', () => {
  expect(redactChildEnv({BOTMUX_BYTEDCLI_API_DIRECT_ROUTES:'host-private-routing',KEEP:'yes'})).toEqual({KEEP:'yes'});
});
it('reaches verified IPv6 HTTPS when IPv4 connects but never completes TLS', async () => {
  const root=mkdtempSync(join(tmpdir(),'host-api-family-')),sockets=new Set<import('node:net').Socket>();
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(root,'key'),
    '-out',join(root,'cert'),'-days','1','-subj','/CN=service.example.test','-addext','subjectAltName=DNS:service.example.test'],{stdio:'ignore'});
  let requests=0, target: ReturnType<typeof createHttpsServer> | undefined, blackhole: ReturnType<typeof createTcpServer> | undefined;
  // A port handed to the ::1 socket can already be taken on 127.0.0.1 by an
  // IPv4-only service on a busy host (the v6 socket is ipv6Only and does not
  // reserve the v4 port). Retry the paired bind with a fresh port instead of
  // flaking on EADDRINUSE.
  let port=0;
  for (let attempt=0; attempt<20; attempt++) {
    const t=createHttpsServer({key:readFileSync(join(root,'key')),cert:readFileSync(join(root,'cert'))},(_request,response)=>{
      requests++;response.end('{"success":true,"data":{"via":"ipv6"}}');
    });
    const b=createTcpServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.once('close',()=>sockets.delete(socket));});
    try {
      await new Promise<void>((resolve,reject)=>{
        t.once('error',reject); b.once('error',reject);
        t.listen({host:'::1',port:0,ipv6Only:true},()=>{
          const candidate=(t.address() as any).port;
          b.listen(candidate,'127.0.0.1',()=>{ port=candidate; resolve(); });
        });
      });
      target=t; blackhole=b; break;
    } catch (error) {
      await new Promise<void>(yes=>t.close(()=>yes()));
      await new Promise<void>(yes=>b.close(()=>yes()));
      if ((error as NodeJS.ErrnoException).code!=='EADDRINUSE' || attempt===19) throw error;
    }
  }
  try {
    const transport: any=(url:string,options:any,callback:any)=>httpsRequest(url,{...options,
      lookup:(_host:string,lookupOptions:any,done:any)=>{
        const address=lookupOptions.family===6?'::1':'127.0.0.1',family=lookupOptions.family===6?6:4;
        done(null,lookupOptions.all?[{address,family}]:address,family);
      }},callback);
    const direct=[{hostname:'service.example.test',family:6 as const}],input:any={
      descriptor:{url:`https://service.example.test:${port}/read`,method:'GET',headers:{},realm:'bytecloud'},
      lease:{jwt:'fixture-jwt',realm:'bytecloud'},signal:AbortSignal.timeout(2000),outputLimitBytes:4096,reserveOutput:()=>true,onDispatch(){}};
    const runner=createBytedcliHostApiRunner({SSL_CERT_FILE:join(root,'cert'),HTTPS_PROXY:'http://unavailable.test:9'},()=>true,transport,[],direct);
    expect(JSON.parse((await runner(input)).stdout.toString()).data.data.via).toBe('ipv6');
    const untrusted=createBytedcliHostApiRunner({},()=>true,transport,[],direct);
    await expect(untrusted({...input,signal:AbortSignal.timeout(2000)})).rejects.toMatchObject({code:'upstream_failed'});
    expect(requests).toBe(1);
  } finally {
    for(const socket of sockets)socket.destroy(); target?.closeAllConnections();
    await Promise.all([new Promise<void>(yes=>target?.close(()=>yes())),new Promise<void>(yes=>blackhole?.close(()=>yes()))]);
    rmSync(root,{recursive:true,force:true});
  }
},10000);
