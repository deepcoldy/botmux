import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverSkillMcpRuntime, createSkillMcpRunner } from '../src/core/bytedcli-skill-mcp.js';
import { BytedcliExecutor } from '../src/core/bytedcli-executor.js';
import { parseBytedcliOperation } from '../src/core/bytedcli-operation-policy.js';
import { copyTrustedNodeExecutable } from './helpers/ts-runner.js';
const roots:string[]=[];afterEach(()=>roots.splice(0).forEach(root=>rmSync(root,{recursive:true,force:true})));
it.each(['stderr', 'protocol', 'retrieval', 'retrieval-no-log'])('records MCP failure metadata from %s through the actual executor', async mode => {
 const root=mkdtempSync(join(tmpdir(),'skill-mcp-diagnostics-'));roots.push(root);
 const pkg=join(root,'proxy');mkdirSync(join(pkg,'dist'),{recursive:true});
 writeFileSync(join(pkg,'package.json'),JSON.stringify({name:'@byted/mcp-proxy',version:'1.3.21',type:'module',bin:{'mcp-proxy':'dist/index.js'}}));
 writeFileSync(join(pkg,'dist/index.js'), mode==='stderr'
  ? `process.stderr.write('Authorization: Bearer private-secret\\nHTTP Error Response: 403 Forbidden logId=20261224INIT\\n');process.exitCode=1;`
  : mode==='protocol' ? `import{createInterface}from'node:readline';createInterface({input:process.stdin}).on('line',()=>console.log(JSON.stringify({jsonrpc:'2.0',id:1,error:{code:-32000,message:'private-secret',data:{log_id:'20261224INIT'}}})));`
  : `import{createInterface}from'node:readline';createInterface({input:process.stdin}).on('line',line=>{const q=JSON.parse(line);if(q.id===1){process.stderr.write('logId=INITIALIZATION_REQUEST\\n');setTimeout(()=>console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:{protocolVersion:'2024-11-05'}})),20);}if(q.id===2)console.log(JSON.stringify({jsonrpc:'2.0',id:2,result:{isError:true,content:[{type:'text',text:${JSON.stringify(mode==='retrieval'?'logId=20261224INIT private-secret':'private-secret')}}]}}));});`);
 const runtime=discoverSkillMcpRuntime(pkg,copyTrustedNodeExecutable(root));
 const lease:any={jwt:'private-secret',kind:'machine',region:'cn',source:'machine',expiresAt:Date.now()+120000,accountFingerprint:'sha256:machine',stillCurrent:async()=>undefined};
 const records:any[]=[];
 const executor=new BytedcliExecutor({privateRoot:join(root,'private'),trustedCli:async()=>{throw new Error('native not used');},leases:{actor:async()=>lease,machine:async()=>lease},audit:{append:async row=>{records.push(row);}},hostApi:createSkillMcpRunner(runtime,{})});
 try {
  const operation=parseBytedcliOperation(['--json','skill-api','oncall.knowledge.search','--request','{"query":"q","directory":69}']);
  const response=await executor.execute({requestId:'diagnostics',operation,authority:{daemonBootId:'b',botAppId:'a',sessionId:'s',turnId:'t',workerGeneration:1,dispatchAttempt:1,policyFingerprint:'p',executionIdentity:'machine',recheck:async()=>undefined}} as any);
  const retrieval=mode.startsWith('retrieval');
  expect(response).toMatchObject({outcome:'rejected',errorCode:'upstream_failed',upstream:{stage:retrieval?'retrieval':'proxy_initialize',...(mode==='retrieval-no-log'?{}:{logId:'20261224INIT'}),...(mode==='stderr'?{httpStatus:403,proxyExitCode:1}:mode==='protocol'?{businessCode:'-32000'}:{})}});
  if(mode==='retrieval-no-log')expect(response.upstream?.logId).toBeUndefined();
  expect(records.at(-1)).toMatchObject({dispatched:retrieval,upstream:response.upstream});
  expect(JSON.stringify(response)+JSON.stringify(records)).not.toContain('private-secret');
 } finally {await executor.close();}
});
it('bounds and streams a match-dense JSON-RPC error message through the executor', async () => {
 const root=mkdtempSync(join(tmpdir(),'skill-mcp-dense-'));roots.push(root);
 const pkg=join(root,'proxy');mkdirSync(join(pkg,'dist'),{recursive:true});
 writeFileSync(join(pkg,'package.json'),JSON.stringify({name:'@byted/mcp-proxy',version:'1.3.21',type:'module',bin:{'mcp-proxy':'dist/index.js'}}));
 // ~2.6 MiB / 200k matches plus a distinct final id at the tail.
 writeFileSync(join(pkg,'dist/index.js'), `import{createInterface}from'node:readline';createInterface({input:process.stdin}).on('line',()=>console.log(JSON.stringify({jsonrpc:'2.0',id:1,error:{code:-32000,message:'logId=DENSE '.repeat(200000)+' logId=DENSEFINAL'}})));`);
 const runtime=discoverSkillMcpRuntime(pkg,copyTrustedNodeExecutable(root));
 const lease:any={jwt:'dense-secret',kind:'machine',region:'cn',source:'machine',expiresAt:Date.now()+120000,accountFingerprint:'sha256:machine',stillCurrent:async()=>undefined};
 const executor=new BytedcliExecutor({privateRoot:join(root,'private'),trustedCli:async()=>{throw new Error('native not used');},leases:{actor:async()=>lease,machine:async()=>lease},audit:{append:async()=>{}},hostApi:createSkillMcpRunner(runtime,{})});
 try {
  const operation=parseBytedcliOperation(['--json','skill-api','oncall.knowledge.search','--request','{"query":"q","directory":69}']);
  const response=await executor.execute({requestId:'dense',operation,authority:{daemonBootId:'b',botAppId:'a',sessionId:'s',turnId:'t',workerGeneration:1,dispatchAttempt:1,policyFingerprint:'p',executionIdentity:'machine',recheck:async()=>undefined}} as any);
  expect(response).toMatchObject({outcome:'rejected',errorCode:'upstream_failed',upstream:{stage:'proxy_initialize',logId:'DENSEFINAL'}});
 } finally {await executor.close();}
});
it('fixed MCP fake runs under native isolation through actual executor with selected lease only',async()=>{
 const root=mkdtempSync(join(tmpdir(),'skill-mcp-'));roots.push(root);
 const pkg=join(root,'proxy'),entry=join(pkg,'dist/index.js');mkdirSync(join(pkg,'dist'),{recursive:true});
 writeFileSync(join(pkg,'package.json'),JSON.stringify({name:'@byted/mcp-proxy',version:'1.3.21',type:'module',bin:{'mcp-proxy':'dist/index.js'}}));
 writeFileSync(entry,`import{createInterface}from'node:readline';import{existsSync}from'node:fs';const r=createInterface({input:process.stdin});r.on('line',line=>{const q=JSON.parse(line);if(!q.id)return;const result=q.id===1?{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'fake',version:'1'}}:{content:[{type:'text',text:JSON.stringify({tool:q.params.name,args:q.params.arguments,credential:process.env.USER_JWT_TOKEN,psm:process.env.MCP_SERVER_PSM,region:process.env.MCP_GATEWAY_REGION,hostVisible:existsSync(${JSON.stringify(join(root,'secret'))})})}]};console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result}));});`);
 writeFileSync(join(root,'secret'),'host fake secret');
 const runtime=discoverSkillMcpRuntime(pkg,copyTrustedNodeExecutable(root));expect(runtime).toBeDefined();
 const lease:any={jwt:'fake-selected-lease',kind:'actor',region:'cn',source:'local',expiresAt:Date.now()+120000,accountFingerprint:'sha256:actor',stillCurrent:async()=>undefined};
 const executor=new BytedcliExecutor({privateRoot:join(root,'private'),trustedCli:async()=>{throw new Error('native CLI not used');},leases:{actor:async()=>lease,machine:async()=>lease},audit:{append:async()=>{}},hostApi:createSkillMcpRunner(runtime,{})});
 try {
  const operation=parseBytedcliOperation(['--json','skill-api','oncall.knowledge.search','--request','{"query":"fake","directory":69}']);
  const result=await executor.execute({requestId:'mcp',operation,authority:{daemonBootId:'b',botAppId:'a',sessionId:'s',turnId:'t',workerGeneration:1,dispatchAttempt:1,policyFingerprint:'p',executionIdentity:'actor',actor:{verifiedEmail:'a@fake.test',credentialOpenId:'ou_a',source:'local'},recheck:async()=>undefined}});
  expect(result.outcome).toBe('completed');const payload=JSON.parse(Buffer.from(result.stdoutBase64,'base64').toString());
  const data=JSON.parse(payload.data.content[0].text);expect(data).toMatchObject({hostVisible:false,credential:'[REDACTED]',psm:'bytedance.mcp.ecom_marketing_rd_platform',region:'CN',tool:'ecom_marketing_rd_platform_retrieval_knowledge',args:{search_condition:{space_ids:[12],leaf_directory_ids:[69],status:[4]}}});
  writeFileSync(entry,readFileSync(entry,'utf8')+'\n// changed');expect(runtime!.stillCurrent()).toBe(false);
 }finally{await executor.close();}
});
