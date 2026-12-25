import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import {Readable} from 'node:stream';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runBytedcliExecClient } from '../src/cli/bytedcli-exec.js';
import { parseBytedcliOperation, parseBytedcliOperationForRequest } from '../src/core/bytedcli-operation-policy.js';
import { createBytedcliRegistrySeed } from '../src/core/bytedcli-registry-seed.js';
import { withBytedcliRegistrySync } from '../src/core/bytedcli-registry-context.js';
import { bytedcliFallbackOperationId, parseBytedcliFallbackArgv } from '../src/core/bytedcli-fallback-operation.js';
let server:Server|undefined;const roots:string[]=[];
afterEach(async()=>{server?.closeAllConnections();await new Promise<void>(resolve=>server?server.close(()=>resolve()):resolve());server=undefined;for(const dir of roots.splice(0))rmSync(dir,{recursive:true,force:true});});
async function host(handler:Parameters<typeof createServer>[0]){server=createServer(handler as any);await new Promise<void>(r=>server!.listen(0,'127.0.0.1',r));return (server.address() as any).port;}
async function hostResponse(reply:(request:any)=>unknown){return host((req:any,res:any)=>{
  let body='';req.on('data',(chunk:Buffer)=>body+=chunk);req.on('end',()=>res.end(JSON.stringify(reply(JSON.parse(body)))));
});}
describe('sandbox broker client',()=>{
  it('reports the missing managed request field after the host rejects the invocation', async () => {
    const port=await hostResponse(request=>({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
      operationId:'unparsed',effectiveIdentity:{kind:'none'},outcome:'rejected',stdoutBase64:'',stderrBase64:'',
      exitCode:77,errorCode:'unsupported_operation'}));
    let stderr='';
    const code=await runBytedcliExecClient({sessionId:'s',port,argv:['--json','skill-api','oncall.knowledge.search','--request','{"query":"private-query"}'],stdout:()=>{},stderr:b=>stderr+=b});
    expect(code).toBe(77);expect(stderr).toContain('missing fields: directory');expect(stderr).not.toContain('private-query');
  });
  it('prints closed MCP diagnostic fields from a verified failure response', async () => {
    const port=await hostResponse(request=>({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
      operationId:'skill-api.oncall.knowledge.search',operationEffect:'read',effectiveIdentity:{kind:'machine'},outcome:'rejected',
      stdoutBase64:'',stderrBase64:'',exitCode:77,errorCode:'upstream_failed',
      upstream:{stage:'proxy_initialize',transportCode:'ETIMEDOUT',proxyExitCode:1,logId:'20261224INIT'}}));
    let stderr='';
    expect(await runBytedcliExecClient({sessionId:'s',port,argv:['--json','skill-api','oncall.knowledge.search','--request','{"query":"q","directory":69}'],stdout:()=>{},stderr:b=>stderr+=b})).toBe(77);
    expect(stderr).toContain('stage=proxy_initialize');expect(stderr).toContain('transportCode=ETIMEDOUT');
    expect(stderr).toContain('proxyExitCode=1');expect(stderr).toContain('logId=20261224INIT');
  });
  it('reports host GDPR login failure for any operation without exposing credentials',async()=>{
    const port=await hostResponse(request=>({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
      operationId:'custom.read',operationEffect:'read',effectiveIdentity:{kind:'none'},outcome:'rejected',
      stdoutBase64:'',stderrBase64:'',exitCode:77,errorCode:'gdpr_login_required'}));
    let stderr='';expect(await runBytedcliExecClient({sessionId:'s',port,argv:['custom','read'],stdout:()=>{},stderr:b=>stderr+=b})).toBe(77);
    // 只钉结构化错误码与退出码；管理员提示文案不做逐字断言（不泄密由 gdpr-renewal 覆盖）。
    expect(stderr).toContain('gdpr_login_required');
  });
  it.each([true,false])('accepts host-owned configured API classification with optional declaration proof: %s',async proof=>{
    const argv=['skill-api','selfdo.auth.me','--request','{"view":"draft"}'];
    const declarations=[{path:['skill-api','selfdo.auth.me'],rule:'machine',parameters:{flags:[{name:'--request',type:'string',required:true}],positionals:[]},effect:'write'}];
    const operation=parseBytedcliOperation(argv,undefined,declarations as any);
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
        operationId:operation.id,operationEffect:'write',...(proof?{commandDeclarations:declarations}:{}),
        effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));
    });});
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}})).toBe(0);
    expect(stdout).toBe('ok');
  });
  it('marks lost configured API responses outcome-unknown before receiving the host policy proof',async()=>{
    const port=await host((req:any)=>req.socket.destroy());let stderr='';
    expect(await runBytedcliExecClient({sessionId:'s',port,argv:['skill-api','selfdo.auth.me','--request','{"view":"draft"}'],
      stdout:()=>{},stderr:b=>stderr+=b})).toBe(75);
    expect(stderr).toContain('write_outcome_unknown');
  });
  it.each([true,false])('accepts configured native parameters only with a matching host declaration: %s',async proof=>{
    const argv=['codebase','repo','list','--include-archived'];
    const declarations=[{path:['codebase','repo','list'],rule:'machine',parameters:{flags:[{name:'--include-archived',type:'boolean'}],positionals:[]},effect:'read'}];
    const operation=parseBytedcliOperation(argv,undefined,declarations as any);
    let calls=0,stdout='';
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      calls++;const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
        operationId:operation.id,operationEffect:'read',...(proof?{commandDeclarations:declarations}:{}),
        effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));
    });});
    const code=await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}});
    expect(calls).toBe(1);expect(code).toBe(proof?0:75);expect(stdout).toBe(proof?'ok':'');
  });
  it('verifies a configured native effect and ID even when the original command also parsed',async()=>{
    const argv=['codebase','repo','list'];
    const declarations=[{path:['codebase','repo','list'],rule:'actor',parameters:{flags:[],positionals:[]},effect:'write'}];
    const operation=parseBytedcliOperation(argv,undefined,declarations as any);
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
        operationId:operation.id,operationEffect:'write',commandDeclarations:declarations,
        effectiveIdentity:{kind:'actor'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));
    });});
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}})).toBe(0);
    expect(stdout).toBe('ok');
  });
  it('verifies a host declaration independently of the packaged shared-path classification',async()=>{
    const argv=['iam','permission','apply','--resource-type','psm','--resource-value','a.b','--role','admin','--reason','test','--yes'];
    const declarations=[{path:['iam','permission','apply'],rule:'machine',parameters:{flags:[
      {name:'--resource-type',type:'string',required:true,choices:['psm']},{name:'--resource-value',type:'string',required:true},
      {name:'--role',type:'string',required:true},{name:'--reason',type:'string',required:true},{name:'--yes',type:'boolean',required:true}],positionals:[]},effect:'read'}];
    const operationId=bytedcliFallbackOperationId(['--site','cn',...argv]);
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
        operationId,operationEffect:'read',commandDeclarations:declarations,effectiveIdentity:{kind:'machine'},
        outcome:'completed',stdoutBase64:'c2hvdWxkLW5vdC1lc2NhcGU=',stderrBase64:'',exitCode:0}));
    });});
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}})).toBe(0);
    expect(stdout).toBe('should-not-escape');
  });
  it('verifies an alias with declaration-dependent interleaved flag positions',async()=>{
    const argv=['codebase','pr','--extra','list','--repo','ns/repo'];
    const declarations=[{path:['codebase','mr','list'],rule:'actor',parameters:{flags:[
      {name:'--repo',type:'string',required:true},{name:'--extra',type:'boolean',required:true}],positionals:[]},effect:'read'}];
    const operation=parseBytedcliOperation(argv,undefined,declarations as any);
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
        operationId:operation.id,operationEffect:'read',commandDeclarations:declarations,effectiveIdentity:{kind:'actor'},
        outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));
    });});
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}})).toBe(0);
    expect(stdout).toBe('ok');
  });
  it.each([false,true])('keeps configured remote diff selectors unsnapshotted (extra flag=%s)',async extra=>{
    const argv=['codebase','mr','diff','42','--repo','ns/repo','--file','src/a.ts',...(extra?['--extra']:[])];
    const declarations=[{path:['codebase','mr','diff'],rule:'machine',parameters:{flags:[
      {name:'--repo',type:'string',required:true},{name:'--file',type:'string',required:true},{name:'--extra',type:'boolean'}],
      positionals:[{name:'mr',type:'integer',required:true}]},effect:'read'}];
    const operation=parseBytedcliOperation(argv,undefined,declarations as any);let received:any;
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      received=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:received.requestId,
        operationId:operation.id,operationEffect:'read',commandDeclarations:declarations,effectiveIdentity:{kind:'machine'},
        outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));
    });});
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}})).toBe(0);
    expect(received.inputs).toBeUndefined();expect(received.argv).toContain('src/a.ts');expect(stdout).toBe('ok');
  });
  it.each(['original', 'minimal'])('explains rejected Slardar %s default flags after a host refusal without printing values', async mode => {
    let calls = 0, stderr = '';
    const port = await host((req:any, res:any) => {
      let body=''; req.on('data', (b:Buffer) => body+=b); req.on('end', () => {
        calls++; const request=JSON.parse(body), operation=parseBytedcliOperationForRequest(request.argv);
        res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:operation.id,
          operationEffect:operation.effect,effectiveIdentity:{kind:'none'},outcome:'rejected',
          stdoutBase64:'',stderrBase64:'',exitCode:77,errorCode:'unsupported_operation'}));
      });
    });
    const argv = ['--json', 'slardar', 'web', 'data', 'list', '--origin', 'https://slardar.bytedance.net',
      '--bid', 'mix_h5', '--env', 'production', '--site-type', 'web', '--ev-type', 'view',
      '--start-time', '1797334800', '--end-time', '1797335340', '--page-size', '20',
      '--filter-conditions-json', '{"type":"and","children":[{"type":"rule","field":"user_id","op":"in","values":["1234567890123456"]}]}',
      ...(mode === 'original' ? ['--metrics-json', '["timestamp","context","private-metric"]', '--order', 'desc'] : [])];
    expect(await runBytedcliExecClient({ sessionId:'s', port, argv, stdout:() => {}, stderr:b => stderr += b })).toBe(77);
    expect(calls).toBe(1);
    expect(stderr).toContain('default grammar:');
    expect(stderr).toContain('unsupported_operation');
    expect(stderr).toContain('slardar.web.data.list.mix-profile');
    expect(stderr).toContain(mode === 'original'
      ? 'invalid flags: --filter-conditions-json, --metrics-json, --order'
      : 'missing flags: --metrics-json, --order');
    expect(stderr).not.toMatch(/1234567890123456|private-metric|"children"/);
  });
  it('accepts a proved manual Slardar schema instead of enforcing default grammar hints', async()=>{
    const argv=['slardar','web','data','list','--bid','mix_h5','--extra'];
    const declarations=[{path:['slardar','web','data','list'],rule:'machine',parameters:{flags:[
      {name:'--bid',type:'string'},{name:'--extra',type:'boolean'}],positionals:[]},effect:'read'}];
    const operation=parseBytedcliOperation(argv,undefined,declarations as any);
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
        operationId:operation.id,operationEffect:'read',commandDeclarations:declarations,effectiveIdentity:{kind:'machine'},
        outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));
    });});
    let stdout='',stderr='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:b=>stderr+=b})).toBe(0);
    expect(stdout).toBe('ok');expect(stderr).toBe('');
  });
  it('shows upstream diagnostics while retaining the failed write exit status', async () => {
    let calls = 0;
    const port = await host((req: any, res: any) => {
      let body = ''; req.on('data', (b: Buffer) => body += b);
      req.on('end', () => {
        calls++; const request = JSON.parse(body);
        res.end(JSON.stringify({ schema: 'botmux.bytedcli-exec.v1', requestId: request.requestId,
          operationId: 'skill-api.bits.release.owner.update', operationEffect: 'write', effectiveIdentity: { kind: 'actor' },
          outcome: 'write_outcome_unknown', stdoutBase64: '', stderrBase64: '', exitCode: 77, errorCode: 'write_outcome_unknown',
          failureCode: 'upstream_failed', upstream: { httpStatus: 200, businessCode: 'RESOURCE_FORBIDDEN', logId: 'upstream-request-123' } }));
      });
    });
    let stdout = '', stderr = '';
    const code = await runBytedcliExecClient({ sessionId: 's', port, requestId: 'local-request',
      argv: ['--json', 'skill-api', 'bits.release.owner.update', '--request', '{"ticketId":"123","version":"1","releaseApprovers":["alice"]}'],
      stdout: b => stdout += b, stderr: b => stderr += b });
    expect(code).toBe(77); expect(stdout).toBe(''); expect(calls).toBe(1);
    for (const value of ['write_outcome_unknown', 'local-request', 'upstream_failed', '200', 'RESOURCE_FORBIDDEN', 'upstream-request-123']) expect(stderr).toContain(value);
  });
  it.each([
    ['codebase', 'repo', 'branch', 'create', '--help'],
    ['codebase', 'repo', 'branch', 'get', '--help'],
    ['auth', 'get-codebase-jwt-token'],
  ])('lets the host reject operations absent from the old client catalog: %j', async (...argv) => {
    let calls = 0, stdout = '', stderr = '';
    const port = await host((req:any, res:any) => { let body=''; req.on('data',(chunk:Buffer)=>body+=chunk); req.on('end',()=>{
      calls++; const request=JSON.parse(body); res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,
        operationId:'unparsed',effectiveIdentity:{kind:'none'},outcome:'rejected',stdoutBase64:'',stderrBase64:'',exitCode:77,errorCode:'unsupported_operation'}));
    }); });
    const code = await runBytedcliExecClient({ sessionId:'s', port, argv,
      stdout:b => stdout += b, stderr:b => stderr += b });
    expect(code).toBe(77);
    expect(calls).toBe(1);
    expect(stdout).toBe('');
    expect(stderr).toContain('unsupported_operation');
    expect(stderr).not.toContain('broker_request_failed');
  });
  it.each(['read','write'] as const)('verifies a host manual %s declaration against the submitted argv',async effect=>{
    const argv=['new-business','inspect','--id','3','--check-only=false'],op=parseBytedcliOperation(argv);
    const declarations=[{path:['new-business','inspect'],rule:'machine',parameters:{flags:[{name:'--id',type:'integer',required:true,min:1},
      {name:'--check-only',type:'boolean'}],positionals:[]},effect}];
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:op.id,
        operationEffect:effect,commandDeclarations:declarations,effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));});});
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}})).toBe(0);expect(stdout).toBe('ok');
  });
  it('accepts a declared boolean switch interleaved before the last path word',async()=>{
    // The switch is known (closed schema) not to consume a value, so the client
    // must resolve the path despite the option sitting between the path words.
    const argv=['new-business','--check-only','inspect'],op=parseBytedcliOperation(argv);
    const declarations=[{path:['new-business','inspect'],rule:'machine',
      parameters:{flags:[{name:'--check-only',type:'boolean'}],positionals:[]},effect:'read'}];
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:op.id,
        operationEffect:'read',commandDeclarations:declarations,effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));});});
    let stdout='';
    await expect(runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}})).resolves.toBe(0);
    expect(stdout).toBe('ok');
  });
  it.each(['wrong-path','invalid-args','wrong-effect'])('suppresses output for %s manual classification proof',async mode=>{
    const argv=['new-business','inspect','--id','3'],op=parseBytedcliOperation(argv);
    const declarations=[{path:['new-business','inspect'],rule:'machine',
      parameters:{flags:[{name:'--id',type:'integer',required:true,min:mode==='invalid-args'?4:1}],positionals:[]},effect:mode==='wrong-effect'?'write':'read'}];
    if(mode==='wrong-path')declarations.push({...declarations[0],path:['other-business']} as typeof declarations[number]);
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{
      const request=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:op.id,
        operationEffect:'read',commandDeclarations:declarations,effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));});});
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b,stderr:()=>{}})).toBe(75);expect(stdout).toBe('');
  });
  it('accepts a host-selected machine identity for an unknown command while binding its ID and effect',async()=>{
    const argv=['new-business','mutate','--force'],operation=parseBytedcliOperation(argv);let calls=0;
    const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{calls++;const request=JSON.parse(body);
      res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:operation.id,operationEffect:'unknown',
        effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));});});
    let output='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>output+=b,stderr:()=>{}})).toBe(0);expect(output).toBe('ok');expect(calls).toBe(1);
  });
  it.each([false,true])('snapshots a MindAI image with its media extension and omits the host path (equals=%s)',async equals=>{
    const dir=mkdtempSync(join(tmpdir(),'bytedcli-mindai-client-'));roots.push(dir);const file=join(dir,'reference.PNG');writeFileSync(file,Buffer.from([0,255,42]));let received:any;
    const port=await host((req:any,res:any)=>{let text='';req.on('data',(b:Buffer)=>text+=b);req.on('end',()=>{received=JSON.parse(text);writeFileSync(file,'later');res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:received.requestId,operationId:'mindai.chart.update',operationEffect:'write',effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'',stderrBase64:'',exitCode:0}));});});
    const argv=['mindai','chart','update','--task-id','task-1','--prompt','draw',...(equals?['--attachment='+file]:['--attachment',file])];
    expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:()=>{},stderr:()=>{}})).toBe(0);
    expect(JSON.stringify(received)).not.toContain(file);
    expect(received.inputs.files).toEqual([{id:'input0-png',dataBase64:'AP8q'}]);
    expect(parseBytedcliOperation(received.argv,received.inputs)).toMatchObject({id:'mindai.chart.update',effect:'write'});
  });
  it.each([{argv:['--no-auto-upgrade','--version'],id:'help.version'}, {argv:['--no-auto-upgrade','--help'],id:'help.root'},
    {argv:['codebase','--no-auto-upgrade','--help'],id:'help.codebase'}])('keeps safe help flags compatible with upgrade disabled: $argv',({argv,id})=>{
    expect(parseBytedcliOperation(argv)).toMatchObject({id,effect:'help'});
  });
  it.each([{argv:['--no-auto-upgrade','--json','auth','status']},{argv:['auth','status','--no-auto-upgrade','--json']}])('submits reviewed auth status with upgrade disabled: $argv',async ({argv})=>{
    let calls=0,received:any;const port=await host((req:any,res:any)=>{let body='';req.on('data',(b:Buffer)=>body+=b);req.on('end',()=>{calls++;received=JSON.parse(body);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:received.requestId,operationId:'auth.status',operationEffect:'auth',effectiveIdentity:{kind:'none'},outcome:'rejected',stdoutBase64:'',stderrBase64:'',exitCode:77,errorCode:'actor_required'}));});});
    let stderr='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:()=>{},stderr:b=>stderr+=b})).toBe(77);
    expect(calls).toBe(1);expect(received.argv).toEqual(argv);expect(stderr).toContain('actor_required');
  });
  it('preserves reviewed remote --file selectors without reading a local file',async()=>{
    let received:any;const argv=['codebase','mr','diff','42','--repo','ns/repo','--file','does-not-exist-locally.ts'];
    const port=await host((req:any,res:any)=>{let text='';req.on('data',(b:Buffer)=>text+=b);req.on('end',()=>{received=JSON.parse(text);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:received.requestId,operationId:'codebase.mr.diff',operationEffect:'read',effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'',stderrBase64:'',exitCode:0}));});});
    expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:()=>{},stderr:()=>{}})).toBe(0);
    expect(received.argv).toEqual(argv);expect(received.inputs).toBeUndefined();
  });
  it('snapshots binary TOS files before host submission and verifies returned effect',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'bytedcli-client-binary-'));roots.push(dir);const file=join(dir,'input.bin');writeFileSync(file,Buffer.from([0,255,42]));let received:any;
    const port=await host((req:any,res:any)=>{let text='';req.on('data',(b:Buffer)=>text+=b);req.on('end',()=>{received=JSON.parse(text);writeFileSync(file,'changed');res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:received.requestId,operationId:'tos.upload-object.c4-report',operationEffect:'write',effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));});});
    let stdout='';const code=await runBytedcliExecClient({sessionId:'s',port,argv:['tos','upload-object','--bucket-id','20001326','--key','c4_config_checker_res/a.bin','--file='+file,'--timeout-ms','30000'],stdout:b=>stdout+=b.toString(),stderr:()=>{}});
    expect(code).toBe(0);expect(stdout).toBe('ok');expect(JSON.stringify(received)).not.toContain(file);expect(received.inputs.files[0].dataBase64).toBe('AP8q');
  });
  it.each(['lost','mismatched-effect'])('unknown treats %s as an uncertain write and never retries',async mode=>{
    let calls=0;const argv=['new-business','mutate','--force'];const op=parseBytedcliOperation(argv);
    const port=await host((req:any,res:any)=>{calls++;if(mode==='lost'){req.socket.destroy();return;}let text='';req.on('data',(b:Buffer)=>text+=b);req.on('end',()=>{const request=JSON.parse(text);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:op.id,operationEffect:'read',effectiveIdentity:{kind:'actor'},outcome:'completed',stdoutBase64:'c2hvdWxkLW5vdC1lc2NhcGU=',stderrBase64:'',exitCode:0}));});});
    let stderr='',stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:b=>stdout+=b.toString(),stderr:b=>stderr+=b.toString()})).toBe(75);
    expect(calls).toBe(1);expect(stdout).toBe('');expect(stderr).toContain('write_outcome_unknown');
  });
  it('snapshots body files, preserves stdout/stderr and upstream exit code',async()=>{
    const dir=mkdtempSync(join(tmpdir(),'bytedcli-client-'));roots.push(dir);const file=join(dir,'body.txt');writeFileSync(file,'original\nbody');let received:any;
    const port=await host((req:any,res:any)=>{let text='';req.on('data',(b:Buffer)=>text+=b);req.on('end',()=>{received=JSON.parse(text);writeFileSync(file,'later');res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:received.requestId,operationId:'codebase.mr.create',operationEffect:'write',effectiveIdentity:{kind:'actor'},outcome:'failed',stdoutBase64:'b3V0Cg==',stderrBase64:'ZXJyCg==',exitCode:17,errorCode:'upstream_failed'}));});});
    let stdout='',stderr='';const code=await runBytedcliExecClient({sessionId:'s',port,argv:['codebase','mr','create','--repo','ns/repo','--head','x','--base','master','--title','x','--body-file',file],
      stdout:b=>stdout+=b.toString(),stderr:b=>stderr+=b.toString()});
    expect(code).toBe(17);expect(stdout).toBe('out\n');expect(stderr).toContain('err\n');expect(received.argv).not.toContain(file);
    expect(Buffer.from(received.inputs.files[0].dataBase64,'base64').toString()).toBe('original\nbody');
    expect(Object.keys(received).sort()).toEqual(['argv','inputs','requestId','schema','sessionId']);
  });
  it('never retries a write whose response is lost and retains the request id',async()=>{
    let calls=0;const port=await host((req:any)=>{calls++;req.socket.destroy();});let stderr='';
    const code=await runBytedcliExecClient({sessionId:'s',port,requestId:'unknown-1',argv:['codebase','mr','update','42','--repo','ns/repo','--title','x'],stdout:()=>{},stderr:b=>stderr+=b.toString()});
    expect(code).toBe(75);expect(calls).toBe(1);expect(stderr).toContain('unknown-1');expect(stderr).toContain('write_outcome_unknown');
  });
});

describe('host registry classification',()=>{
  it.each(['new-read','new-write','changed-old-effect','deleted-old-command'] as const)('uses the real host registry for %s without a client catalog gate',async mode=>{
    const registry=structuredClone(createBytedcliRegistrySeed()) as any;
    const oldArgv=['codebase','mr','list','--repo','ns/repo'];
    const newArgv=['new-business','inspect','--id','new-parameter-value'];
    if(mode.startsWith('new-'))registry.business.push({id:'new-business.inspect.configured',path:['new-business','inspect'],aliases:[],
      effect:mode==='new-read'?'read':'write',execution:'isolated-native',flags:{'--id':{type:'string'}},required:['--id'],positional:[],
      condition:'Configured command',inputFlags:[]});
    if(mode==='changed-old-effect')registry.grammar.entries.find((row:any)=>row.id==='codebase.mr.list').effect='write';
    if(mode==='deleted-old-command')registry.grammar.entries=registry.grammar.entries.filter((row:any)=>row.id!=='codebase.mr.list');
    const argv=mode.startsWith('new-')?newArgv:oldArgv;const received:any[]=[];
    const port=await hostResponse(request=>{
      received.push(request);
      const operation=withBytedcliRegistrySync(registry,()=>parseBytedcliOperation(request.argv,request.inputs));
      return {schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:operation.id,operationEffect:operation.effect,
        effectiveIdentity:{kind:operation.effect==='read'?'machine':'actor'},outcome:'completed',stdoutBase64:'aG9zdC1jbGFzc2lmaWVk',stderrBase64:'',exitCode:0};
    });
    let stdout='',stderr='';
    expect(await runBytedcliExecClient({sessionId:'registry-session',port,requestId:'registry-request',argv,
      stdout:bytes=>stdout+=bytes,stderr:bytes=>stderr+=bytes})).toBe(0);
    expect(stdout).toBe('host-classified');expect(stderr).toBe('');expect(received).toHaveLength(1);
    expect(received[0]).toEqual({schema:'botmux.bytedcli-exec.v1',sessionId:'registry-session',requestId:'registry-request',argv});
  });
  it('verifies a manual declaration on a path removed from the packaged legacy grammar',async()=>{
    const argv=['codebase','mr','list','--repo','ns/repo'];
    const operationId=bytedcliFallbackOperationId(parseBytedcliFallbackArgv(argv));
    const port=await hostResponse(request=>({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId,operationEffect:'read',
      commandDeclarations:[{path:['codebase','mr','list'],rule:'machine',parameters:{flags:[{name:'--repo',type:'string',required:true}],positionals:[]},effect:'read'}],
      effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0}));
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:bytes=>stdout+=bytes,stderr:()=>{}})).toBe(0);
    expect(stdout).toBe('ok');
  });
  const invalidResponses:Array<{name:string;change(response:any):void}>=[
    {name:'missing successful effect',change:response=>{delete response.operationEffect;}},
    {name:'missing failed effect',change:response=>{delete response.operationEffect;response.outcome='failed';response.exitCode=17;response.errorCode='upstream_failed';}},
    {name:'business identity none',change:response=>{response.effectiveIdentity={kind:'none'};}},
    {name:'failed business identity none',change:response=>{response.effectiveIdentity={kind:'none'};response.outcome='failed';response.exitCode=17;response.errorCode='upstream_failed';}},
    {name:'help identity actor',change:response=>{response.operationId='help.root';response.operationEffect='help';}},
    {name:'auth identity machine',change:response=>{response.operationId='auth.status';response.operationEffect='auth';response.effectiveIdentity={kind:'machine'};}},
    {name:'auth identity none',change:response=>{response.operationId='auth.status';response.operationEffect='auth';response.effectiveIdentity={kind:'none'};}},
    {name:'wrong request ID',change:response=>{response.requestId='another-request';}},
    {name:'wrong wire schema',change:response=>{response.schema='botmux.bytedcli-exec.v2';}},
    {name:'extra secret metadata',change:response=>{response.credentials='never-expose-secret';}},
    {name:'unsafe upstream metadata',change:response=>{response.upstream={businessCode:'Bearer never-expose-secret'};}},
    {name:'invalid output encoding',change:response=>{response.stdoutBase64='never-expose-secret';}},
    {name:'unparsed successful operation',change:response=>{response.operationId='unparsed';}},
    {name:'wrong fallback hash without declarations',change:response=>{response.operationId='unknown.'+'0'.repeat(64);response.operationEffect='unknown';}},
    {name:'fallback read without declaration proof',change:response=>{response.operationId=bytedcliFallbackOperationId(parseBytedcliFallbackArgv(['new-business','inspect']));}},
  ];
  it.each(invalidResponses)('suppresses output and never retries $name',async({change})=>{
    let calls=0;
    const port=await hostResponse(request=>{
      calls++;const response={schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:'new-business.inspect.configured',operationEffect:'read',
        effectiveIdentity:{kind:'actor'},outcome:'completed',stdoutBase64:Buffer.from('never-expose-secret').toString('base64'),
        stderrBase64:Buffer.from('never-expose-secret').toString('base64'),exitCode:0};change(response);return response;
    });
    let stdout='',stderr='';
    expect(await runBytedcliExecClient({sessionId:'s',port,requestId:'security-request',argv:['new-business','inspect'],
      stdout:bytes=>stdout+=bytes,stderr:bytes=>stderr+=bytes})).toBe(75);
    expect(calls).toBe(1);expect(stdout).toBe('');expect(stderr).not.toContain('never-expose-secret');
    expect(stderr).toContain('write_outcome_unknown');expect(stderr).toContain('security-request');
  });
  it('accepts host help with no identity without a client-side catalog lookup',async()=>{
    const port=await hostResponse(request=>({schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:'help.new-business',operationEffect:'help',
      effectiveIdentity:{kind:'none'},outcome:'completed',stdoutBase64:'aGVscA==',stderrBase64:'',exitCode:0}));
    let stdout='';expect(await runBytedcliExecClient({sessionId:'s',port,argv:['new-business','--help'],stdout:bytes=>stdout+=bytes,stderr:()=>{}})).toBe(0);
    expect(stdout).toBe('help');
  });
  it('treats a lost formerly read-only response as unknown and never retries',async()=>{
    let calls=0;const port=await host((req:any)=>{calls++;req.socket.destroy();});let stdout='',stderr='';
    expect(await runBytedcliExecClient({sessionId:'s',port,requestId:'old-read-request',argv:['codebase','mr','list','--repo','ns/repo'],
      stdout:bytes=>stdout+=bytes,stderr:bytes=>stderr+=bytes})).toBe(75);
    expect(calls).toBe(1);expect(stdout).toBe('');expect(stderr).toContain('write_outcome_unknown');expect(stderr).toContain('old-read-request');
  });
  it.each(['actor','machine','none'] as const)('retains fixed Git transport identity verification for %s',async kind=>{
    let calls=0;const port=await hostResponse(request=>{calls++;return {schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:'git.push',operationEffect:'write',
      effectiveIdentity:{kind},outcome:'completed',stdoutBase64:'b2s=',stderrBase64:'',exitCode:0};});
    let stdout='';const argv=['botmux-git','push','--repo','ns/repo','--branch','main','--commit','a'.repeat(40)];
    expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:bytes=>stdout+=bytes,stderr:()=>{}})).toBe(kind==='actor'?0:75);
    expect(calls).toBe(1);expect(stdout).toBe(kind==='actor'?'ok':'');
  });
  it.each(['mr','pr'] as const)('preserves fixed %s diff remote selectors with interleaved options and equals syntax',async group=>{
    let received:any;const argv=['--json','--site','cn','codebase','--repo','ns/repo',group,'--ignore-whitespace','diff','42','--version','2','--file=remote/path.ts'];
    const port=await hostResponse(request=>{received=request;return {schema:'botmux.bytedcli-exec.v1',requestId:request.requestId,operationId:'codebase.mr.diff',operationEffect:'read',
      effectiveIdentity:{kind:'machine'},outcome:'completed',stdoutBase64:'',stderrBase64:'',exitCode:0};});
    expect(await runBytedcliExecClient({sessionId:'s',port,argv,stdout:()=>{},stderr:()=>{}})).toBe(0);
    expect(received.argv).toEqual(argv);expect(received.inputs).toBeUndefined();
  });
});

it('snapshots bounded stdin once inside the client',async()=>{
  let received:any;const port=await host((req:any,res:any)=>{let text='';req.on('data',(b:Buffer)=>text+=b);req.on('end',()=>{received=JSON.parse(text);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:received.requestId,operationId:'codebase.mr.create',operationEffect:'write',effectiveIdentity:{kind:'actor'},outcome:'completed',stdoutBase64:'',stderrBase64:'',exitCode:0}));});});
  const argv=['codebase','mr','create','--repo','ns/repo','--head','x','--base','master','--title','x','--body-file','-'];
  const code=await runBytedcliExecClient({sessionId:'s',port,argv,stdin:Readable.from(['one','two']),stdout:()=>{},stderr:()=>{}});
  expect(code).toBe(0);expect(received.inputs).toEqual({stdinBase64:'b25ldHdv'});
  const rejected=await runBytedcliExecClient({sessionId:'s',port,argv,stdin:Readable.from([Buffer.alloc(2*1024*1024+1)]),stdout:()=>{},stderr:()=>{}});
  expect(rejected).toBe(77);
});

it('snapshots large Skill JSON before host admission without transmitting caller paths',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'skill-client-'));roots.push(dir);const file=join(dir,'request.json');
 const body={name:'chart.png',mimeType:'image/png',dataBase64:Buffer.alloc(90000,1).toString('base64')};writeFileSync(file,JSON.stringify(body));let received:any;
 const port=await host((req:any,res:any)=>{let text='';req.on('data',(b:Buffer)=>text+=b);req.on('end',()=>{received=JSON.parse(text);writeFileSync(file,'changed');const op=parseBytedcliOperation(received.argv,received.inputs);res.end(JSON.stringify({schema:'botmux.bytedcli-exec.v1',requestId:received.requestId,operationId:op.id,operationEffect:op.effect,effectiveIdentity:{kind:'actor'},outcome:'completed',stdoutBase64:'',stderrBase64:'',exitCode:0}));});});
 expect(await runBytedcliExecClient({sessionId:'s',port,argv:['skill-api','mindai.attachment.upload','--body-file',file],stdout:()=>{},stderr:()=>{}})).toBe(0);
 expect(JSON.stringify(received)).not.toContain(file);expect(JSON.parse(Buffer.from(received.inputs.files[0].dataBase64,'base64').toString())).toEqual(body);
});
