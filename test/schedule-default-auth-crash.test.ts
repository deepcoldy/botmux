import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScheduleAuthorityStore, scheduleAuthorityDbPath } from '../src/services/schedule-authority-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';
import type { ScheduledTask } from '../src/types.js';
import { config } from '../src/config.js';
import * as scheduler from '../src/core/scheduler.js';
import * as scheduleStore from '../src/services/schedule-store.js';
import { updateTaskWithOptionalPrecondition } from '../src/core/schedule-precondition-config.js';
import { activateSchedulePrecondition, resolveSchedulePrecondition, stageSchedulePrecondition } from '../src/services/schedule-precondition-store.js';
const APP='cli_default_crash',ACTOR={larkAppId:APP,openId:'ou_creator',unionId:'on_creator'};
const TASK:ScheduledTask={id:'crash001',name:'query',schedule:'every 1h',parsed:{kind:'interval',minutes:60,display:'every 1h'},prompt:'query',workingDir:'/repo',chatId:'oc_target',larkAppId:APP,enabled:true,createdAt:'2026-12-12T00:00:00.000Z',ownerOpenId:ACTOR.openId,ownerUnionId:ACTOR.unionId};
let root:string,previousDataDir:string;
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(new Date(TASK.createdAt));root=mkdtempSync(join(tmpdir(),'default-auth-crash-'));
  previousDataDir=config.session.dataDir;config.session.dataDir=root;});
afterEach(()=>{config.session.dataDir=previousDataDir;vi.useRealTimers();rmSync(root,{recursive:true,force:true});});
describe('default grant SQLite transaction crash boundaries',()=>{
  it.each(['task','grant','audit','commit'] as const)('recovers correctly after SIGKILL immediately after %s write',phase=>{
    const code=`
      import {ScheduleAuthorityStore} from './src/services/schedule-authority-store.js';
      const root=${JSON.stringify(root)},app=${JSON.stringify(APP)},task=${JSON.stringify(TASK)},actor=${JSON.stringify(ACTOR)},phase=${JSON.stringify(phase)};
      const NativeDate=Date;globalThis.Date=class extends NativeDate{constructor(...args){super(...(args.length?args:[task.createdAt]));}static now(){return NativeDate.parse(task.createdAt);}};
      const store=ScheduleAuthorityStore.open(root);store.initializeApp(app,[]);
      const db=store.db,prepare=db.prepare.bind(db),exec=db.exec.bind(db);
      db.prepare=sql=>{const statement=prepare(sql),run=statement.run.bind(statement);return {get:(...p)=>statement.get(...p),all:(...p)=>statement.all(...p),run:(...args)=>{
        const result=run(...args);
        const hit=phase==='task'&&/INSERT INTO schedule_authority_tasks/.test(sql)||phase==='grant'&&/INSERT INTO schedule_personal_run_authorizations/.test(sql)||phase==='audit'&&/INSERT INTO schedule_personal_run_authorization_audit/.test(sql);
        if(hit)process.kill(process.pid,'SIGKILL');return result;
      }};};
      db.exec=sql=>{const result=exec(sql);if(phase==='commit'&&sql.trim()==='COMMIT;')process.kill(process.pid,'SIGKILL');return result;};
      store.createDirect(task,undefined,actor);process.exit(91);
    `;
    const child=spawnSyncTsEvalWithRepoImports(code,{cwd:process.cwd(),env:{...process.env},encoding:'utf8',timeout:15000});
    expect(child.error,child.stderr).toBeUndefined();expect(child.signal,child.stderr).toBe('SIGKILL');
    const store=ScheduleAuthorityStore.open(root),db=openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
    try{
      const old=store.personalRunAuthorization(APP,TASK.id);
      if(phase==='commit'){expect(store.getRecord(APP,TASK.id)).toMatchObject({runScopes:['bytedcli']});expect(old?.enabled).toBe(true);}
      else{expect(store.getRecord(APP,TASK.id)).toBeUndefined();for(const table of ['schedule_authority_tasks','schedule_personal_run_authorizations','schedule_personal_run_authorization_audit'])expect(db.prepare(`SELECT * FROM ${table} WHERE task_id=?`).all(TASK.id)).toEqual([]);}
      store.createDirect(TASK,undefined,ACTOR);store.createDirect(TASK,undefined,ACTOR);
      expect(store.getRecord(APP,TASK.id)).toMatchObject({runScopes:['bytedcli'],credentialOpenId:ACTOR.openId});
      if(old)expect(store.personalRunAuthorization(APP,TASK.id)).toEqual(old);
      expect(db.prepare('SELECT action FROM schedule_personal_run_authorization_audit WHERE task_id=?').all(TASK.id)).toEqual([{action:'grant'}]);
    }finally{db.close();store.close();}
  });
});

describe('precondition toggle crash ordering',()=>{
  it('never revives an old grant when SIGKILL follows SQLite invalidation before sidecar publication',()=>{
    const task={...TASK,workingDir:root},staged=stageSchedulePrecondition(APP,task.id,{enabled:false,source:{kind:'inline',script:"printf '1'"}});
    let store=ScheduleAuthorityStore.open(root);store.initializeApp(APP,[]);store.createDirect(task);
    store.updateTask(APP,task.id,t=>({...t,preconditionRef:staged.preconditionRef}));
    activateSchedulePrecondition(store.getRecord(APP,task.id)!.task,APP);
    const saved=store.personalRunAuthorization(APP,task.id)!;
    store.setPersonalRunAuthorization(APP,task.id,{enabled:true,actor:ACTOR,taskKey:saved.taskKey,expectedRevision:saved.revision});
    const before=store.personalRunAuthorization(APP,task.id)!;
    const db=openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
    db.prepare(`INSERT INTO schedule_background_executions
      (id,app_id,session_id,task_id,registration_json,revoked) VALUES (?,?,?,?, '{}',0)`)
      .run('11111111-1111-4111-8111-111111111111',APP,'s-crash-toggle',task.id);
    db.close();store.close();
    const code=`
      import {ScheduleAuthorityStore} from './src/services/schedule-authority-store.js';
      import {config} from './src/config.js';
      import * as scheduler from './src/core/scheduler.js';
      import * as scheduleStore from './src/services/schedule-store.js';
      import {updateTaskWithOptionalPrecondition} from './src/core/schedule-precondition-config.js';
      const root=${JSON.stringify(root)},app=${JSON.stringify(APP)},taskId=${JSON.stringify(task.id)};
      config.session.dataDir=root;scheduleStore.setScheduleScope(app);
      const store=ScheduleAuthorityStore.open(root);scheduler.setScheduleAuthorityStore(store);
      scheduler.__setSchedulePersonalDefinitionInvalidationTestHook(()=>process.kill(process.pid,'SIGKILL'));
      updateTaskWithOptionalPrecondition(taskId,{},app,{action:'set-enabled',enabled:true});process.exit(91);
    `;
    const child=spawnSyncTsEvalWithRepoImports(code,{cwd:process.cwd(),env:{...process.env},encoding:'utf8',timeout:15000});
    expect(child.error,child.stderr).toBeUndefined();expect(child.signal,child.stderr).toBe('SIGKILL');
    store=ScheduleAuthorityStore.open(root);
    const recoveredDb=openDatabaseSyncOrThrow(scheduleAuthorityDbPath(root));
    try {
      const current=store.getRecord(APP,task.id)!;
      expect(resolveSchedulePrecondition(current.task,APP)).toMatchObject({kind:'configured',enabled:false});
      expect(store.personalRunAuthorization(APP,task.id)).toMatchObject({enabled:false});
      expect(store.personalRunAuthorization(APP,task.id)!.revision).not.toBe(before.revision);
      expect(current.runScopes).toEqual([]);expect(current.credentialOpenId).toBeUndefined();
      expect(recoveredDb.prepare('SELECT revoked FROM schedule_background_executions WHERE id=?')
        .get('11111111-1111-4111-8111-111111111111')).toEqual({revoked:1});
    } finally {recoveredDb.close();store.close();}
  });
});
