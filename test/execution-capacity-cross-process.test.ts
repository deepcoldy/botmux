import './helpers/require-fenced-data-dir.js';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { createRemoteExecutionCapacityPort } from '../src/workflows/v3/execution-capacity-ipc.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { runWorkflow } from '../src/workflows/v3/runtime.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { appendEventDurable } from '../src/workflows/v3/journal.js';
import type { AttemptLeaseBinding, AttemptLeaseProvider } from '../src/workflows/v3/runtime-host-contract.js';
const SOURCE = 'capacity_process_source', RECEIVER = 'capacity_process_receiver', SECRET = 'owned-process-fixture';
let child: ChildProcess | undefined; let descriptor: { larkAppId: string; ipcPort: number; bootInstanceId: string; executionCapacityIpcProtocol: 'v1' }; let stderr: string;
function message(command: string) {
  const process = child!;
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`receiver fixture ${command} timeout: ${stderr}`)), 15_000);
    const onMessage = (event: any) => { if (event?.command !== command) return; clearTimeout(timer); process.off('message', onMessage); resolve(event.value); };
    process.on('message', onMessage); process.send!({ command });
  });
}
async function startReceiver() {
  child = spawnTsEvalWithRepoImports(`
    import { readFileSync } from 'node:fs'; import { join } from 'node:path';
    import { registerBot } from './src/bot-registry.js'; import * as store from './src/services/session-store.js';
    import { admitExecutionCapacity, releaseExecutionCapacityAfterTeardown } from './src/services/execution-capacity.js';
    import { resolveExecutionConcurrencyPolicy } from './src/core/execution-capacity-policy.js';
    import { startIpcServer, setIpcAuthSecret, setLarkAppId } from './src/core/dashboard-ipc-server.js';
    import { generateWorkflowDaemonBootInstanceId } from './src/workflows/v3/daemon-ipc-auth.js';
    const app=${JSON.stringify(RECEIVER)}, secret=${JSON.stringify(SECRET)}, base=${JSON.stringify(join(dataDir, 'runs'))};
    registerBot({larkAppId:app,larkAppSecret:'',apiOnly:true,cliId:'claude-code',executionConcurrency:{enabled:true,totalPerBot:1,defaultPerInitiator:10}}); store.init(app); setLarkAppId(app); setIpcAuthSecret(secret);
    const policy=resolveExecutionConcurrencyPolicy({enabled:true,totalPerBot:1,defaultPerInitiator:10});
    const row=store.createSession('oc_receiver','om_receiver','occupied receiver','group');
    const held=admitExecutionCapacity({botId:app,sessionId:row.sessionId,policy,bootId:'receiver',request:{id:'owned-busy',kind:'input',payload:{content:'receiver busy'},turnId:'owned-busy',state:'prepared',admittedAt:Date.now()}});
    const external=(binding)=>{try{const record=JSON.parse(readFileSync(join(binding.attemptDir,'provider.json'),'utf8'));return record.binding.runId===binding.runId&&record.binding.attemptId===binding.attemptId&&record.binding.attemptDir===binding.attemptDir?record:null;}catch{return null;}};
    const provider={acquire(){throw new Error('only source external provider acquires');},lookup(binding){const record=external(binding);return record?{status:'present',acquisition:record.acquisition}:{status:'absent'};},closeBeforeExecution(){},drainExternallyOwned(binding){const record=external(binding);return record?.closed?{status:'closed',finalizeAfterProof(){}}:{status:'pending'};},cleanupSettled(){}};
    let server, boot;
    async function install(){boot=generateWorkflowDaemonBootInstanceId();server=await startIpcServer({port:server?.port??0,host:'127.0.0.1',authRequired:true,executionCapacity:{bootInstanceId:boot,baseDir:base,leaseProvider:provider}});return {larkAppId:app,ipcPort:server.port,bootInstanceId:boot,executionCapacityIpcProtocol:'v1'};}
    const initial=await install();
    process.on('message',async event=>{try{let value;
      if(event.command==='ready') value=initial;
      if(event.command==='release'){releaseExecutionCapacityAfterTeardown(app,row.sessionId,undefined,held.token);value=true;}
      if(event.command==='restart'){await server.close();value=await install();}
      if(event.command==='finish'){await server.close();process.send({command:event.command,value:true});process.exit(0);}
      process.send({command:event.command,value});
    }catch(error){process.send({command:event.command,value:{error:String(error)}});}});
  `, { cwd: process.cwd(), env: { ...process.env, SESSION_DATA_DIR: dataDir, BOTMUX_NO_CLAIM: '1' }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  stderr = ''; child.stderr?.on('data', chunk => { stderr += chunk.toString(); }); child.stdout?.on('data', () => {});
  descriptor = await message('ready'); expect(descriptor.executionCapacityIpcProtocol).toBe('v1');
  expect(child.pid).not.toBe(process.pid); console.info('[capacity-process]', { senderPid: process.pid, receiverPid: child.pid, sender: SOURCE, receiver: RECEIVER });
}
function authorize(runId: string) {
  const runDir = join(dataDir, 'runs', runId); mkdirSync(runDir, { recursive: true });
  const dag = validateDag({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'original workflow input' }] });
  const snapshot = { larkAppId: RECEIVER, cliId: 'claude-code' as const, workingDir: dataDir };
  writeFileSync(join(runDir, 'dag.json'), JSON.stringify(dag)); writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(new Map([['', snapshot]]))));
  publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: { larkAppId: SOURCE, chatId: 'oc_source', ownerOpenId: 'ou_not_a_creator' }, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
  return { dag, snapshot, runDir };
}
async function receiverRows() {
  const response = await fetchDaemonIpc(descriptor.ipcPort, '/api/execution-capacity', {}, SECRET); expect(response.status).toBe(200); return (await response.json() as any).subjects;
}
beforeEach(async () => { dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'capacity-process-'))); registerBot({ larkAppId: SOURCE, larkAppSecret: '', apiOnly: true, cliId: 'claude-code' }); registerBot({ larkAppId: RECEIVER, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 10 } }); store.init(SOURCE); await startReceiver(); });
afterEach(async () => {
  if (child && child.exitCode === null) {
    const process = child; const exited = new Promise<void>(resolve => process.once('exit', () => resolve()));
    await message('finish'); await exited;
  }
  child = undefined; rmSync(dataDir, { recursive: true, force: true });
});
describe('cross-process receiving capacity through real runtime and native SQLite IPC', () => {
  it('cannot bypass a busy receiver absent from the sender map, and waits for authenticated bind/dispatch before native input', async () => {
    const { dag, snapshot } = authorize('process-runtime'); const capacity = createRemoteExecutionCapacityPort({ daemon: descriptor, secret: SECRET }); await capacity.validateReceiver!(RECEIVER);
    const acq = { auditKind: 'attemptLease' as const, hostToken: { receiver: RECEIVER, executor: 'fixture-external' } }; let acquired: AttemptLeaseBinding | undefined;
    const acquire = vi.fn((binding: AttemptLeaseBinding) => { acquired = binding; writeFileSync(join(binding.attemptDir, 'provider.json'), JSON.stringify({ binding, acquisition: acq, closed: false })); return acq; });
    const provider: AttemptLeaseProvider = { acquire, lookup: () => ({ status: 'present', acquisition: acq }), closeBeforeExecution(binding) { writeFileSync(join(binding.attemptDir, 'provider.json'), JSON.stringify({ binding, acquisition: acq, closed: true })); }, drainExternallyOwned: () => ({ status: 'closed', finalizeAfterProof() {} }), cleanupSettled() {} };
    const native = vi.fn(async (request: any) => {
      await capacity.beforeDispatch(request.executionCapacityGrant, 'spawn'); await capacity.beforeDispatch(request.executionCapacityGrant, 'init'); await capacity.beforeDispatch(request.executionCapacityGrant, 'input');
      const content = 'verified original result'; writeFileSync(join(request.outputDir, 'out.md'), content); writeFileSync(request.env.BOTMUX_GOAL_MANIFEST_PATH, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'fixture', files: [{ name: 'out', path: 'out.md', kind: 'markdown', bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'), mime: 'text/markdown' }] }));
      provider.closeBeforeExecution(acquired!, acq, 'setup_failed'); return { status: 'ok' as const, manifestPath: request.env.BOTMUX_GOAL_MANIFEST_PATH };
    });
    const running = runWorkflow(dag, { runNode: native, resolveBotSnapshot: () => snapshot, attemptLeaseProvider: provider, executionCapacity: capacity, validateManifest: async (path, dir) => ({ ok: true, manifest: await readAndValidateManifest(path, dir) }) }, { baseDir: join(dataDir, 'runs'), chatBinding: { larkAppId: SOURCE, chatId: 'oc_source' }, authorizedArtifacts: true, frozenBotSnapshots: new Map([['', snapshot]]) });
    await vi.waitFor(async () => expect((await receiverRows()).some((row: any) => row.phase === 'waiting_for_capacity')).toBe(true));
    expect(store.executionCapacityOwnedBotId()).toBe(SOURCE); expect(store.readExecutionCapacityState(SOURCE)).toBeUndefined(); expect(acquire).not.toHaveBeenCalled(); expect(native).not.toHaveBeenCalled();
    await message('release'); const outcome = await running;
    expect(outcome, JSON.stringify({ outcome, journal: readFileSync(join(dataDir, 'runs', dag.runId, 'journal.ndjson'), 'utf8'), stderr })).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' }); expect(acquire).toHaveBeenCalledOnce(); expect(native).toHaveBeenCalledOnce();
    await vi.waitFor(async () => expect((await receiverRows()).filter((row: any) => row.token)).toHaveLength(0), { timeout: 3000 });
    expect(store.executionCapacityOwnedBotId()).toBe(SOURCE);
  });
  it('receiver restart rejects an old boot authorization and reconciles the exact held subject without replay or second acquire', async () => {
    const { runDir } = authorize('process-restart'); await message('release');
    const { prepareExecutionCapacityRequest } = await import('../src/workflows/v3/execution-capacity-preparation.js');
    const prepared = prepareExecutionCapacityRequest({ receiverBot: RECEIVER, runId: 'process-restart', attemptId: 'work#001/attempts/001', attemptDir: join(runDir, 'work#001/attempts/001'), input: 'unknown original input', snapshot: { runDir, chatBinding: { larkAppId: SOURCE, chatId: 'oc_source' } } });
    const old = createRemoteExecutionCapacityPort({ daemon: descriptor, secret: SECRET }); const grant = await old.reserve(prepared); await old.createIntent(grant);
    const acq = { auditKind: 'attemptLease' as const, hostToken: { exact: 'restart-provider' } };
    const binding = { runId: prepared.subject.runId!, attemptId: prepared.subject.attemptId!, attemptDir: prepared.subject.attemptDir! };
    writeFileSync(join(binding.attemptDir, 'provider.json'), JSON.stringify({ binding, acquisition: acq, closed: false })); await old.bind(grant, acq); await old.beforeDispatch(grant, 'spawn'); await old.beforeDispatch(grant, 'input');
    descriptor = await message('restart'); await expect(old.beforeDispatch(grant, 'input')).rejects.toThrow(/authentication|confirmed/);
    expect((await receiverRows()).find((row: any) => row.subject.subjectId === grant.subjectId).token).toBe(grant.token);
    const journal = join(runDir, 'journal.ndjson'); appendEventDurable(journal, { type: 'runStarted', runId: binding.runId }); appendEventDurable(journal, { type: 'nodeDispatched', nodeId: 'work', instanceId: 'work#001', attemptId: binding.attemptId }); appendEventDurable(journal, { type: 'nodeBlocked', nodeId: 'work', instanceId: 'work#001', attemptId: binding.attemptId, errorClass: 'workerError', errorCode: 'EXECUTION_CAPACITY_OUTCOME_UNKNOWN', message: 'no replay' });
    const fresh = createRemoteExecutionCapacityPort({ daemon: descriptor, secret: SECRET }); const finalize = vi.fn(); const proof = createHash('sha256').update(readFileSync(journal)).digest('hex');
    expect(fresh.recoverClosed!(binding, proof, finalize)).toBe(false); await new Promise(resolve => setTimeout(resolve, 250)); expect(finalize).not.toHaveBeenCalled();
    writeFileSync(join(binding.attemptDir, 'provider.json'), JSON.stringify({ binding, acquisition: acq, closed: true }));
    await vi.waitFor(() => expect(finalize).toHaveBeenCalledOnce(), { timeout: 3500 });
    expect((await receiverRows()).find((row: any) => row.subject.subjectId === grant.subjectId).token).toBeUndefined(); expect(fresh.recoverClosed!(binding, proof, finalize)).toBe(true); expect(finalize).toHaveBeenCalledOnce();
  });
});
