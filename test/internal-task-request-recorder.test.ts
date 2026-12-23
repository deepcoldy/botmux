import {afterEach,describe,it,expect} from 'vitest';
import {createServer,type Server,type RequestListener} from 'node:http';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
// Standalone isolated-test utility intentionally remains plain Node JS.
// @ts-ignore no package API/type declaration for diagnostic script
import {startRequestRecorder,summarizeRequestWitness} from '../scripts/internal-task-request-recorder.mjs';
const dirs:string[]=[],servers:Server[]=[];afterEach(async()=>{await Promise.all(servers.splice(0).map(s=>new Promise<void>(r=>{s.closeAllConnections();s.close(()=>r());})));dirs.splice(0).forEach(d=>rmSync(d,{recursive:true,force:true}));});
function file(){const d=mkdtempSync(join(tmpdir(),'request-witness-'));dirs.push(d);return join(d,'events.jsonl');}
async function upstream(handler:RequestListener){const s=createServer(handler);servers.push(s);await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));return`http://127.0.0.1:${(s.address() as any).port}`;}
describe('isolated inference HTTP request witness (not real-model acceptance)',()=>{
 it('counts actual loopback requests and usage without logging authorization, prompts or response bodies',async()=>{
  let at=100;const logFile=file();const url=await upstream((_req,res)=>{res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:'PRIVATE_RESULT'}}],usage:{prompt_tokens:15,completion_tokens:3,prompt_tokens_details:{cached_tokens:5}}}));});
  const w=await startRequestRecorder({upstream:url,logFile,now:()=>at});at=120;
  await(await fetch(w.url+'/v1/chat/completions',{method:'POST',headers:{authorization:'Bearer PRIVATE_CREDENTIAL','content-type':'application/json'},body:'{"messages":["PRIVATE_PROMPT"]}'})).text();
  at=150;await w.close();const report=summarizeRequestWitness(logFile,110,140);
  expect(report).toMatchObject({requests:1,completed:1,inputTokens:15,outputTokens:3,continuousObserver:true,zeroWaitTokenProof:'not_proven'});
  expect(readFileSync(logFile,'utf8')).not.toMatch(/PRIVATE_|Bearer|messages|choices/);
 });
 it.each(['openai','anthropic','incomplete'] as const)('handles %s SSE and requires a real terminal event',async kind=>{
  let at=100;const logFile=file();const url=await upstream((_req,res)=>{res.setHeader('content-type','text/event-stream');
   if(kind==='anthropic'){res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":4}}}\n\n');res.write('data: {"type":"message_delta","usage":{"output_tokens":2}}\n\n');res.end('data: {"type":"message_stop"}\n\n');}
   else{res.write('data: {"usage":{"prompt_tokens":12,"completion_tokens":3}}\n\n');res.end(kind==='incomplete'?'':'data: [DONE]\n\n');}
  });const w=await startRequestRecorder({upstream:url,logFile,now:()=>at});at=120;await(await fetch(w.url)).text();at=150;await w.close();
  const report=summarizeRequestWitness(logFile,110,140);expect(report.requests).toBe(1);
  expect(report.inputTokens).toBe(kind==='incomplete'?null:kind==='anthropic'?14:12);expect(report.unknownUsage).toBe(kind==='incomplete'?1:0);
 });
 it('does not prove zero for an inference already in flight at window start',async()=>{
  let at=100;const logFile=file();let finish!:()=>void,entered!:()=>void;const arrived=new Promise<void>(r=>entered=r);
  const url=await upstream((_req,res)=>{entered();finish=()=>res.end(JSON.stringify({usage:{prompt_tokens:10,completion_tokens:2}}));});
  const w=await startRequestRecorder({upstream:url,logFile,now:()=>at});at=110;const pending=fetch(w.url).then(r=>r.text());await arrived;at=130;finish();await pending;at=160;await w.close();
  expect(summarizeRequestWitness(logFile,120,150)).toMatchObject({requests:0,inFlightAtWindowStart:1,inputTokens:null,zeroWaitTokenProof:'not_proven'});
 });
 it('shutdown aborts active upstream requests, records unknown usage and emits stopped only afterwards',async()=>{
  let at=100;const logFile=file();let entered!:()=>void;const arrived=new Promise<void>(r=>entered=r);
  const url=await upstream((_req,_res)=>{entered();});const w=await startRequestRecorder({upstream:url,logFile,now:()=>at});at=110;
  const pending=fetch(w.url).then(r=>r.text()).catch(()=>null);await arrived;at=140;await w.close();await pending;
  const rows=readFileSync(logFile,'utf8').trim().split('\n').map(x=>JSON.parse(x));expect(rows.at(-1).kind).toBe('observer_stopped');
  expect(rows.some(r=>r.kind==='error')).toBe(true);expect(summarizeRequestWitness(logFile,105,135)).toMatchObject({requests:1,inputTokens:null,unknownUsage:1});
 });
 it('missing observer coverage and observer gaps cannot produce a zero-token assertion',()=>{
  const logFile=file(),row=(kind:string,id:string,at:number)=>({schema:'botmux.request-witness.v1',kind,recorderId:id,at});
  writeFileSync(logFile,[row('observer_started','a',0),row('observer_stopped','a',100),row('observer_started','b',120),row('observer_stopped','b',200)].map(r=>JSON.stringify(r)).join('\n'));
  expect(summarizeRequestWitness(logFile,90,130)).toMatchObject({requests:0,continuousObserver:false,inputTokens:null,zeroWaitTokenProof:'not_proven'});
  expect(summarizeRequestWitness(logFile,10,90)).toMatchObject({requests:0,inputTokens:0,zeroWaitTokenProof:'conditional_on_environment_coverage'});
 });
});


it('HTTP errors do not become known usage even if an upstream returns token-shaped JSON',async()=>{
 let at=100;const logFile=file();const url=await upstream((_req,res)=>{res.statusCode=500;res.end(JSON.stringify({usage:{input_tokens:0,output_tokens:0}}));});
 const w=await startRequestRecorder({upstream:url,logFile,now:()=>at});at=110;await(await fetch(w.url)).text();at=140;await w.close();
 expect(summarizeRequestWitness(logFile,105,135)).toMatchObject({requests:1,unknownUsage:1,inputTokens:null,zeroWaitTokenProof:'not_proven'});
});


it('records and explicitly rejects WebSocket upgrade instead of claiming silent zero-call coverage',async()=>{
 const {createConnection}=await import('node:net');let at=100;const logFile=file();
 const url=await upstream((_req,res)=>res.end());const w=await startRequestRecorder({upstream:url,logFile,now:()=>at});at=110;
 const target=new URL(w.url);const response=await new Promise<string>((resolve,reject)=>{
  const socket=createConnection({host:target.hostname,port:Number(target.port)},()=>socket.write('GET /v1/responses?secret=PRIVATE_QUERY HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nAuthorization: Bearer PRIVATE_WS_CREDENTIAL\r\n\r\n'));
  let body='';socket.on('data',chunk=>body+=chunk);socket.on('end',()=>resolve(body));socket.on('error',reject);
 });expect(response).toContain('501 Not Implemented');at=150;await w.close();
 expect(summarizeRequestWitness(logFile,105,145)).toMatchObject({requests:1,unsupportedTransports:['websocket'],inputTokens:null,zeroWaitTokenProof:'not_proven'});
 expect(summarizeRequestWitness(logFile,120,145)).toMatchObject({requests:0,unsupportedTransports:['websocket'],zeroWaitTokenProof:'not_proven'});
 expect(readFileSync(logFile,'utf8')).not.toContain('PRIVATE_');
});


it('unsupported HTTP framing (including H2 prior knowledge) cannot disappear from observer coverage',async()=>{
 const {createConnection}=await import('node:net');let at=100;const logFile=file();const url=await upstream((_req,res)=>res.end());
 const w=await startRequestRecorder({upstream:url,logFile,now:()=>at});at=110;const target=new URL(w.url);
 await new Promise<void>((resolve,reject)=>{const socket=createConnection({host:target.hostname,port:Number(target.port)},()=>socket.write('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n'));socket.resume();socket.on('end',resolve);socket.on('error',reject);});
 at=150;await w.close();expect(summarizeRequestWitness(logFile,120,145)).toMatchObject({zeroWaitTokenProof:'not_proven',unsupportedTransports:['unsupported_http_protocol']});
});
