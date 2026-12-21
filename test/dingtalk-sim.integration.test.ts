import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { resolveNodeExecutable, spawnBunScript, spawnNodeTsScript } from './helpers/ts-runner.js';
import { DingTalkSim, paths, wait } from './helpers/dingtalk-sim.mjs';
import { inspectDingtalkRuntime } from '../src/im/dingtalk/config/runtime.js';
import { fleetProcessIdentityRuntime, inspectFleetProcess, inspectSupervisorState, signalAttestedFleetProcess } from '../src/core/fleet-process-identity.js';
import { dingtalkLifecycleObservationBudget } from '../src/dashboard/dingtalk/lifecycle-cli.js';

const json = (file:string) => JSON.parse(readFileSync(file, 'utf8'));
async function port() {
  const listener = createServer(); listener.listen(0,'127.0.0.1'); await once(listener,'listening');
  const value = (listener.address() as import('node:net').AddressInfo).port;
  await new Promise<void>(done=>listener.close(()=>done())); return value;
}

it('pairs through Stream, runs a dedicated core and fake CLI under Fleet, and manages the connection through Dashboard', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(),'dingtalk-sim-'))), repo = process.cwd();
  const dist = join(home,'app','dist'), bin = join(home,'bin'), configDir = join(home,'.botmux'), root = join(configDir,'dingtalk');
  const work = join(home,'workspace'), clientDir = join(root,'connections',createHash('sha256').update('sim-client').digest('hex'));
  const config = join(clientDir,'config.json'), state = join(clientDir,'state.json'), runtime = join(clientDir,'runtime.json');
  const task = (id:string):any => existsSync(state) && Object.values(json(state).tasks).find((item:any)=>item.message.messageId===id);
  const phase = (id:string, value:string) => wait(`${id}: ${value}`, ()=>task(id)?.phase===value);
  const sim = new DingTalkSim();
  const children = new Set<ReturnType<typeof spawnNodeTsScript>>();
  const fleetFile=join(configDir,'fleet-state.json'), lifecycleGate=join(home,'hold-dashboard-stop');
  let stage = 'build';
  const token = randomBytes(32).toString('hex'), node = resolveNodeExecutable()!;
  const marker = 'http://127.0.0.1:17771/debug', fakeLog = join(home,'fake-turns.jsonl');
  const answer = `${'填'.repeat(999)}😀\n仿真回复 😀\n\`\`\`text\n${marker}\n${work}/src/demo.ts\n\`\`\`\n  `;
  try {
    for (const dir of [dist,bin,configDir,work]) mkdirSync(dir,{recursive:true,mode:0o700});
    const source = resolve('src');
    const files=readdirSync(source,{recursive:true}) as string[];
    const entryPoints=files.filter(file=>/\.(?:ts|tsx)$/.test(file)&&!file.endsWith('.d.ts')).map(file=>join(source,file));
    await build({entryPoints, outbase:source,outdir:dist,platform:'node',format:'esm',target:'node22',jsx:'automatic',logLevel:'silent'});
    for(const file of files.filter(file=>file.endsWith('.json'))){mkdirSync(dirname(join(dist,file)),{recursive:true});copyFileSync(join(source,file),join(dist,file));}
    copyFileSync(join(dist,'cli.js'),join(dist,'cli-production.js')); copyFileSync(resolve('test/fixtures/dingtalk-sim-cli.mjs'),join(dist,'cli.js'));
    mkdirSync(join(dist,'dashboard-web')); copyFileSync(join(source,'dashboard/web/index.html'),join(dist,'dashboard-web/index.html'));
    copyFileSync(resolve('package.json'),join(home,'app/package.json')); symlinkSync(realpathSync('node_modules'),join(home,'app/node_modules'),'dir');
    const fake = resolve('test/fixtures/fake-codex-app-server.mjs');
    const quote = (text:string)=>`'${text.replace(/'/g,"'\\''")}'`;
    const releaseCli=join(home,'finish-turns'); writeFileSync(releaseCli,'ready');
    writeFileSync(join(bin,'codex'),`#!/bin/sh\nexport FAKE_CODEX_FINAL_TEXT=${quote(answer)} FAKE_CODEX_LOG=${quote(fakeLog)} FAKE_CODEX_FINISH_GATE=${quote(releaseCli)}\nexec ${quote(node)} ${quote(fake)} "$@"\n`,{mode:0o700});
    symlinkSync(node,join(bin,'node'));
    const cli = join(dist,'cli.js'), dashboardPort = await port();
    let corePort = await port(); while (dashboardPort === corePort) corePort = await port();
    await sim.start(); writeFileSync(join(home,'sim.json'),JSON.stringify({base:sim.base}));
    writeFileSync(join(configDir,'bots.json'),'[]',{mode:0o600}); writeFileSync(join(configDir,'.env'),'');
    writeFileSync(join(configDir,'.dashboard-token'),token,{mode:0o600}); writeFileSync(join(configDir,'.dashboard-secret'),randomBytes(32).toString('hex'),{mode:0o600});
    const inherited=Object.fromEntries(Object.entries(process.env).filter(([key])=>
      /^(?:BOTMUX_(?:TMUX_|HC_)|HC_|XDG_)/.test(key) || ['USER','LOGNAME','LANG','TMPDIR','TMUX_TMPDIR','BOTMUX_DAEMON_IPC_BASE_PORT','BOTMUX_TEST_SANDBOX_SCRIPT_LOG'].includes(key)));
    const tmuxShim=process.env.BOTMUX_TMUX_FENCE_LOG && join(dirname(process.env.BOTMUX_TMUX_FENCE_LOG),'bin');
    const hcShim=process.env.BOTMUX_HC_BIN && dirname(process.env.BOTMUX_HC_BIN);
    const env={...inherited,HOME:home,USERPROFILE:home,PATH:[bin,tmuxShim,hcShim,'/usr/bin','/bin'].filter(Boolean).join(':'),
      BOTMUX_FENCED_RUN:'1',BOTMUX_AUTOSTART_UNIT:'1',SHELL:'/bin/sh',BOTMUX_TOPIC_SEARCH:'0',BOTMUX_DINGTALK_ROOT:root,BOTS_CONFIG:join(configDir,'bots.json'),SESSION_DATA_DIR:join(configDir,'data'),
      BOTMUX_DASHBOARD_HOST:'127.0.0.1',BOTMUX_DASHBOARD_PORT:String(dashboardPort),BOTMUX_DASHBOARD_PUBLIC_READONLY:'true'};
    const spawn = (file:string,args:string[]=[],interactive=false)=>{
      const child=spawnNodeTsScript(file,args,{cwd:repo,env,stdio:[interactive?'pipe':'ignore','pipe','pipe']}); children.add(child);
      let output=''; for(const pipe of [child.stdout,child.stderr])pipe!.on('data',chunk=>{output=(output+chunk).slice(-16000);});
      const exit=once(child,'close').then(([code])=>{children.delete(child);return code;}); return {child,exit,output:()=>output};
    };
    stage = 'interactive pairing';
    const terminal=(()=>{
      const child=spawnBunScript(resolve('test/fixtures/dingtalk-sim-tty.mjs'),[],{cwd:repo,env,stdio:['pipe','pipe','pipe']}); children.add(child);
      let output=''; for(const pipe of [child.stdout,child.stderr])pipe!.on('data',chunk=>{output=(output+chunk).slice(-16000);});
      const exit=once(child,'close').then(([code])=>{children.delete(child);return code;}); return {child,exit,output:()=>output};
    })();
    for (const [label,reply] of [['Client ID','sim-client'],['Client Secret','fixture-only'],['本地名称','Offline'],['CLI (','codex-app'],['项目目录',work],['会话后端','tmux'],['模型（',''],['专用 core 端口',String(corePort)],['输入 yes','yes']]) {
      await wait('setup '+label,()=>{if(terminal.child.exitCode!==null)throw new Error(`setup exit ${terminal.child.exitCode}\n${terminal.output()}`);return terminal.output().includes(label);});terminal.child.stdin!.write(reply+'\n');
    }
    const challenge=await wait('challenge',()=>terminal.output().match(/BOTMUX-ID-[a-f0-9]{32,}/)?.[0]);
    sim.frame(sim.message('setup',challenge)); expect(await terminal.exit).toBe(0);
    expect(statSync(config).mode & 0o777).toBe(0o600); expect(statSync(json(config).secretFile).mode & 0o777).toBe(0o600);
    const identity = join(home,'identity.json'), identify = spawn(cli,['sim-identify',config,identity]);
    const nextChallenge = await wait('identify',()=>identify.output().match(/BOTMUX-ID-[a-f0-9]{32,}/)?.[0]);
    expect(nextChallenge).not.toBe(challenge); sim.frame(sim.message('identify',nextChallenge)); expect(await identify.exit).toBe(0);
    expect(json(identity).staffId).toBe('alice'); expect(statSync(identity).mode & 0o777).toBe(0o600);
    stage = 'fleet and dashboard';
    const boot = spawn(cli,['start','--allow-empty']); expect(await boot.exit,boot.output()).toBe(0);
    const origin=`http://127.0.0.1:${dashboardPort}`, headers={cookie:`botmux_dashboard_token=${token}`};
    const request=(path:string,init:RequestInit={})=>fetch(origin+path,{...init,headers:{...headers,...init.headers},signal:AbortSignal.timeout(4000)});
    await wait('dashboard health',async()=>{try{return (await request('/__health')).ok;}catch{return false;}});
    const csrf=(await (await request('/')).text()).match(/name="botmux-csrf" content="([^"]+)"/)?.[1]; assert.ok(csrf);
    const mutate=(path:string,method:string,body={})=>request(path,{method,headers:{origin,'x-botmux-csrf':csrf,'content-type':'application/json'},body:JSON.stringify(body)});
    const rows=async()=>(await (await request('/api/dingtalk/connections')).json()).connections;
    const row=async()=>(await rows())[0]; const id=(await row()).id, api=`/api/dingtalk/connections/${id}`;
    const start=spawn(cli,['dingtalk','start','--config',config,'--json']); expect(await start.exit,start.output()).toBe(0);
    const connected=()=>wait('connected',async()=>{const current=await row();return current.connection==='connected' && !current.operation && current;});
    expect(await connected()).toMatchObject({ownership:'fleet',canRestart:true,restartState:'none'});
    const birth=json(join(clientDir,`managed-core-${id}.json`)); expect(birth.gateway.pid).toBe(json(runtime).pid);
    expect(new Set([birth.core.pid,birth.gateway.pid,json(fleetFile).supervisorPid]).size).toBe(3);
    const peers=sim.peers.length;
    const send=async(id:string,text:string,changes={})=>expect((await sim.ack(sim.message(id,text,changes))).code).toBe(200);
    stage='real CLI passive turn';
    await send('short','短回复'); await phase('short','done');
    const lastText=()=>sim.calls.filter(call=>call.path===paths.passive).at(-1)?.body.markdown.text;
    const chunks=sim.calls.filter(call=>call.path===paths.passive).map(call=>call.body.markdown.text);
    expect(chunks.length).toBeGreaterThan(1);expect(chunks.join('')).toContain('😀\n仿真回复');
    expect(chunks.every(text=>text.trim() && Buffer.byteLength(text)<=3000 && !text.includes('\uFFFD'))).toBe(true);
    expect(lastText()).toContain('仿真回复'); expect(lastText()).not.toContain(marker); expect(lastText()).not.toContain(work);
    expect(readFileSync(fakeLog,'utf8')).toContain('turn/start'); expect(sim.count(paths.oauth)).toBe(0);
    const cfg=async()=>(await (await request(api+'/config')).json());
    const patch=async(body:Record<string,unknown>)=>{const res=await mutate(api+'/config','PATCH',{revision:(await cfg()).revision,...body});expect(res.status).toBe(200);return res.json();};
    const revision=(await cfg()).revision;
    const editors=await Promise.all(Array.from({length:8},async(_,index)=>{
      const displayName=`sim-editor-${index}`, result=await mutate(api+'/config','PATCH',{revision,displayName});
      return {displayName,status:result.status,body:await result.json()};
    }));
    const winners=editors.filter(editor=>editor.status===200);
    expect(winners).toHaveLength(1); expect((await cfg()).displayName).toBe(winners[0].displayName);
    expect(editors.filter(editor=>editor.status===409 && editor.body.error==='dingtalk_configuration_changed')).toHaveLength(7);
    expect(await patch({hideLocalAddresses:false})).toMatchObject({hideLocalAddresses:false,restartState:'none'});
    await send('raw','@bot /tmp/foo',{conversationType:'2'}); await phase('raw','done'); expect(task('raw').request.envelope.rawText).toBe('@bot /tmp/foo');
    expect(lastText()).toContain(marker); expect(lastText()).toContain(work);
    expect(await patch({hideLocalAddresses:true})).toMatchObject({hideLocalAddresses:true,restartState:'none'});
    stage='403 diagnosis';
    for(const [name,conversationType] of [['single','1'],['group','2']]){
      await send(name,'过期任务',{conversationType,sessionWebhookExpiredTime:0}); await phase(name,'failed'); expect(task(name).failureReason).toBe('proactive_permission_denied');
    }
    await send('after','后续被动'); await phase('after','done'); expect(lastText()).not.toContain(marker); expect(sim.peers).toHaveLength(peers);
    expect([sim.count(paths.oauth),sim.count(paths.single),sim.count(paths.group)]).toEqual([1,1,1]); expect(json(runtime).pid).toBe(birth.gateway.pid);
    const logCli=spawn(cli,['dingtalk','logs','--config',config]); expect(await logCli.exit).toBe(0);
    const logApi=await (await request(api+'/logs?source=gateway')).json();
    for(const output of [logCli.output(),logApi.streams.err.text]){
      expect(output.match(/钉钉主动发送被拒绝/g)).toHaveLength(2); expect(output).toContain('sessionWebhook 有效期内的日常短回复不受影响'); expect(output).not.toContain('private-response-marker');
    }
    stage='wire normalization and drain';
    expect((await sim.ack('opaque',{topic:'ping',type:'SYSTEM'})).data).toBe('opaque'); expect((await sim.ack('{}',{topic:'/unknown'})).code).toBe(404);
    sim.peer.send('{'); await sim.ack('{');
    for(const [index,changes] of [{senderCorpId:'foreign'},{senderStaffId:null},{robotCode:null},{chatbotCorpId:null},{conversationType:'2',isInAtList:false}].entries()){
      await send(`ignored-${index}`,'ignore',changes); expect(task(`ignored-${index}`)).toBeFalsy();
    }
    for (const [index,text] of [' /status','@bot /status'].entries()) {await send(`mention-${index}`,text,{conversationType:'2'});await phase(`mention-${index}`,'done');expect(task(`mention-${index}`).kind).toBe('reply');}
    for(const msgtype of ['picture','file','audio','richText']){await send(msgtype,'',{msgtype});await phase(msgtype,'done');expect(lastText()).toContain('仅支持文字');}
    sim.passiveStatus=310000; await send('business','/status'); await phase('business','failed'); expect(task('business').failureReason).toBe('delivery_rejected'); sim.passiveStatus=0;
    expect([sim.count(paths.single),sim.count(paths.group)]).toEqual([1,1]);
    const before=sim.count(paths.passive); await send('after','重复'); expect(sim.count(paths.passive)).toBe(before);
    const previous=sim.peer, pending=sim.frame(sim.message('drain','/status')); sim.frame('',{type:'SYSTEM',topic:'disconnect'});
    sim.openFaults.push(429,500,'timeout');
    await wait('new ticket after retryable failures',()=>sim.peer!==previous,55_000); await phase('drain','done'); expect(sim.acks.some(ack=>ack.headers.messageId===pending && ack.peer!==previous)).toBe(false);
    expect(sim.openFaults).toHaveLength(0);
    const activeBefore=sim.count(paths.single),tokensBefore=sim.count(paths.oauth);
    sim.sendFaults.push(401,202); await send('refresh','/status',{sessionWebhookExpiredTime:Date.now()+30_000});await phase('refresh','done');
    expect(sim.count(paths.oauth)).toBe(tokensBefore+1);expect(sim.count(paths.single)).toBe(activeBefore+2);
    for(const fault of [200,502,'timeout']){
      const name=`unconfirmed-${fault}`; const calls=sim.count(paths.single);sim.sendFaults.push(fault);
      await send(name,'/status',{sessionWebhookExpiredTime:0});await phase(name,'uncertain');
      await send(name,'duplicate',{sessionWebhookExpiredTime:0});expect(sim.count(paths.single)).toBe(calls+1);
    }
    stage='in-flight stop and revoke';
    await send('outside','/repo ../outside');await phase('outside','done'); expect(task('outside').kind).toBe('reply');
    expect(lastText()).toContain('管理请求未获批准');expect(lastText()).not.toContain(work);
    await patch({allowedUsers:['alice','bob','carol'],groupSessionMode:'shared'});
    const started=()=>readFileSync(fakeLog,'utf8').split('\n').filter(line=>line.includes('"method":"turn/start"')).length;
    for(const [name,user,command] of [['stop','carol','/stop'],['revoke','bob','/revoke bob']]){
      const count=started();
      const changes={senderStaffId:user,...(name==='revoke'?{conversationType:'2'}:{})};
      await send('warm-'+name,'准备',changes);await phase('warm-'+name,'done');
      rmSync(releaseCli);
      await send('busy-'+name,'持续任务',changes);await phase('busy-'+name,'running');await wait('CLI turn running',()=>started()>count+1);
      await send('command-'+name,command,name==='stop'?changes:{});await phase('command-'+name,'done');
      await phase('busy-'+name,'cancelling');
      expect(task('busy-'+name).stopRequested).toBe(true);
      if(name==='revoke'){
        const previous=task('busy-revoke'); expect(previous).toMatchObject({revoked:true,detached:true});
        await send('shared-after','新任务',{conversationType:'2',senderStaffId:'carol'});await phase('shared-after','running');
        expect(task('shared-after').sessionId).not.toBe(previous.sessionId);
        expect(task('busy-revoke').phase).toBe('cancelling');
      }
      writeFileSync(releaseCli,'finish');
      await phase('busy-'+name,name==='stop'?'done':'revoked');
    }
    await send('now-unauthorized','ignore',{senderStaffId:'bob',conversationType:'2'});expect(task('now-unauthorized')).toBeFalsy();
    await phase('shared-after','done');
    stage='single owner and interrupted send';
    const duplicate=spawn(cli,['dingtalk','--config',config]); expect(await duplicate.exit).toBe(78); expect(json(runtime).pid).toBe(birth.gateway.pid);
    sim.hold=true; const heldCount=sim.count(paths.passive)+1; await send('crash','/status'); await wait('held POST',()=>sim.count(paths.passive)===heldCount); expect(task('crash').phase).toBe('sending');
    const record=json(runtime), inspected=inspectDingtalkRuntime(record);
    assert.equal(record.pid,birth.gateway.pid); assert.equal(inspected.status,'exact');
    const commandLine=fleetProcessIdentityRuntime.readCommandLine(record.pid); assert.ok(commandLine?.includes(cli)&&commandLine.includes(config));
    expect(signalAttestedFleetProcess({...inspected.attestation,commandLine},'SIGKILL')).toBe(true); sim.hold=false;
    await wait('new generation',()=>json(runtime).pid!==birth.gateway.pid && json(runtime).phase==='connected',60_000);
    const replacement=json(join(clientDir,`managed-core-${id}.json`));
    expect(replacement.core.pid).not.toBe(birth.core.pid); expect(replacement.gateway.pid).toBe(json(runtime).pid);
    const coreEntry=join(dist,'index-core-only.js');
    expect(inspectFleetProcess(birth.core.pid,birth.core.processStart,birth.core.pidNamespace,command=>command.includes(coreEntry)).status).toBe('stale');
    await phase('crash','uncertain'); expect(sim.count(paths.passive)).toBe(heldCount);
    stage='lifecycle';
    for(const action of ['restart','stop','start']){
      if(action==='stop')writeFileSync(lifecycleGate,'hold',{mode:0o600});
      const old=json(runtime).pid; expect((await mutate(api+'/'+action,'POST')).status).toBe(202);
      if(action==='stop'){
        await wait('real lifecycle CLI entered',()=>existsSync(`${lifecycleGate}.entered`));
        await wait('unconfirmed stop',async()=>(await row()).operation?.state==='unconfirmed',dingtalkLifecycleObservationBudget('stop')+15_000);
        const overlap=await mutate(api+'/restart','POST');expect(overlap.status).toBe(409);expect((await overlap.json()).error).toBe('dingtalk_operation_in_progress');
        expect(json(runtime).pid).toBe(old);rmSync(lifecycleGate);
        await wait('stopped',async()=>{const current=await row();return current.gateway==='stopped'&&!current.operation;});
      }
      else {await wait('replacement',()=>json(runtime).pid!==old && json(runtime).phase==='connected',60_000); await connected();}
    }
    for(const status of [401,403]){
      stage='park '+status; sim.openStatus=status; const opens=sim.count(paths.open); sim.peer.close();
      await wait('parked',async()=>(await row()).notRunning?.exitCode===78); await delay(2300); expect(sim.count(paths.open)).toBe(opens+1);
      if(status===401){sim.openStatus=200;expect((await mutate(api+'/start','POST')).status).toBe(202);await connected();}
    }
    expect(sim.errors).toEqual([]);
    console.info('DingTalkSim PASS: paired + identified, Fleet/Dashboard/gateway/dedicated core/fake CLI; passive with zero OAuth, active 403 on both routes, two log readers, hot policy, unknown responses, stop/revoke, reconnect/drain, 78 parking, crash recovery.');
  } catch(error) {
    const details = existsSync(state) ? Object.values(json(state).tasks).map((item:any)=>[item.kind,item.phase,item.failureReason]) : [];
    throw new Error(`${stage}; tasks=${JSON.stringify(details)}; stream opens=${sim.count(paths.open)}, sockets=${sim.peers.length}`,{cause:error});
  } finally {
    rmSync(lifecycleGate,{force:true});
    await Promise.all([...children].map(async child=>{const done=once(child,'close');child.kill('SIGTERM');await done;}));
    if(existsSync(fleetFile)){
      const snapshot=json(fleetFile), inspect=inspectSupervisorState(snapshot);
      if(inspect.status==='exact'){
        const commandLine=fleetProcessIdentityRuntime.readCommandLine(snapshot.supervisorPid);
        assert.ok(commandLine?.includes(join(dist,'index-supervisor.js')));
        assert.ok(signalAttestedFleetProcess({...inspect.attestation,commandLine},'SIGTERM'));
        await wait('isolated supervisor shutdown',()=>inspectSupervisorState(snapshot).status==='stale',60_000);
      }
    }
    if(sim.http) await sim.close(); rmSync(home,{recursive:true,force:true});
  }
},330_000);
