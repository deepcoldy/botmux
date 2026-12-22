import { withBytedcliRegistrySync } from './bytedcli-registry-context.js';
import { createSkillMcpRunner } from './bytedcli-skill-mcp.js';
import { createBytedcliHostApiRunner } from './bytedcli-skill-api-transport.js';
import { createGitPushHostRunner } from './git-push-host.js';
import { createBytedcliGdprLeaseResolver } from './bytedcli-gdpr-lease.js';
import { runBytedcliSafeCommand } from './bytedcli-safe-commands.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BYTEDCLI_EXEC_LIMITS, BYTEDCLI_EXEC_SCHEMA, BYTEDCLI_EXEC_ERROR_CODES, parseBytedcliExecRequest,
  type BytedcliExecErrorCode, type BytedcliExecResponse, type BytedcliEffectiveIdentity, type BytedcliUpstreamDiagnostics } from '../cli/bytedcli-exec-protocol.js';
import { parseBytedcliOperation, parseBytedcliOperationForRequest, applyBytedcliOperationDeclarations, isBytedcliWriteLike, BytedcliOperationPolicyError } from './bytedcli-operation-policy.js';
import {bytedcliCustomCommandMatches} from './bytedcli-custom-commands.js';
import {bytedcliCommandFlagArity,type BytedcliCustomCommandRule} from './bytedcli-command-declaration.js';
import { resolveProtectedExecutionPeer } from './bytedcli-protected-loopback.js';
import type { DaemonSession } from './types.js';
import type { BytedcliAuthorityResult, BytedcliAuthorityRequestContext } from './bytedcli-broker-authority.js';
import { resolveBytedcliAuthority } from './bytedcli-broker-authority.js';
import { BytedcliExecutor, bytedcliExecutionAuditBase, type BytedcliExecutionRequest } from './bytedcli-executor.js';
import { createBytedcliHostCredentialResolver, type BytedcliHostCredentialOptions } from './bytedcli-broker-credentials.js';
import { BytedcliBrokerAudit, ensureBytedcliPrivateDirectory, type BytedcliAuditSink, type BytedcliAuditRecord } from './bytedcli-broker-audit.js';
import { BytedcliBrokerError, discoverBytedcliTrustedCli, reuseBytedcliTrustedCli, type BytedcliTrustedCli } from './bytedcli-broker-process.js';
import { bytedcliContainmentAvailable, markBytedcliStrictSession } from './bytedcli-broker-containment.js';
import { bytecloudBrokerEnabled } from './identity-policy.js';
import type { BytedcliOperation } from './bytedcli-operation-policy.js';
import type { ProcessIdentity } from './current-actor-attestation.js';
import { createBytedcliHostOperationPolicyReader, type BytedcliHostOperationPolicySnapshot } from './bytedcli-host-operation-policy.js';
import { projectBytedcliOperationPolicyStatus } from './bytedcli-operation-policy-config.js';
import type { TriggerUserAuthConfig } from '../services/trigger-user-auth.js';
import { discoverBytedcliCommand, BytedcliCommandDiscoveryError } from './bytedcli-command-discovery.js';
import type { BytedcliCommandDiscovery } from './bytedcli-command-discovery-protocol.js';
import { parseBytedcliCustomCommandPath } from './bytedcli-custom-commands.js';
import { withBytedcliRegistry } from './bytedcli-registry-host-context.js';
import { registryCustomPolicy } from './bytedcli-registry-migration.js';
export interface BytedcliBrokerDependencies {
  readonly audit?: BytedcliAuditSink;
  readonly requestActorAuthorization?: (input: Pick<BytedcliExecutionRequest, 'authority' | 'signal'>) => Promise<{
    status: import('./provider-auth-request.js').ProviderAuthStatus;
  }>;
  readonly discoverCommand?: (path: readonly string[], signal: AbortSignal) => Promise<BytedcliCommandDiscovery>;
  readonly findSession?: (id: string) => DaemonSession | undefined;
  readonly operationPolicy?: () => BytedcliHostOperationPolicySnapshot;
  readonly authority: (sessionId:string,peer:ProcessIdentity,operation:BytedcliOperation,context?:BytedcliAuthorityRequestContext) => Promise<BytedcliAuthorityResult>;
  readonly personalLeases?: () => Promise<import('./bytedcli-broker-credentials.js').BytedcliLeaseResolver>;
  readonly currentWorkerGeneration?: (sessionId:string)=>number|undefined;
  readonly executor: {execute:(request:BytedcliExecutionRequest)=>Promise<BytedcliExecResponse>;
    retireSession:(sessionId:string,workerGeneration?:number)=>Promise<void>; close:()=>Promise<void>};
  /** Lower-only timeout seam for hosts/tests; the public body cannot choose it. */
  readonly deadlineMs?: number; readonly bodyTimeoutMs?:number; readonly maxPreauth?:number;
}
function refusal(code:BytedcliExecErrorCode,requestId='unparsed',operationId='unparsed'):BytedcliExecResponse {
  return {schema:BYTEDCLI_EXEC_SCHEMA,requestId,operationId,effectiveIdentity:{kind:'none'},outcome:'rejected',
    stdoutBase64:'',stderrBase64:'',exitCode:77,errorCode:code};
}
function answer(res:ServerResponse,status:number,body:BytedcliExecResponse):void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(body));
}
function readBody(req:IncomingMessage,signal:AbortSignal,timeoutMs:number):Promise<Buffer> {
  return new Promise((resolve,reject)=>{
    const chunks:Buffer[]=[];let bytes=0;
    const finish=(error?:Error)=>{clearTimeout(timer);req.off('data',data);req.off('end',end);req.off('error',errorHandler);
      signal.removeEventListener('abort',aborted);error?reject(error):resolve(Buffer.concat(chunks,bytes));};
    const data=(chunk:Buffer)=>{bytes+=chunk.length;if(bytes>BYTEDCLI_EXEC_LIMITS.httpBodyBytes){req.pause();finish(new Error('input_limit'));}else chunks.push(Buffer.from(chunk));};
    const end=()=>finish();const errorHandler=()=>finish(new Error('invalid_request'));
    const aborted=()=>finish(new Error('cancelled'));
    const timer=setTimeout(()=>{req.pause();finish(new Error('timeout'));},timeoutMs);
    req.on('data',data);req.once('end',end);req.once('error',errorHandler);signal.addEventListener('abort',aborted,{once:true});
    if(signal.aborted)aborted();
  });
}
/** Each instance owns one daemon executor and pre-auth budget. Socket process
 * resolution is mandatory even when the outer HTTP HMAC gate exempts this route. */
interface BytedcliRequestOwner {
  readonly controller:AbortController;
  sessionId?:string; workerGeneration?:number; work:Promise<void>;
}
const retirementKey=(sessionId:string,generation:number)=>JSON.stringify([sessionId,generation]);
/** A failing cleanup must not release ownership of another pending provider. */
async function joinOwnedWork(work:readonly Promise<unknown>[]):Promise<void>{
  const settled=await Promise.allSettled(work);
  const failed=settled.find((result):result is PromiseRejectedResult=>result.status==='rejected');
  if(failed)throw failed.reason;
}
export class BytedcliBroker {
  private preauth=0;private closed=false;
  private discoveries=0;
  private readonly owners=new Set<BytedcliRequestOwner>();
  private readonly retiring=new Map<string,Promise<void>>();
  constructor(private readonly deps:BytedcliBrokerDependencies){}
  get commandDiscoverySupported(): boolean {return !!this.deps.discoverCommand && !this.closed;}
  async discoverCommand(rawPath: unknown, signal: AbortSignal): Promise<BytedcliCommandDiscovery> {
    const path = parseBytedcliCustomCommandPath(rawPath);
    if (!this.commandDiscoverySupported) throw new BytedcliCommandDiscoveryError('discovery_unavailable');
    if (this.discoveries >= 2) throw new BytedcliCommandDiscoveryError('busy');
    const owner: BytedcliRequestOwner = {controller: new AbortController(), work: Promise.resolve()};
    const abort = () => owner.controller.abort();
    signal.addEventListener('abort', abort, {once: true});
    if (signal.aborted) abort();
    let deadline = false;
    const timer = setTimeout(() => {deadline = true; abort();}, 25_000);
    this.discoveries++; this.owners.add(owner);
    const work = Promise.resolve().then(() => this.deps.discoverCommand!(path, owner.controller.signal));
    owner.work = work.then(() => {}, () => {});
    try {
      const result = await work;
      if (owner.controller.signal.aborted || this.closed) throw new BytedcliCommandDiscoveryError(deadline ? 'timeout' : 'cancelled');
      return result;
    } catch (error) {
      if (deadline) throw new BytedcliCommandDiscoveryError('timeout');
      throw error;
    }
    finally {clearTimeout(timer); signal.removeEventListener('abort', abort); this.discoveries--; this.owners.delete(owner);}
  }
  operationPolicyStatus(policy?: TriggerUserAuthConfig,botAppId?:string) {
    // Only selected strict ByteCloud mode previews host rules. Disabling keeps
    // a dormant admin preview without applying policy to legacy execution.
    if (!policy || !bytecloudBrokerEnabled({ ...policy, enabled: true })) return undefined;
    const snapshot = this.deps.operationPolicy?.();
    if(!snapshot)return undefined;
    const project=()=>projectBytedcliOperationPolicyStatus(snapshot,registryCustomPolicy(snapshot.registry,policy?.bytedcliOperationPolicy,botAppId),bytecloudBrokerEnabled(policy));
    return snapshot.registry?withBytedcliRegistry(snapshot.registry,project):project();
  }
  handle(req:IncomingMessage,res:ServerResponse):Promise<void>{
    const owner:BytedcliRequestOwner={controller:new AbortController(),work:Promise.resolve()};
    this.owners.add(owner);
    const snapshot=this.deps.operationPolicy?.();
    owner.work=snapshot?.errorCode?Promise.resolve(answer(res,403,refusal('operation_policy_invalid')))
      :snapshot?.registry?withBytedcliRegistry(snapshot.registry,()=>this.handleRequest(req,res,owner,snapshot)):this.handleRequest(req,res,owner,snapshot);
    void owner.work.then(()=>this.owners.delete(owner),()=>this.owners.delete(owner));
    return owner.work;
  }
  private freezeGeneration(owner:BytedcliRequestOwner,generation:number):boolean{
    if(owner.controller.signal.aborted || (owner.workerGeneration!==undefined && owner.workerGeneration!==generation))return false;
    owner.workerGeneration=generation;
    if(owner.sessionId && this.retiring.has(retirementKey(owner.sessionId,generation))){owner.controller.abort();return false;}
    return true;
  }
  private async handleRequest(req:IncomingMessage,res:ServerResponse,owner:BytedcliRequestOwner,snapshot?:BytedcliHostOperationPolicySnapshot):Promise<void>{
    if(this.closed)return answer(res,503,refusal('broker_disabled'));
    if(this.preauth>=Math.min(64,this.deps.maxPreauth??64)){res.setHeader('connection','close');return answer(res,503,refusal('busy'));}
    this.preauth++;let preauthHeld=true;
    const controller=owner.controller;
    let deadline=false,submitted=false,write=false;
    let executorOutcome:BytedcliExecResponse['outcome']|undefined;
    let effectiveIdentity:BytedcliEffectiveIdentity={kind:'none'};
    let requestId='unparsed',operationId='unparsed';
    let operationEffect: BytedcliOperation['effect'] | undefined;
    let commandDeclarations: readonly BytedcliCustomCommandRule[] | undefined;
    // Verified upstream diagnostics from an executor response that has already
    // settled; the hard-deadline callback can read it while a post-result
    // recheck is still in flight.
    let settledUpstream: BytedcliUpstreamDiagnostics | undefined;
    let auditBase: Omit<BytedcliAuditRecord, 'phase'> | undefined;
    const started = Date.now();
    const auditResult = async (response: BytedcliExecResponse, revision: number) => {
      if (!auditBase || !this.deps.audit) return;
      await this.deps.audit.append({ ...auditBase, phase: 'result', outcome: response.outcome,
        success: response.outcome === 'completed', errorCode: response.errorCode, failureCode: response.failureCode,
        exitCode: response.exitCode, resultRevision: revision, durationMs: Date.now() - started, timestamp: new Date().toISOString() });
    };
    const unsafeWrite=()=>submitted&&write&&executorOutcome!=='rejected';
    const failed=(code:BytedcliExecErrorCode, upstream?:BytedcliUpstreamDiagnostics):BytedcliExecResponse=>{
      const rejected={...refusal(code,requestId,operationId),...(operationEffect?{operationEffect}:{}),...(commandDeclarations?{commandDeclarations}:{}),
        ...(upstream?{upstream}:{})};
      if(unsafeWrite()){
        // Preserve the code before the uncertain-write override, mirroring the
        // executor, so a broker deadline/recheck conversion stays diagnosable.
        const response: BytedcliExecResponse = {...rejected,effectiveIdentity,outcome:'write_outcome_unknown',errorCode:'write_outcome_unknown',
          ...((BYTEDCLI_EXEC_ERROR_CODES as readonly unknown[]).includes(code)?{failureCode:code}:{})};
        void auditResult(response, 3).catch(() => undefined);
        return response;
      }
      void auditResult(rejected, 3).catch(() => undefined);
      return rejected;
    };
    const abort=()=>controller.abort();
    const responseClosed=()=>{if(!res.writableFinished)abort();};
    req.once('aborted',abort);res.once('close',responseClosed);
    const timer=setTimeout(()=>{deadline=true;abort();answer(res,408,failed('timeout',settledUpstream));},Math.min(180_000,this.deps.deadlineMs??180_000));
    try {
      const rawBody=await readBody(req,controller.signal,Math.min(1000,this.deps.bodyTimeoutMs??1000));
      const request=parseBytedcliExecRequest(rawBody);
      requestId=request.requestId;owner.sessionId=request.sessionId;
      owner.workerGeneration=this.deps.currentWorkerGeneration?.(request.sessionId);
      if(owner.workerGeneration!==undefined&&!this.freezeGeneration(owner,owner.workerGeneration))return answer(res,403,failed('execution_stale'));
      let operation=parseBytedcliOperationForRequest(request.argv,request.inputs);operationId=operation.id;write=isBytedcliWriteLike(operation.effect);
      operationEffect=operation.effect;
      const peer=await resolveProtectedExecutionPeer(req,rawBody,request.sessionId,'bytedcli-exec',this.deps.findSession ?? (() => undefined));
      if(controller.signal.aborted)return answer(res,408,failed(deadline?'timeout':'cancelled'));
      if(!peer.ok || peer.current?.() === false)return answer(res,403,failed('execution_unverified'));
      // freezeGeneration runs synchronously from host proof, before identity
      // queries, so retirement owns these provider waits as well as execution.
      const result=await this.deps.authority(request.sessionId,peer.peer,operation,{signal:controller.signal,
        operationPolicySnapshot:snapshot,
        freezeGeneration:generation=>this.freezeGeneration(owner,generation)});
      if(!result.ok)return answer(res,403,failed(result.errorCode));
      const declarations = [...result.authority.operationPolicy?.globalPolicy?.customCommands??[],...result.authority.operationPolicy?.botPolicy?.customCommands??[]];
      operation=withBytedcliRegistrySync(result.authority.operationPolicy?.registry, () => parseBytedcliOperation(request.argv,request.inputs,declarations));
      operationId=operation.id;operationEffect=operation.effect;write=isBytedcliWriteLike(operation.effect);
      const matches = declarations.filter(c=>bytedcliCustomCommandMatches(c.path,operation.argv,bytedcliCommandFlagArity(c)));
      if (matches.length) commandDeclarations = Object.freeze(matches);
      auditBase = bytedcliExecutionAuditBase({ requestId, operation, authority: result.authority, signal: controller.signal });
      if (/^unknown\.[a-f0-9]{64}$/.test(operation.id)) {
        operation=applyBytedcliOperationDeclarations(operation,matches);
        operationEffect=operation.effect;write=isBytedcliWriteLike(operation.effect);
      }
      if(!this.freezeGeneration(owner,result.authority.workerGeneration))return answer(res,403,failed('execution_stale'));
      const current=await result.authority.recheck();
      if(current)return answer(res,403,failed(current));
      if(controller.signal.aborted)return answer(res,408,failed(deadline?'timeout':'cancelled'));
      const safe = operation.effect === 'help' || operation.effect === 'auth';
      // Keep the preauth slot until safe adapter provider work settles. Business
      // operations transfer ownership to the executor's bounded queue instead.
      if (!safe) { this.preauth--;preauthHeld=false; }
      effectiveIdentity={kind:result.authority.executionIdentity??(operation.effect==='read'?'machine':'actor')};
      submitted=!safe;
      const execution = {requestId,operation,authority:result.authority,signal:controller.signal};
      auditBase = bytedcliExecutionAuditBase(execution);
      let response=safe ? await runBytedcliSafeCommand(execution,this.deps.personalLeases,
        lease => { auditBase = bytedcliExecutionAuditBase(execution, lease); })
        : await this.deps.executor.execute(execution);
      executorOutcome=response.outcome;
      settledUpstream=response.upstream;
      effectiveIdentity=response.effectiveIdentity;
      auditBase = { ...auditBase, executionIdentity: response.effectiveIdentity.kind,
        accountFingerprint: response.effectiveIdentity.accountFingerprint ?? auditBase.accountFingerprint,
        ...(response.effectiveIdentity.kind === 'actor' ? { actorOpenId: result.authority.actor?.credentialOpenId,
          actorUnionId: result.authority.actor?.unionId, accountEmail: result.authority.actor?.verifiedEmail } : {}) };
      if (response.operationEffect !== undefined && response.operationEffect !== operation.effect) {
        operationEffect=response.operationEffect;
        commandDeclarations=response.commandDeclarations;
        write=isBytedcliWriteLike(response.operationEffect);
      }
      // A refusal/unknown result releases no business data or authority. Do
      // not start another delegated verifier after its executor deadline;
      // successful results still require the frozen result-authority check.
      const refused = response.outcome === 'rejected' || response.outcome === 'write_outcome_unknown';
      const after=refused && result.authority.current ? result.authority.current() : await result.authority.recheck();
      if(after||controller.signal.aborted) {
        const rejected = failed((after??(deadline?'timeout':'cancelled')) as BytedcliExecErrorCode, response.upstream);
        return answer(res,403,rejected);
      }
      if (!safe && response.outcome === 'rejected' && response.errorCode === 'actor_auth_required'
        && result.authority.executionIdentity === 'actor' && result.authority.personalAuthOpenId
        && this.deps.requestActorAuthorization) {
        let status: import('./provider-auth-request.js').ProviderAuthStatus = 'unavailable';
        // The executor released its queue slot on refusal. Reclaim the bounded
        // provider budget until notification work actually settles.
        if (this.preauth < Math.min(64,this.deps.maxPreauth??64)) {
          this.preauth++; preauthHeld=true;
          try { status = (await this.deps.requestActorAuthorization(execution)).status; } catch { /* Keep the business refusal. */ }
        }
        const stale = result.authority.current?.();
        if (stale || controller.signal.aborted) return answer(res,403,failed((stale??(deadline?'timeout':'cancelled')) as BytedcliExecErrorCode, response.upstream));
        // A status only: never relay provider messages, URLs or exception text.
        if (!['ready','delivered','pending','undeliverable','unavailable'].includes(status)) status = 'unavailable';
        response = {...response, stderrBase64: Buffer.from(`botmux: authorization=${status}; retry the command after authorization\n`).toString('base64')};
      }
      if (safe) await auditResult(response, 1);
      answer(res,200,{...response,operationEffect:operationEffect,commandDeclarations});
    }catch(error){
      const code:BytedcliExecErrorCode=error instanceof BytedcliOperationPolicyError?error.code
        :controller.signal.aborted?(deadline?'timeout':'cancelled')
        :(BYTEDCLI_EXEC_ERROR_CODES as readonly unknown[]).includes((error as {code?:unknown})?.code)?(error as {code:BytedcliExecErrorCode}).code
        :(error as Error)?.message==='input_limit'?'input_limit':(error as Error)?.message==='timeout'?'timeout':'invalid_request';
      if((code==='input_limit'||code==='timeout')&&!res.writableEnded){res.setHeader('connection','close');res.once('finish',()=>req.destroy());}
      answer(res,code==='input_limit'?413:code==='timeout'?408:400,failed(code,settledUpstream));
    }finally{clearTimeout(timer);req.off('aborted',abort);res.off('close',responseClosed);if(preauthHeld)this.preauth--;}
  }
  /** The daemon supplies the closed worker generation. Legacy embedders without
   * one retire only the request generations present in this call's snapshot. */
  async retireSession(sessionId:string,workerGeneration?:number):Promise<void>{
    const generation=workerGeneration??this.deps.currentWorkerGeneration?.(sessionId);
    const snapshot=[...this.owners].filter(owner=>owner.sessionId===sessionId
      &&(generation===undefined||owner.workerGeneration===generation));
    const generations=generation===undefined?[...new Set(snapshot.flatMap(owner=>owner.workerGeneration===undefined?[]:[owner.workerGeneration]))]:[generation];
    const keys=generations.map(value=>retirementKey(sessionId,value));
    if(keys.length===1&&this.retiring.has(keys[0]!))return this.retiring.get(keys[0]!)!;
    const retiring=Promise.resolve().then(async()=>{
      for(const owner of snapshot)owner.controller.abort();
      await joinOwnedWork([Promise.resolve().then(()=>this.deps.executor.retireSession(sessionId,generation)),...snapshot.map(owner=>owner.work)]);
    });
    for(const key of keys)this.retiring.set(key,retiring);
    try{await retiring;}finally{for(const key of keys)if(this.retiring.get(key)===retiring)this.retiring.delete(key);}
  }
  async close():Promise<void>{
    this.closed=true;const snapshot=[...this.owners];for(const owner of snapshot)owner.controller.abort();
    await joinOwnedWork([Promise.resolve().then(()=>this.deps.executor.close()),...snapshot.map(owner=>owner.work)]);
  }
}
export { bytedcliTrustedHostLayout, type BytedcliHostLayout } from './bytedcli-host-layout.js';
import { freezeBytedcliHostLayout, type BytedcliHostLayout } from './bytedcli-host-layout.js';
/** The caller supplies only frozen daemon host dependencies. Task4 uses the
 * exact protectedRoots of this same layout when it compiles worker isolation. */
export function createProductionBytedcliBroker(host:Omit<import('./bytedcli-broker-authority.js').BytedcliAuthorityDependencies,'contains'>
  & Pick<BytedcliHostCredentialOptions,'botConfig'>
  & Pick<BytedcliBrokerDependencies,'requestActorAuthorization'>,
  layout:BytedcliHostLayout=freezeBytedcliHostLayout()):BytedcliBroker{
  let executor:BytedcliExecutor|undefined,pending:Promise<BytedcliExecutor>|undefined,closed=false;
  const operationPolicy = createBytedcliHostOperationPolicyReader(layout.privateRoot);
  const audit = new BytedcliBrokerAudit(layout.auditRoot, undefined, host.dataDir);
  const discoverTrustedCli=reuseBytedcliTrustedCli(async(signal:AbortSignal):Promise<BytedcliTrustedCli>=>{
    if (layout.unavailableReason || !layout.runtimeStillCurrent()) throw new BytedcliBrokerError('executor_unavailable');
    ensureBytedcliPrivateDirectory(layout.privateRoot);const root=mkdtempSync(join(layout.privateRoot,'probe-'));
    const home=join(root,'home'),cwd=join(root,'cwd');mkdirSync(home,{mode:0o700});mkdirSync(cwd,{mode:0o700});
    try{return await discoverBytedcliTrustedCli({candidates:layout.candidates,installationRoots:layout.installationRoots,
      runtimeExecutable:layout.runtimeExecutable,path:layout.path,runtimeStillCurrent:layout.runtimeStillCurrent,probeHome:home,probeCwd:cwd,signal});}
    finally{rmSync(root,{recursive:true,force:true});}
  });
  const trustedCli=async(signal:AbortSignal):Promise<BytedcliTrustedCli>=>{
    if (layout.unavailableReason || !layout.runtimeStillCurrent()) throw new BytedcliBrokerError('executor_unavailable');
    return discoverTrustedCli(signal);
  };
  let personalLeases: Promise<import('./bytedcli-broker-credentials.js').BytedcliLeaseResolver> | undefined;
  const getLeases=()=>personalLeases??=createBytedcliHostCredentialResolver({machineHome:layout.machineHome,machineProfile:layout.machineProfile,privateRoot:layout.privateRoot,trustedCli,networkEnv:layout.networkEnv,botConfig:host.botConfig});
  const getExecutor=()=>pending??=(async()=>{
    const leases=await getLeases();
    const httpApi = (() => {
      try { return createBytedcliHostApiRunner(layout.networkEnv,layout.runtimeStillCurrent,undefined,layout.apiProxyRoutes,layout.apiDirectRoutes); }
      catch { return async () => { throw new BytedcliBrokerError('executor_unavailable'); }; }
    })();
    const mcpApi = createSkillMcpRunner(layout.mcpRuntime,layout.networkEnv);
    executor=new BytedcliExecutor({privateRoot:layout.privateRoot,trustedCli,leases:{machine:r=>leases.machine(r),actor:r=>leases.actor(r),realm:createBytedcliGdprLeaseResolver(layout.gdprMachineFile, { doas: layout.gdprDoas })},hostApi: input => input.descriptor.url.startsWith('mcp://') ? mcpApi(input) : httpApi(input),hostGit:createGitPushHostRunner({git:layout.gitRuntime,networkEnv:layout.networkEnv}),audit,networkEnv:layout.networkEnv,dbRuntime:layout.dbRuntime,pythonRuntime:layout.pythonRuntime,officialPackRuntime:layout.officialPackRuntime});
    if(closed)await executor.close();return executor;
  })();
  return new BytedcliBroker({audit,requestActorAuthorization:host.requestActorAuthorization,discoverCommand: (path, signal) => discoverBytedcliCommand(path, {
    privateRoot: layout.privateRoot, trustedCli, networkEnv: layout.networkEnv, officialPackRuntime: layout.officialPackRuntime,
  }, signal),findSession:host.findSession,operationPolicy,personalLeases:getLeases,currentWorkerGeneration:id=>host.findSession(id)?.workerGeneration,authority:(sessionId,peer,operation,context)=>resolveBytedcliAuthority({...host,operationPolicy,contains:ds=>{
    if(bytecloudBrokerEnabled(host.policy(ds)))markBytedcliStrictSession(ds);
    if(layout.unavailableReason || !layout.runtimeStillCurrent()) return false;
    return bytedcliContainmentAvailable(ds,layout.protectedRoots);
  }},sessionId,peer,operation,context),executor:{execute:async request=>{
    if(closed)return refusal('broker_disabled',request.requestId,request.operation.id);
    return (await getExecutor()).execute(request);
  },retireSession:async (id,generation)=>{await executor?.retireSession(id,generation);},close:async()=>{closed=true;if(pending){const instance=await pending.catch(()=>undefined);await instance?.close();}}}});
}
