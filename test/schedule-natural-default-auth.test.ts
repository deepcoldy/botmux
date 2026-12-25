import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { config } from '../src/config.js';
import { registerBot,getBot } from '../src/bot-registry.js';
import { canOperate } from '../src/im/lark/event-dispatcher.js';
import { bytecloudBrokerEnabled } from '../src/core/identity-policy.js';
const APP='cli_natural_auth',ACTOR={larkAppId:APP,openId:'ou_creator',unionId:'on_creator'};
const mixed={enabled:true,tools:['bytedcli'] as any,capabilities:['bytecloud'] as any,bytecloudExecution:'read-machine-write-actor' as const};
// 非文本断言：执行真实命令函数及宿主存储，不断言源码文本或布局。
const source=ts.createSourceFile('command-handler.ts',readFileSync('src/core/command-handler.ts','utf8'),ts.ScriptTarget.Latest,true);
const handler=source.statements.find(node=>ts.isFunctionDeclaration(node)&&node.name?.text==='handleScheduleCommand')!;
const code=ts.transpileModule(handler.getText(source)+'\n return handleScheduleCommand;',{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
let root:string,store:ScheduleAuthorityStore,bot:ReturnType<typeof registerBot>,allowed:string[];
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
  root=mkdtempSync(join(tmpdir(),'natural-default-auth-'));config.session.dataDir=join(root,'data');
  store=ScheduleAuthorityStore.open(config.session.dataDir);store.initializeApp(APP,[]);scheduler.setScheduleAuthorityStore(store);scheduler.setOwnerFilter(APP,true);
  scheduleStore.__resetScheduleStoreForTest();scheduleStore.setScheduleScope(APP);
  allowed=['ou_creator','ou_owner'];bot=registerBot({larkAppId:APP,larkAppSecret:'',cliId:'codex',apiOnly:true,allowedUsers:allowed,defaultWorkingDir:root,triggerUserAuth:{...mixed}});
  Object.defineProperty(bot,'resolvedAllowedUsers',{get:()=>allowed,configurable:true});});
afterEach(()=>{scheduler.stopScheduler();scheduler.setScheduleAuthorityStore(null);store.close();vi.restoreAllMocks();vi.useRealTimers();rmSync(root,{recursive:true,force:true});});
function run(openId:string|undefined,unionId:string|undefined,reply=vi.fn(async()=>{})){
  const scope={scheduler,scheduleStore,canOperate,getBot,bytecloudBrokerEnabled,localeForBot:()=> 'zh',scheduleTimeZone:()=> 'UTC',
    sessionKey:(r:string,a:string)=>a+':'+r,commandSessionKey:(_deps:unknown,r:string,a:string)=>a+':'+r,resolveScheduleWorkingDir:()=>root,expandHome:(d:string)=>d,t:(key:string)=>key,logger:{info:()=>{}},
    worktreeNoticeRedacted:()=>false,scrubWorktreeNoticeText:(_app:string,text:string)=>text};
  const fn=new Function('scope',`with(scope){${code}}`)(scope);
  return fn('每小时查询服务','om_root','oc_target',{activeSessions:new Map(),sessionReply:reply},APP,openId,unionId);
}
describe('natural schedule automatic grant real host components',()=>{
  it('atomically grants its verified creator before awaiting delivery and preserves manual revoke after a slow reply',async()=>{
    let release!:()=>void;const hold=new Promise<void>(r=>release=r),reply=vi.fn(async()=>hold);
    const pending=run(ACTOR.openId,ACTOR.unionId,reply);
    expect(reply).toHaveBeenCalledOnce();const task=store.listTasks(APP)[0]!;
    expect(store.getRecord(APP,task.id)).toMatchObject({runScopes:['bytedcli'],credentialOpenId:ACTOR.openId});
    const saved=store.personalRunAuthorization(APP,task.id)!;store.setPersonalRunAuthorization(APP,task.id,{enabled:false,taskKey:saved.taskKey,expectedRevision:saved.revision});
    vi.setSystemTime(new Date('2026-12-12T00:03:00Z'));release();await pending;
    expect(store.personalRunAuthorization(APP,task.id)?.enabled).toBe(false);
  });
  it.each(['mode-off','permission-off','ownerless','union-missing'] as const)('does not make automatic personal consent without a trusted eligible creator: %s',async action=>{
    if(action==='mode-off')bot.config.triggerUserAuth={...mixed,enabled:false};
    if(action==='permission-off')allowed=['ou_owner'];
    await run(action==='ownerless'?undefined:ACTOR.openId,action==='union-missing'?undefined:ACTOR.unionId);
    const task=store.listTasks(APP)[0]!;expect(task).toBeDefined();expect(store.getRecord(APP,task.id)?.runScopes).toEqual([]);
  });
});
