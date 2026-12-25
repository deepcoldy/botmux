import { parseBytedcliOperation, BytedcliOperationPolicyError } from '../core/bytedcli-operation-policy.js';
import { request as httpRequest } from 'node:http';
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { BYTEDCLI_EXEC_LIMITS, BYTEDCLI_EXEC_ROUTE, BYTEDCLI_EXEC_SCHEMA,
  decodeBytedcliBase64, parseBytedcliExecRequest, parseBytedcliExecResponse,
  type BytedcliExecInputs } from './bytedcli-exec-protocol.js';
import { bytedcliFallbackOperationId, parseBytedcliFallbackArgv } from '../core/bytedcli-fallback-operation.js';
import { bytedcliCustomCommandMatches, parseBytedcliCommandPath } from '../core/bytedcli-command-path.js';
import { bytedcliCommandFlagArity, evaluateBytedcliCommandDeclarations } from '../core/bytedcli-command-declaration.js';
import { matchGitPushOperation } from '../core/git-push-operation.js';
import { SkillApiValidationError } from '../core/bytedcli-skill-api.js';
export interface BytedcliExecClientOptions {
  readonly sessionId:string;readonly port:number;readonly requestId?:string;readonly argv:readonly string[];
  readonly stdout:(buffer:Buffer)=>void;readonly stderr:(buffer:Buffer)=>void;
  readonly stdin?:NodeJS.ReadableStream;readonly signal?:AbortSignal;readonly timeoutMs?:number;
  /** Already-snapshotted bytes from the Git client; still parsed by the wire schema. */
  readonly inputs?: BytedcliExecInputs;
}
function snapshotFile(path:string,limit:number):Buffer{
  const fd=openSync(path,constants.O_RDONLY|constants.O_NONBLOCK|constants.O_NOFOLLOW);
  try {
    const stat=fstatSync(fd);if(!stat.isFile()||stat.size>limit)throw new Error('input_limit');
    const bytes:Buffer[]=[];let count=0;
    for(;;){const chunk=Buffer.alloc(Math.min(64*1024,limit-count+1));const size=readSync(fd,chunk,0,chunk.length,null);
      if(!size)break;count+=size;if(count>limit)throw new Error('input_limit');bytes.push(chunk.subarray(0,size));}
    return Buffer.concat(bytes,count);
  }finally{closeSync(fd);}
}
async function snapshotStdin(stream:NodeJS.ReadableStream,signal:AbortSignal,limit:number):Promise<Buffer>{
  return new Promise((resolve,reject)=>{
    const chunks:Buffer[]=[];let bytes=0;
    const cleanup=()=>{stream.off('data',data);stream.off('end',end);stream.off('error',error);signal.removeEventListener('abort',aborted);};
    const error=()=>{cleanup();reject(new Error('invalid_request'));};
    const data=(raw:Buffer|string)=>{const b=Buffer.from(raw);bytes+=b.length;if(bytes>limit){stream.pause();cleanup();reject(new Error('input_limit'));}else chunks.push(b);};
    const end=()=>{cleanup();resolve(Buffer.concat(chunks,bytes));};
    const aborted=()=>{stream.pause();cleanup();reject(new Error('cancelled'));};
    stream.on('data',data);stream.once('end',end);stream.once('error',error);signal.addEventListener('abort',aborted,{once:true});if(signal.aborted)aborted();
  });
}
/** Fixed legacy wire compatibility: Codebase mr/pr diff uses --file as a
 * remote patch selector. Every other --file is a local immutable input. This
 * determines transport only; host registry data determines validity/effect. */
function usesRemoteDiffFileSelector(argv: readonly string[]): boolean {
  const values = new Set(['--site', '--repo', '-R', '--repo-name', '--repo-id', '--mr-id', '--mr', '--version',
    '--file', '--context', '--max-patch-bytes']);
  const switches = new Set(['--json', '-j', '--no-auto-upgrade', '--ignore-whitespace', '--help', '-h']);
  const words: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]!, equal = token.indexOf('='), name = equal < 0 ? token : token.slice(0, equal);
    if (values.has(name)) { if (equal < 0) index++; continue; }
    if (switches.has(name)) continue;
    if (token.startsWith('-')) return false;
    words.push(token);
    if (words.length === 3) return words[0] === 'codebase' && ['mr', 'pr'].includes(words[1]!) && words[2] === 'diff';
  }
  return false;
}
async function snapshotInputs(argv:readonly string[],stdin:NodeJS.ReadableStream|undefined,signal:AbortSignal){
  const result=[...argv];const files:{id:string;dataBase64:string}[]=[];let stdinBase64:string|undefined,total=0;
  const remoteFileSelector = usesRemoteDiffFileSelector(argv);
  for(let index=0;index<result.length;index++){
    const arg=result[index]!;const fileFlag=arg==='--attachment'||arg.startsWith('--attachment=')?'--attachment':arg==='--file'||arg.startsWith('--file=')?'--file':'--body-file';let path:string|undefined,valueIndex:number|undefined;
    if(fileFlag==='--file'&&remoteFileSelector)continue;
    if(arg==='--body-file'||arg==='-F'||arg==='--file'||arg==='--attachment'){valueIndex=index+1;path=result[valueIndex];}
    else if(arg.startsWith('--body-file=')||arg.startsWith('--file=')||arg.startsWith('--attachment=')){path=arg.slice(arg.indexOf('=')+1);}
    else if(arg.startsWith('-F=')){path=arg.slice(3);}
    else continue;
    if(path===undefined||!path)throw new Error('invalid_request');
    const imageExtension=fileFlag==='--attachment'?/\.(png|jpg|jpeg|webp|heic|heif)$/i.exec(path)?.[1]?.toLowerCase():undefined;
    if(fileFlag==='--attachment'&&!imageExtension)throw new Error('invalid_request');
    const data=path==='-'?await snapshotStdin(stdin??process.stdin,signal,BYTEDCLI_EXEC_LIMITS.inputBytes-total):snapshotFile(path,BYTEDCLI_EXEC_LIMITS.inputBytes-total);
    total+=data.length;const id=path==='-'?'-':`input${files.length}${imageExtension?'-'+imageExtension:''}`;
    if(path==='-'){if(stdinBase64!==undefined)throw new Error('invalid_request');stdinBase64=data.toString('base64');}
    else files.push({id,dataBase64:data.toString('base64')});
    if(valueIndex!==undefined){result[index]=fileFlag;result[valueIndex]=id;index++;}
    else result[index]=`${fileFlag}=${id}`;
  }
  const inputs:BytedcliExecInputs|undefined=files.length||stdinBase64!==undefined?{
    ...(files.length?{files}:{}),...(stdinBase64!==undefined?{stdinBase64}:{})}:undefined;
  return {argv:result,inputs};
}
function send(port:number,body:string,signal:AbortSignal):Promise<Buffer>{
  return new Promise((resolve,reject)=>{
    const req=httpRequest({hostname:'127.0.0.1',port,path:BYTEDCLI_EXEC_ROUTE,method:'POST',agent:false,
      headers:{'content-type':'application/json','content-length':Buffer.byteLength(body)},signal},res=>{
      const chunks:Buffer[]=[];let bytes=0;
      res.on('data',(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>4*Math.ceil(BYTEDCLI_EXEC_LIMITS.outputBytes/3)+BYTEDCLI_EXEC_LIMITS.responseMetadataBytes){req.destroy(new Error('output_limit'));}else chunks.push(Buffer.from(chunk));});
      res.once('error',reject);res.once('aborted',()=>reject(new Error('response_lost')));
      res.once('end',()=>resolve(Buffer.concat(chunks,bytes)));
    });req.once('error',reject);req.end(body);
  });
}
function reportOperationDiagnostic(error: unknown, stderr: (buffer: Buffer) => void, context = ''): void {
  if (!(error instanceof BytedcliOperationPolicyError || error instanceof SkillApiValidationError) || !error.diagnostic) return;
  const { operationId, missingFlags, invalidFlags } = error.diagnostic;
  const reasons = [missingFlags.length ? `missing flags: ${missingFlags.join(', ')}` : '',
    invalidFlags.length ? `invalid flags: ${invalidFlags.join(', ')}` : '',
    error instanceof SkillApiValidationError && error.diagnostic.missingFields.length ? `missing fields: ${error.diagnostic.missingFields.join(', ')}` : '',
    error instanceof SkillApiValidationError && error.diagnostic.invalidFields.length ? `invalid fields: ${error.diagnostic.invalidFields.join(', ')}` : ''].filter(Boolean);
  stderr(Buffer.from(`bytedcli: ${context}${operationId} rejected${reasons.length ? ` (${reasons.join('; ')})` : ''}\n`));
}
/** No secret, caller PID, account, HOME, cwd or executable crosses the wire.
 * Routing hints are untrusted; the daemon proves the actual TCP socket holder. */
export async function runBytedcliExecClient(options:BytedcliExecClientOptions):Promise<number>{
  const requestId=options.requestId??randomUUID();let submitted=false;
  const controller=new AbortController(),abort=()=>controller.abort();
  options.signal?.addEventListener('abort',abort,{once:true});if(options.signal?.aborted)abort();
  const timer=setTimeout(abort,Math.min(180_000,options.timeoutMs??180_000));
  try{
    if(!Number.isSafeInteger(options.port)||options.port<1||options.port>65535)throw new Error('invalid_request');
    const preflight = parseBytedcliExecRequest({ schema: BYTEDCLI_EXEC_SCHEMA, sessionId: options.sessionId, requestId,
      argv: options.argv, ...(options.inputs !== undefined ? { inputs: options.inputs } : {}) });
    const snapshot=preflight.inputs ? { argv: preflight.argv, inputs: preflight.inputs } : await snapshotInputs(preflight.argv,options.stdin,controller.signal);
    const request=parseBytedcliExecRequest({schema:BYTEDCLI_EXEC_SCHEMA,sessionId:options.sessionId,requestId,argv:snapshot.argv,...(snapshot.inputs?{inputs:snapshot.inputs}:{})});
    const git = matchGitPushOperation(request.argv, request.inputs ?? {});
    const body=JSON.stringify(request);if(Buffer.byteLength(body)>BYTEDCLI_EXEC_LIMITS.httpBodyBytes)throw new Error('input_limit');
    submitted=true;
    const response=parseBytedcliExecResponse(await send(options.port,body,controller.signal));
    if(response.requestId!==requestId)throw new Error('response_unverified');
    // Registered IDs/effects belong exclusively to the host's active registry.
    // A pre-admission rejection may be unparsed; execution must be classified.
    if (response.outcome !== 'rejected' && (response.operationEffect === undefined || response.operationId === 'unparsed'
      || response.operationEffect !== 'help' && response.effectiveIdentity.kind === 'none')) throw new Error('response_unverified');
    if (response.operationEffect === 'help' && response.effectiveIdentity.kind !== 'none'
      || response.operationEffect === 'auth' && response.outcome !== 'rejected' && response.effectiveIdentity.kind !== 'actor') throw new Error('response_unverified');
    if (response.commandDeclarations && !/^unknown\./.test(response.operationId)) {
      const canonical = parseBytedcliFallbackArgv(request.argv);
      for (const command of response.commandDeclarations) {
        parseBytedcliCommandPath(command.path);
        if (!bytedcliCustomCommandMatches(command.path, canonical, bytedcliCommandFlagArity(command))) throw new Error('response_unverified');
      }
      if (response.commandDeclarations.some(command => command.effect !== undefined || command.parameters !== undefined)
        && response.operationEffect !== evaluateBytedcliCommandDeclarations(canonical, response.commandDeclarations)) throw new Error('response_unverified');
    }
    if (/^unknown\.[a-f0-9]{64}$/.test(response.operationId)) {
      // Fallback hashing and declaration evaluation use only fixed wire rules,
      // never the packaged catalog or a host/private registry scope.
      const canonical = parseBytedcliFallbackArgv(request.argv);
      if (response.operationId !== bytedcliFallbackOperationId(canonical)) {
        // Compatibility with the legacy native alias wire format. Private
        // registered IDs and normally matched declarations never use this path.
        const legacy = parseBytedcliOperation(request.argv, request.inputs, response.commandDeclarations);
        if (legacy.id !== response.operationId || legacy.effect !== response.operationEffect) throw new Error('response_unverified');
        canonical.splice(0, canonical.length, ...legacy.argv);
      }
      if (response.commandDeclarations) {
        for (const command of response.commandDeclarations) {
          parseBytedcliCommandPath(command.path);
          if (!bytedcliCustomCommandMatches(command.path, canonical, bytedcliCommandFlagArity(command))) throw new Error('response_unverified');
        }
        if (response.operationEffect !== evaluateBytedcliCommandDeclarations(canonical, response.commandDeclarations)) throw new Error('response_unverified');
      } else if (response.operationEffect !== 'unknown') throw new Error('response_unverified');
    }
    if (git && response.outcome !== 'rejected' && (response.effectiveIdentity.kind !== 'actor'
      || !['write', 'unknown'].includes(response.operationEffect!))) throw new Error('response_unverified');
    options.stdout(decodeBytedcliBase64(response.stdoutBase64,BYTEDCLI_EXEC_LIMITS.outputBytes));
    options.stderr(decodeBytedcliBase64(response.stderrBase64,BYTEDCLI_EXEC_LIMITS.outputBytes));
    if(response.errorCode){
      options.stderr(Buffer.from(`bytedcli: ${response.errorCode} (requestId=${requestId})\n`));
      if (response.errorCode === 'gdpr_login_required') {
        options.stderr(Buffer.from('bytedcli: 宿主 GDPR 登录已失效或尚未授权，请管理员在宿主配置的 DoAs identity directory 下重新登录后重试。\n'));
      }
      const details = [ ...(response.failureCode ? [`failureCode=${response.failureCode}`] : []),
        ...(response.upstream?.httpStatus !== undefined ? [`httpStatus=${response.upstream.httpStatus}`] : []),
        ...(response.upstream?.businessCode !== undefined ? [`businessCode=${response.upstream.businessCode}`] : []),
        ...(response.upstream?.logId !== undefined ? [`logId=${response.upstream.logId}`] : []),
        ...(response.upstream?.stage ? [`stage=${response.upstream.stage}`] : []),
        ...(response.upstream?.transportCode ? [`transportCode=${response.upstream.transportCode}`] : []),
        ...(response.upstream?.proxyExitCode !== undefined ? [`proxyExitCode=${response.upstream.proxyExitCode}`] : []) ];
      if(details.length)options.stderr(Buffer.from(`bytedcli: ${details.join(' ')}\n`));
      if (response.errorCode === 'unsupported_operation' && response.outcome === 'rejected' && !response.commandDeclarations) {
        // The host chooses active declarations. These hints describe only the
        // default grammar and never override an accepted manual declaration.
        try { parseBytedcliOperation(snapshot.argv, snapshot.inputs); }
        catch (error) { reportOperationDiagnostic(error, options.stderr, 'default grammar: '); }
      }
    }
    return git && response.outcome==='write_outcome_unknown'?75:response.exitCode;
  }catch(error){
    // Until a verified host response arrives, even a formerly read-only
    // command may now write. Lost/unverifiable responses never trigger retry.
    const unknown=submitted;
    const code = unknown ? 'write_outcome_unknown' : 'broker_request_failed';
    options.stderr(Buffer.from(`bytedcli: ${code} (requestId=${requestId})\n`));
    if (!submitted) reportOperationDiagnostic(error, options.stderr);
    return unknown?75:77;
  }finally{clearTimeout(timer);options.signal?.removeEventListener('abort',abort);}
}
/** Private wrapper entry. Session/port can come from embedded routing hints;
 * they never authorize a call and cannot select a remote HTTP destination. */
export async function runBytedcliExecEntry(args:readonly string[],env:NodeJS.ProcessEnv=process.env):Promise<number>{
  if(env.BOTMUX_AS){process.stderr.write('bytedcli: actor switching is unavailable in broker mode\n');return 77;}
  let sessionId=env.BOTMUX_SESSION_ID??'',port=Number(env.BOTMUX_DAEMON_IPC_PORT);let index=0;
  for(;index<args.length;index++){
    if(args[index]==='--'){index++;break;}
    if(args[index]==='--session-id'){sessionId=args[++index]??'';continue;}
    if(args[index]==='--ipc-port'){port=Number(args[++index]);continue;}
    if(args[index]==='--git-push'){
      const realGit=args[++index]??'';
      let gitHost:string|undefined;
      if(args[index+1]==='--git-host'){index++;gitHost=args[++index];}
      if(args[++index]!=='--')return 77;
      const {runGitPushClient}=await import('./git-push.js');
      return runGitPushClient({sessionId,port,realGit,gitHost,argv:args.slice(index+1),stdout:b=>process.stdout.write(b),stderr:b=>process.stderr.write(b)});
    }
    break;
  }
  return runBytedcliExecClient({sessionId,port,argv:args.slice(index),stdout:b=>process.stdout.write(b),stderr:b=>process.stderr.write(b)});
}
