#!/usr/bin/env node
/** Isolated-test HTTP witness, not a production model gateway. Configure EVERY
 * inference producer in the test instance (including summaries/titles) through
 * this loopback endpoint. No request/response bodies or auth headers are logged.
 * It proves observations only; a bypassing producer invalidates zero-call proof. */
import {createServer} from 'node:http';
import {appendFileSync,mkdirSync,readFileSync} from 'node:fs';
import {dirname,isAbsolute} from 'node:path';
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';

export function usageFrom(value){
 const u=value?.usage??value?.response?.usage??value?.message?.usage;if(!u||typeof u!=='object')return null;
 const finite=x=>Number.isSafeInteger(x)&&x>=0?x:undefined;
 const result={};
 for(const [key,v] of Object.entries({inputTokens:finite(u.input_tokens??u.prompt_tokens),outputTokens:finite(u.output_tokens??u.completion_tokens),cacheReadTokens:finite(u.cache_read_input_tokens??u.input_tokens_details?.cached_tokens??u.prompt_tokens_details?.cached_tokens),cacheCreateTokens:finite(u.cache_creation_input_tokens)}))if(v!==undefined)result[key]=v;
 // Anthropic input_tokens excludes cache read/create; OpenAI input/prompt
 // tokens already includes them. Normalize totals without adding cache twice.
 if(Number.isSafeInteger(result.inputTokens)&&(u.cache_read_input_tokens!==undefined||u.cache_creation_input_tokens!==undefined))result.inputTokens+=(result.cacheReadTokens??0)+(result.cacheCreateTokens??0);
 return Object.keys(result).length?result:null;
}
export async function startRequestRecorder({upstream,logFile,port=0,label='isolated-test',fetcher=fetch,now=Date.now}){
 const base=new URL(upstream);
 if(base.username||base.password||base.search||base.hash||!['http:','https:'].includes(base.protocol)
  ||base.protocol==='http:'&&!['localhost','127.0.0.1','[::1]'].includes(base.hostname))throw new Error('unsafe_upstream');
 if(!isAbsolute(logFile)||typeof label!=='string'||label.length>128)throw new Error('invalid_recorder_output');
 mkdirSync(dirname(logFile),{recursive:true,mode:0o700});
 const record=entry=>appendFileSync(logFile,JSON.stringify({schema:'botmux.request-witness.v1',label,...entry})+'\n',{mode:0o600});
 const recorderId=randomUUID(),active=new Set(),aborters=new Set();let closing;
 const server=createServer((req,res)=>{
 if(closing){res.statusCode=503;res.end();return;}
 const run=(async()=>{
  const id=randomUUID(),startedAt=now();record({kind:'request',id,recorderId,at:startedAt});
  let usage=null,usageParseIncomplete=false,status=null,streamTerminal=false;
  const controller=new AbortController();aborters.add(controller);
  const disconnected=()=>{if(!res.writableEnded)controller.abort();};res.once('close',disconnected);
  try{
   const relative=new URL(req.url,'http://localhost');
   const target=new URL(base.toString());target.pathname=base.pathname.replace(/\/$/,'')+relative.pathname;target.search=relative.search;
   const headers=new Headers();for(const [key,value]of Object.entries(req.headers))if(!['host','connection','content-length','transfer-encoding'].includes(key)&&value!==undefined)headers.set(key,Array.isArray(value)?value.join(','):value);
   const response=await fetcher(target,{method:req.method,headers,body:['GET','HEAD'].includes(req.method)?undefined:req,duplex:'half',redirect:'error',signal:AbortSignal.any([controller.signal,AbortSignal.timeout(2*60*60*1000)])});
   status=response.status;res.statusCode=status;
   for(const [key,value]of response.headers)if(!['connection','content-length','transfer-encoding','content-encoding'].includes(key))res.setHeader(key,value);
   const sse=(response.headers.get('content-type')??'').includes('text/event-stream');let pending='',json='';const decoder=new TextDecoder();
   const observe=text=>{
    if(text==='[DONE]'){streamTerminal=true;return;}
    try{const value=JSON.parse(text);if(['response.completed','message_stop'].includes(value?.type))streamTerminal=true;
      const parsed=usageFrom(value);if(parsed)usage={...usage,...parsed};
    }catch{if(text.trim())usageParseIncomplete=true;}
   };
   let frame=[];const line=raw=>{const value=raw.replace(/\r$/,'');if(value===''){if(frame.length)observe(frame.join('\n'));frame=[];}else if(value.startsWith('data:'))frame.push(value.slice(5).trimStart());};
   if(response.body)for await(const chunk of response.body){
    if(!res.write(chunk))await new Promise((resolve,reject)=>{const done=()=>{cleanup();resolve();},gone=()=>{cleanup();reject(new Error('client_closed'));},cleanup=()=>{res.off('drain',done);res.off('close',gone);};res.once('drain',done);res.once('close',gone);});
    const text=decoder.decode(chunk,{stream:true});
    if(sse){pending+=text;let newline;while((newline=pending.indexOf('\n'))>=0){const raw=pending.slice(0,newline);pending=pending.slice(newline+1);line(raw);}if(pending.length>1048576){usageParseIncomplete=true;pending='';}}
    else if(json.length+text.length<=1048576)json+=text;else usageParseIncomplete=true;
   }
   if(sse){if(pending)line(pending);if(frame.length)observe(frame.join('\n'));if(!streamTerminal)usageParseIncomplete=true;}else if(!usageParseIncomplete)observe(json);
   record({kind:'response',id,recorderId,at:now(),startedAt,status,usage,usageParseIncomplete});res.end();
  }catch{record({kind:'error',id,recorderId,at:now(),startedAt,status,usage,usageParseIncomplete:true});if(!res.headersSent)res.statusCode=502;res.end();}
  finally{aborters.delete(controller);res.off('close',disconnected);}
 })();active.add(run);void run.finally(()=>active.delete(run));
 });
 // Native clients may use WebSocket inference. This witness deliberately does
 // not proxy WS: record the attempted transport and fail explicitly, never
 // silently omit it from a zero-call proof.
 const protocolErrors=new WeakSet();
 server.on('clientError',(_error,socket)=>{
  if(protocolErrors.has(socket))return;protocolErrors.add(socket);
  const id=randomUUID(),at=now();record({kind:'request',id,recorderId,at,transport:'unsupported_http_protocol'});
  record({kind:'error',id,recorderId,at,startedAt:at,status:400,usage:null,usageParseIncomplete:true,unsupportedTransport:'unsupported_http_protocol'});
  socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
 });
 server.on('upgrade',(_req,socket)=>{
  const id=randomUUID(),at=now();record({kind:'request',id,recorderId,at,transport:'websocket'});
  record({kind:'error',id,recorderId,at,startedAt:at,status:501,usage:null,usageParseIncomplete:true,unsupportedTransport:'websocket'});
  socket.end('HTTP/1.1 501 Not Implemented\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
 record({kind:'observer_started',recorderId,at:now()});
 return {url:`http://127.0.0.1:${server.address().port}`,close:()=>closing??=(async()=>{const closed=new Promise(resolve=>server.close(resolve));for(const a of aborters)a.abort();server.closeIdleConnections?.();await Promise.allSettled([...active]);server.closeAllConnections?.();await closed;record({kind:'observer_stopped',recorderId,at:now()});})()};
}
export function summarizeRequestWitness(logFile,from,to){
 if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||to<=from)throw new Error('invalid_window');
 const rows=readFileSync(logFile,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line));
 if(rows.some(r=>r.schema!=='botmux.request-witness.v1'))throw new Error('invalid_witness');
 const responses=new Map(rows.filter(r=>r.kind==='response'||r.kind==='error').map(r=>[`${r.recorderId}:${r.id}`,r]));
 const requests=rows.filter(r=>r.kind==='request'&&r.at>=from&&r.at<to);
 const carryIn=rows.filter(r=>r.kind==='request'&&r.at<from&&(!responses.has(`${r.recorderId}:${r.id}`)||responses.get(`${r.recorderId}:${r.id}`).at>=from));
 const observations=requests.map(r=>responses.get(`${r.recorderId}:${r.id}`));
 const windows=rows.filter(r=>r.kind==='observer_started').map(start=>({from:start.at,to:rows.find(r=>r.kind==='observer_stopped'&&r.recorderId===start.recorderId)?.at??null}));
 const continuousObserver=windows.some(w=>w.from<=from&&w.to!==null&&w.to>=to);
 const unsupportedTransports=[...new Set(rows.filter(r=>r.unsupportedTransport&&r.at<=to).map(r=>r.unsupportedTransport))];
 const known=unsupportedTransports.length===0&&continuousObserver&&carryIn.length===0&&observations.every(r=>r?.kind==='response'&&r.status>=200&&r.status<300&&r.usage&&Number.isSafeInteger(r.usage.inputTokens)&&Number.isSafeInteger(r.usage.outputTokens)&&!r.usageParseIncomplete);
 return {schema:'botmux.request-witness-summary.v1',window:{from,to},requests:requests.length,unsupportedTransports,inFlightAtWindowStart:carryIn.length,continuousObserver,
  completed:observations.filter(r=>r?.kind==='response').length,unknownUsage:observations.filter(r=>r?.kind!=='response'||r.status<200||r.status>=300||!r.usage||!Number.isSafeInteger(r.usage.inputTokens)||!Number.isSafeInteger(r.usage.outputTokens)||r.usageParseIncomplete).length,
  inputTokenSemantics:'total_including_reported_cache',
  cacheReadTokens:known&&observations.every(r=>Number.isSafeInteger(r.usage.cacheReadTokens))?observations.reduce((n,r)=>n+r.usage.cacheReadTokens,0):null,
  cacheCreateTokens:known&&observations.every(r=>Number.isSafeInteger(r.usage.cacheCreateTokens))?observations.reduce((n,r)=>n+r.usage.cacheCreateTokens,0):null,
  inputTokens:known?observations.reduce((n,r)=>n+r.usage.inputTokens,0):null,outputTokens:known?observations.reduce((n,r)=>n+r.usage.outputTokens,0):null,
  requestCoverage:'requires_all_inference_producers_routed_through_observer',zeroWaitTokenProof:unsupportedTransports.length===0&&continuousObserver&&requests.length===0&&carryIn.length===0?'conditional_on_environment_coverage':'not_proven'};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
 const [command,...args]=process.argv.slice(2);const arg=name=>{const i=args.indexOf(name);if(i<0||!args[i+1])throw new Error(`missing ${name}`);return args[i+1];};
 if(command==='serve'){
  const recorder=await startRequestRecorder({upstream:arg('--upstream'),logFile:arg('--log'),label:arg('--label')});
  process.stdout.write(JSON.stringify({url:recorder.url})+'\n');let stopping=false;
  for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>{if(!stopping){stopping=true;void recorder.close();}});
 }else if(command==='report')process.stdout.write(JSON.stringify(summarizeRequestWitness(arg('--log'),Number(arg('--from')),Number(arg('--to'))))+'\n');
 else throw new Error('usage: serve --upstream URL --log ABSOLUTE_PATH --label TEST_ID | report --log PATH --from EPOCH_MS --to EPOCH_MS');
}
