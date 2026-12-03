/** Test carrier only: the runtime lives in a separate native event loop.
 * No core algorithm is replaced. Only external worker/lease I/O and transport
 * delivery are fixtures. The carrier is inert without the explicit probe argv. */
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BotSnapshot, RunNodeRequest, RunNodeResult } from '../../src/workflows/v3/contract.js';
import type { ExecutionCapacityGrant, ExecutionCapacityPort, AttemptLeaseBinding } from '../../src/workflows/v3/runtime-host-contract.js';
import { closeNativeExternalLease, nativeExternalLeaseProvider, nativeReceiverFetch, NATIVE_RECEIVER_BOOT_ID } from './execution-capacity-v3-native-receiver.js';
import { spawnNodeTsScript } from './ts-runner.js';

async function main() {
  if (process.argv[2] !== '--guard-probe') return;
  if (process.env.BOTMUX_FENCED_RUN !== '1' || process.env.BOTMUX_NO_CLAIM !== '1') throw new Error('native guard probe requires repository fences');
  const dataDir = resolve(process.argv[3]!), evidence = resolve(process.argv[4]!);
  const scenario=process.argv[5] ?? 'control';
  if (!['control','proposal','peer-blocked','peer-failed'].includes(scenario)) throw new Error('unknown native test scenario');
  if (!dataDir.startsWith(resolve(process.env.SESSION_DATA_DIR!) + '/')) throw new Error('child data must be inside inherited test data fence');
  mkdirSync(dataDir, { recursive: true }); mkdirSync(evidence, { recursive: true });
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'private-global.json');
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  const { registerBot } = await import('../../src/bot-registry.js');
  const { invalidateGlobalConfigCache } = await import('../../src/global-config.js');
  const store = await import('../../src/services/session-store.js');
  const { config } = await import('../../src/config.js');
  const { admitExecutionCapacity, releaseExecutionCapacityAfterTeardown } = await import('../../src/services/execution-capacity.js');
  const { resolveExecutionConcurrencyPolicy } = await import('../../src/core/execution-capacity-policy.js');
  const { executionCapacitySubjectDriver } = await import('../../src/core/execution-capacity-drivers.js');
  const { initWorkerPool, setActiveSessionsRegistry, drainExecutionCapacityQueue, getDaemonBootId } = await import('../../src/core/worker-pool.js');
  const { createBotmuxExecutionCapacityPort, routeExecutionCapacityPorts } = await import('../../src/workflows/v3/botmux-execution-capacity.js');
  const { createRemoteExecutionCapacityPort } = await import('../../src/workflows/v3/execution-capacity-ipc.js');
  const { readExecutionCapacityPreparation } = await import('../../src/workflows/v3/execution-capacity-preparation.js');
  const { runWorkflow } = await import('../../src/workflows/v3/shared-node-runtime.js');
  const { validateDag } = await import('../../src/workflows/v3/dag.js');
  const { readJournal } = await import('../../src/workflows/v3/journal.js');
  const { applyV3RunEdit } = await import('../../src/workflows/v3/run-edit.js');
  const { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce, loadAuthorizedV3Run } = await import('../../src/workflows/v3/run-envelope.js');
  const { serializeFrozenBotSnapshots } = await import('../../src/workflows/v3/bot-resolve.js');
  const { readAndValidateManifest } = await import('../../src/workflows/v3/manifest.js');
  invalidateGlobalConfigCache();
  if (config.session.dataDir !== dataDir) throw new Error('native config data fence mismatch');
  const A = 'guard224a_local_A', B = 'guard224a_remote_B', runId = 'guard224a-native-proposal';
  const runDir = join(dataDir, runId), journalPath = join(runDir, 'journal.ndjson'); mkdirSync(runDir, { recursive: true });
  const acquired: AttemptLeaseBinding[] = [], nativeStarts: Array<{node: string; attempt: string; receiver: string}> = [];
  const emit = (kind: string, value: Record<string, unknown>) => {
    const event = { kind, at: new Date().toISOString(), pid: process.pid, ...value };
    appendFileSync(join(evidence, 'carrier-events.ndjson'), JSON.stringify(event) + '\n'); process.send?.(event);
  };
  const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
  async function ready(predicate: () => boolean, reason: string, ms = 10000) {
    const end = Date.now() + ms; while (!predicate() && Date.now() < end) await sleep(10);
    if (!predicate()) throw new Error('native fixture prerequisite missing: ' + reason);
  }
  for (const app of [A,B]) registerBot({ larkAppId: app, larkAppSecret: '', apiOnly: true, cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  setActiveSessionsRegistry(undefined); initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 0, closeSession: () => {}, sessionReply: async () => 'fixture-no-network' });
  store.init(A);
  const provider = nativeExternalLeaseProvider(binding => { acquired.push(structuredClone(binding)); });
  const local = createBotmuxExecutionCapacityPort(A, { leaseProvider: provider });
  const row = store.createSession('oc_guard224a_holder', 'om_guard224a_holder', 'ordinary no-spawn holder', 'group');
  const held = admitExecutionCapacity({ botId: A, sessionId: row.sessionId, bootId: getDaemonBootId(),
    policy: resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 1 }),
    request: { id: 'guard224a-holder', kind: 'fork', payload: { content: 'ordinary original input' }, turnId: 'guard224a-holder', state: 'prepared', admittedAt: Date.now() } });
  if (held.kind !== 'dispatch') throw new Error('native ordinary control was not admitted');
  let receiverChild: ChildProcess | undefined;
  try {
    const receiverData = join(dataDir, 'receiver-B'); mkdirSync(receiverData, { recursive: true });
    receiverChild = spawnNodeTsScript(join(process.cwd(), 'test/helpers/execution-capacity-v3-native-receiver.ts'), ['--receiver-server', B, dataDir, join(evidence, 'receiver-B')],
      { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: receiverData }, stdio: ['ignore','pipe','pipe','ipc'] });
    receiverChild.stdout!.on('data', b => appendFileSync(join(evidence, 'receiver.stdout.raw'), b));
    receiverChild.stderr!.on('data', b => appendFileSync(join(evidence, 'receiver.stderr.raw'), b));
    const receiverExit = new Promise<{code: number|null; signal: NodeJS.Signals|null}>(resolve => receiverChild!.once('close', (code,signal) => resolve({code,signal})));
    receiverChild.on('message', m => { if ((m as any)?.kind === 'response') appendFileSync(join(evidence, 'signed-ipc-responses.ndjson'), JSON.stringify(m)+'\n'); });
    const receiver = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('native receiver start bound')),10000);
      receiverChild!.on('message', m => { if ((m as any)?.kind === 'ready') { clearTimeout(timer); resolve(m); } });
      receiverChild!.once('error', e => { clearTimeout(timer); reject(e); });
      receiverChild!.once('exit', (code,signal) => { clearTimeout(timer); reject(new Error(`native receiver premature exit ${code}/${signal}`)); });
    });
    emit('receiver-ready', { receiver, spawnargs: receiverChild.spawnargs });
    const transport = nativeReceiverFetch(receiverChild);
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      appendFileSync(join(evidence, 'signed-ipc-requests.ndjson'), JSON.stringify({ url: String(args[0]), method: args[1]?.method, headers: Object.fromEntries(new Headers(args[1]?.headers)), body: args[1]?.body })+'\n');
      return await transport(...args);
    }) as typeof fetch;
    const remote = createRemoteExecutionCapacityPort({ daemon: { larkAppId: B, ipcPort: receiver.port, bootInstanceId: NATIVE_RECEIVER_BOOT_ID, executionCapacityIpcProtocol: 'v1' }, secret: 'native-capacity-synthetic-ipc-secret', fetchImpl });
    await remote.validateReceiver!(B);
    const routed = routeExecutionCapacityPorts(new Map([[A,local],[B,remote]]));
    let deliveryRelease!: () => void; const delivery = new Promise<void>(r => { deliveryRelease = r; });
    let barrierGrant: ExecutionCapacityGrant | undefined;
    const capacity: ExecutionCapacityPort = { ...routed, async reserve(p,signal) {
      const grant = await routed.reserve(p,signal);
      if (p.subject.attemptId === 'A#001/attempts/001') {
        barrierGrant = grant;
        const observation = { prepared: p, grant, ledgerA: store.readExecutionCapacityState(A), acquired, nativeStarts,
          driverPresent: !!executionCapacitySubjectDriver(p.subject.subjectId), sessionAbsent: !store.getOwnedSession(p.subject.subjectId), journal: readJournal(journalPath),
          runDir, journalPath, sqliteA: join(store.sessionStoreSqliteDir(A,dataDir),'sessions.db'), sqliteB: join(receiver.sqliteDir,'sessions.db'), holder: { sessionId: row.sessionId, token: held.token } };
        writeFileSync(join(evidence,'grant-ack.json'),JSON.stringify(observation,null,2)); emit('grant-ack',observation);
        await delivery;
      }
      return grant;
    } };
    const finishReceiver = async () => {
      receiverChild!.send({kind:'stop'}); const end=await Promise.race([receiverExit,sleep(5000).then(()=>undefined)]);
      if (!end) throw new Error('receiver cleanup bound'); emit('receiver-joined',{...end,receiverPid:receiverChild!.pid});
      if (end.code !== 0 || end.signal !== null) throw new Error('receiver did not cleanly exit');
    };
    let finishRemote!: () => void; const remoteCompletion=new Promise<void>(resolve=>{finishRemote=resolve;});
    const dag = validateDag({ runId, nodes: ['A','B'].map(id => ({ id, bot: id, type: 'goal', goal: `original goal ${id}`, depends: [], inputs: [] })) });
    const snapshots = new Map<string,BotSnapshot>([['A',{larkAppId:A,cliId:'codex',workingDir:dataDir}],['B',{larkAppId:B,cliId:'codex',workingDir:dataDir}]]);
    writeFileSync(join(runDir,'dag.json'),JSON.stringify(dag)); writeFileSync(join(runDir,'bots.snapshot.json'),JSON.stringify(serializeFrozenBotSnapshots(snapshots)));
    const chatBinding = { larkAppId:A,chatId:'oc_guard224a_run',ownerOpenId:'ou_guard224a_owner' };
    publishRunEnvelopeOnce(runDir,makeManualCliRunEnvelope({runId,createdAt:new Date().toISOString(),authorizedAt:new Date().toISOString(),chatBinding,
      artifacts:{dag:artifactRef(runDir,'dag.json'),botSnapshots:artifactRef(runDir,'bots.snapshot.json')}}));
    if (loadAuthorizedV3Run(runDir).dag.runId !== runId) throw new Error('actual authorized envelope mismatch');
    const runNode = async (request:RunNodeRequest):Promise<RunNodeResult> => {
      if (!request.executionCapacityGrant) throw new Error('enabled worker port must carry actual capacity grant');
      await capacity.beforeDispatch(request.executionCapacityGrant,'spawn'); await capacity.beforeDispatch(request.executionCapacityGrant,'init'); await capacity.beforeDispatch(request.executionCapacityGrant,'input');
      capacity.nativeAccepted(request.executionCapacityGrant); nativeStarts.push({node:request.node.id,attempt:request.attemptId,receiver:request.botSnapshot.larkAppId});
      const content = `native fixture output ${request.node.id}`; writeFileSync(join(request.outputDir,'out.md'),content);
      const failedPeer=request.node.id==='B' && scenario.startsWith('peer-');
      writeFileSync(request.env.BOTMUX_GOAL_MANIFEST_PATH,JSON.stringify({schemaVersion:1,status:failedPeer?'fail':'ok',summary:'external worker fixture result',files:[{name:'out',path:'out.md',kind:'markdown',bytes:Buffer.byteLength(content),sha256:createHash('sha256').update(content).digest('hex'),mime:'text/markdown'}],
        ...(failedPeer?{error:{code:scenario==='peer-blocked'?'GUARD224A_PEER_BLOCKED':'GUARD224A_PEER_FAILED',message:'synthetic external worker failure',retryable:scenario==='peer-blocked'}}:{})}));
      if (request.node.id==='B') await remoteCompletion;
      closeNativeExternalLease({runId:request.runId,attemptId:request.attemptId,attemptDir:request.attemptDir});
      return {status:'ok',manifestPath:request.env.BOTMUX_GOAL_MANIFEST_PATH};
    };
    const running = runWorkflow(dag,{executionCapacity:capacity,attemptLeaseProvider:provider,runNode,resolveBotSnapshot:s=>snapshots.get(s!)!,
      validateManifest:async(path,output)=>({ok:true,manifest:await readAndValidateManifest(path,output)})},
      {baseDir:dataDir,authorizedArtifacts:true,frozenBotSnapshots:snapshots,globalConcurrency:2,perBotConcurrency:1,perCliConcurrency:2,chatBinding});
    void running.catch(e => emit('runtime-error',{error:String(e)}));
    const prepared = () => readExecutionCapacityPreparation({runId,attemptId:'A#001/attempts/001',attemptDir:join(runDir,'A#001/attempts/001')});
    await ready(()=> { const p=prepared(); return !!p && store.readExecutionCapacityState(A)?.records[p.subject.subjectId]?.phase==='waiting_for_capacity' && nativeStarts.some(e=>e.node==='B'); }, 'real A queued and signed remote B executing');
    const location={runDir,journalPath,sqliteA:join(store.sessionStoreSqliteDir(A,dataDir),'sessions.db'),sqliteB:join(receiver.sqliteDir,'sessions.db'),holder:{sessionId:row.sessionId,token:held.token}};
    emit('durable-wait',{...location,prepared:prepared(),ledgerA:store.readExecutionCapacityState(A),journal:readJournal(journalPath),driverPresent:!!executionCapacitySubjectDriver(prepared()!.subject.subjectId)});
    finishRemote();
    if (scenario.startsWith('peer-')) {
      const outcome=await running;
      const boundary={...location,outcome,prepared:prepared(),ledgerA:store.readExecutionCapacityState(A),acquired,nativeStarts,journal:readJournal(journalPath),driverPresent:!!executionCapacitySubjectDriver(prepared()!.subject.subjectId)};
      writeFileSync(join(evidence,'run-boundary.json'),JSON.stringify(boundary,null,2));emit('run-boundary',boundary);
      if (!releaseExecutionCapacityAfterTeardown(A,row.sessionId,undefined,held.token)) throw new Error('peer boundary holder release not qualified');
      drainExecutionCapacityQueue(1);await sleep(150);
      const observed={...location,outcome,prepared:prepared(),ledgerA:store.readExecutionCapacityState(A),acquired,nativeStarts,journal:readJournal(journalPath),grantAfterBoundary:barrierGrant,driverPresent:!!executionCapacitySubjectDriver(prepared()!.subject.subjectId)};
      writeFileSync(join(evidence,'outcome.json'),JSON.stringify(observed,null,2));emit('outcome',observed);
      await finishReceiver();return;
    }
    await ready(()=>readJournal(journalPath).some(e=>e.type==='nodeSucceeded'&&e.nodeId==='B'),'native successful peer control');
    if (!releaseExecutionCapacityAfterTeardown(A,row.sessionId,undefined,held.token)) throw new Error('ordinary no-spawn release not qualified');
    drainExecutionCapacityQueue(1);
    await ready(()=>!!barrierGrant,'actual delivered grant acknowledgement');
    const decisionTask = new Promise<'proposal'|'control'>(resolve => {
      process.on('message',m=> { if ((m as any)?.kind==='continue' && ['proposal','control'].includes((m as any).decision)) resolve((m as any).decision); });
    });
    emit('decision-ready',{grant:barrierGrant});
    const decision = await decisionTask;
    if (decision==='proposal') {
      const proposal = applyV3RunEdit({baseDir:dataDir,runId,baseRevision:1,patch:[{op:'updateNode',nodeId:'A',set:{goal:'proposed replacement goal'}}],caller:{openId:'ou_guard224a_other',origin:'human'},resolveNewBotSnapshot:()=>{throw new Error('no receiver added');}});
      const boundary={proposal,prepared:prepared(),ledgerA:store.readExecutionCapacityState(A),acquired,nativeStarts,journal:readJournal(journalPath)};
      writeFileSync(join(evidence,'proposal-boundary.json'),JSON.stringify(boundary,null,2));emit('proposal-committed',boundary);
    } else emit('control-released',{grant:barrierGrant});
    deliveryRelease();
    const outcome = await running;
    const observed={outcome,prepared:prepared(),ledgerA:store.readExecutionCapacityState(A),acquired,nativeStarts,journal:readJournal(journalPath)};
    writeFileSync(join(evidence,'outcome.json'),JSON.stringify(observed,null,2)); emit('outcome',observed);
    await finishReceiver();
    process.exitCode=0;
  } catch(error) {
    emit('carrier-error',{error:String(error),stack:error instanceof Error?error.stack:undefined}); throw error;
  }
}
if (process.argv[2] === '--guard-probe') void main().then(()=>process.exit(0),e=>{console.error(e);process.exit(1);});
