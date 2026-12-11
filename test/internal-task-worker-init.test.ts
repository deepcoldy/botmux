import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { loadWorkerPoolFunction } from './helpers/worker-pool-function-harness.js';
import { hasInternalTaskWorkerSession, InternalTaskWorkerInbox } from '../src/services/internal-task-transport.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
const dirs:string[]=[];
afterEach(()=>dirs.splice(0).forEach(dir=>rmSync(dir,{recursive:true,force:true})));
function fixture() {
 const dir=mkdtempSync(join(tmpdir(),'internal-worker-init-'));dirs.push(dir);
 const flags=loadWorkerPoolFunction<(ds:any)=>{internalTaskExecution?:true}>('internalTaskWorkerInitFlags',
  {config:{session:{dataDir:dir}},hasInternalTaskWorkerSession});
 return {dir,flags,ds:{larkAppId:'worker',session:{sessionId:'ordinary-session'}}};
}
function register(dir:string) {
 const inbox=new InternalTaskWorkerInbox(dir,'worker');
 const offer:InternalTaskEnvelope={version:1,eventId:'offer',kind:'OFFER',sourceAppId:'main',targetAppId:'worker',
  parentTaskId:'parent',taskId:'task',planRevision:1,attempt:1,seq:1,executionChatId:'internal',executionRootId:'root',payload:{}};
 expect(inbox.acceptControl(offer,'a'.repeat(64))).toBe('processed');
 const claim=inbox.claimOffers()[0];expect(inbox.completeStart(claim)).toBe(true);return claim;
}
describe('production worker-init internal classification',()=>{
 it('ordinary sessions remain ordinary and do not create a transport store',()=>{
  const {dir,flags,ds}=fixture();expect(flags(ds)).toEqual({});expect(readdirSync(dir)).toEqual([]);
 });
 it('explicit internal marker including malformed marker forces protected identity lookup',()=>{
  const {flags,ds}=fixture();Object.assign(ds.session,{internalTask:undefined});expect(flags(ds)).toEqual({internalTaskExecution:true});
 });
 it('durable inbox retains internal classification when session marker disappears across restart',()=>{
  const {dir,flags,ds}=fixture(),claim=register(dir);ds.session.sessionId=claim.sessionId;
  expect(flags(ds)).toEqual({internalTaskExecution:true});
  expect(hasInternalTaskWorkerSession(dir,'worker',claim.sessionId)).toBe(true);
  expect(flags({...ds,session:{sessionId:claim.sessionId}})).toEqual({internalTaskExecution:true});
 });
 it('corrupt inbox cannot become an ordinary worker launch',()=>{
  const {dir,flags,ds}=fixture(),claim=register(dir);ds.session.sessionId=claim.sessionId;
  const directory=join(dir,'internal-task-transport-v1');
  const path=join(directory,readdirSync(directory).find(name=>name.endsWith('.sqlite'))!);
  writeFileSync(path,'damaged-inbox');expect(()=>flags(ds)).toThrow();expect(readFileSync(path,'utf8')).toBe('damaged-inbox');
 });
 it('same-host and unknown internal tasks install managed wrappers while ordinary/independent stay unchanged',()=>{
  const {flags,ds}=fixture(), cfg={triggerUserAuth:{enabled:false,tools:[]},larkToolBinding:false};
  const project=loadWorkerPoolFunction<(ds:any,cfg:any)=>any>('internalTaskWorkerBotConfig',{internalTaskWorkerInitFlags:flags});
  expect(project(ds,cfg)).toBe(cfg);
  Object.assign(ds.session,{internalTask:{authorityMode:'original-user'}});
  expect(project(ds,cfg)).toMatchObject({larkToolBinding:true,triggerUserAuth:{enabled:true,tools:['lark-cli','bytedcli']}});
  Object.assign(ds.session,{internalTask:undefined});expect(project(ds,cfg).triggerUserAuth.enabled).toBe(true);
  Object.assign(ds.session,{internalTask:{authorityMode:'independent'}});expect(project(ds,cfg)).toBe(cfg);
  expect(cfg.triggerUserAuth.enabled).toBe(false);
 });
 it('both actual init object construction paths include the protected flag (fork and reattach)',()=>{
  const source=ts.createSourceFile('worker-pool.ts',readFileSync(new URL('../src/core/worker-pool.ts',import.meta.url),'utf8'),ts.ScriptTarget.Latest,true);
  const initializers:ts.ObjectLiteralExpression[]=[];
  function visit(n:ts.Node):void {if(ts.isBinaryExpression(n)&&n.left.getText(source)==='initMsg'&&ts.isObjectLiteralExpression(n.right)&&n.right.properties.some(p=>ts.isPropertyAssignment(p)&&p.name.getText(source)==='type'&&p.initializer.getText(source)==="'init'")) initializers.push(n.right);ts.forEachChild(n,visit);}
  visit(source);expect(initializers).toHaveLength(2);
  const {flags,ds}=fixture();Object.assign(ds.session,{internalTask:{}});
  for(const initializer of initializers){
   // Execute the actual identity fields/spread from each production initializer,
   // not a copied fixture. Omitting either spread makes this regression fail.
   const fields=initializer.properties.filter(p=>ts.isPropertyAssignment(p)&&p.name.getText(source)==='type'
     || ts.isSpreadAssignment(p)&&p.expression.getText(source).startsWith('internalTaskWorkerInitFlags('));
   const js=ts.transpileModule(`return ({${fields.map(p=>p.getText(source)).join(',')}});`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
   const init=new Function('ds','internalTaskWorkerInitFlags',js)(ds,flags);
   expect(init).toEqual({type:'init',internalTaskExecution:true});
  }
 });
});
