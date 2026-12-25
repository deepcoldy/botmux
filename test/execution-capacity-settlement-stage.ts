// Bounded process stages for durable settlement and prefix recovery.
// Real facade, SQLite, journal, pool and worker-fence provider throughout.
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { config } from '../src/config.js';
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { runWorkflow } from '../src/workflows/v3/runtime.js';
import { createEphemeralPool } from '../src/workflows/v3/ephemeral-pool.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { readJournal } from '../src/workflows/v3/journal.js';
import { probeV3AttemptWorkerFence } from '../src/workflows/v3/worker-fence.js';
import type { AttemptLeaseProvider } from '../src/workflows/v3/runtime-host-contract.js';
import { spawnTsScript } from './helpers/ts-runner.js';

type Spec = { stage: string; trace: string; output: string; verdict?: string; policy?: 'off' | 'zero'; prefix?: 'pending' | 'release' | 'finalize'; late?: boolean; corrupt?: 'token' | 'owner' | 'digest' | 'binding' };
const spec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) as Spec;
const APP = 'durable_settlement';
const register = (policy: 'off' | 'zero' | 'on' | undefined = spec.stage.startsWith('seed') ? undefined : spec.policy) => registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: policy !== 'off', totalPerBot: policy === 'zero' ? 0 : 1, defaultPerInitiator: 10 } });
register(); store.init(APP);
const baseDir = join(config.session.dataDir, 'runs'); fs.mkdirSync(baseDir, { recursive: true });
const snapshot = () => ({ larkAppId: APP, cliId: 'claude-code' as const, workingDir: config.session.dataDir });
const dag = validateDag({ runId: 'settlement-original', nodes: [{ id: 'work', type: 'goal', goal: 'exact original native input' }] });
const binding = { runId: dag.runId, attemptId: 'work#001/attempts/001', attemptDir: join(baseDir, dag.runId, 'work#001/attempts/001') };
const journal = join(baseDir, dag.runId, 'journal.ndjson');
const settlementPath = join(binding.attemptDir, 'execution-capacity-settlement.json');
const children: ChildProcess[] = [];
// Exit promises are registered at spawn time. The workflow promise can resolve
// one tick before the worker child's `exit` event is delivered; reading
// child.exitCode immediately then records null even though the child exits 0
// moments later (CI #6146 run 51625569713 bun 1/12, exitCode Expected 0
// Received null under load). Terminal saves must wait for the real close.
const childExitPromises = new Map<ChildProcess, Promise<void>>();
const trackChild = (child: ChildProcess): ChildProcess => {
  children.push(child);
  childExitPromises.set(child, new Promise(resolve => child.once('exit', () => resolve())));
  return child;
};
async function settleChildren(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  await Promise.all(children.map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const remaining = Math.max(1, deadline - Date.now());
    await Promise.race([
      childExitPromises.get(child)!,
      new Promise<void>(resolve => setTimeout(resolve, remaining)),
    ]);
  }));
}
const native = () => fs.existsSync(spec.trace) ? fs.readFileSync(spec.trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const intent = () => fs.existsSync(settlementPath) ? JSON.parse(fs.readFileSync(settlementPath, 'utf8')) : null;
const rows = () => Object.values(store.readExecutionCapacityState(APP)?.records ?? {});
const heldOriginal = () => rows().filter(row => row.subject?.runId === dag.runId && row.token).length;
const fence = () => { try { return probeV3AttemptWorkerFence(binding.attemptDir, binding); } catch (error) { return { status: 'unknown', reason: String(error) }; } };
const grantObservationPath = join(config.session.dataDir, 'settlement-original-grant-observed.json');
const originalGrant = () => fs.existsSync(grantObservationPath) ? JSON.parse(fs.readFileSync(grantObservationPath, 'utf8')) : null;
const facts = () => ({ originalGrant: originalGrant(), state: store.readExecutionCapacityState(APP), journal: readJournal(journal), fence: fence(), intent: intent(), native: native(), children: children.map(child => ({ pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode, connected: child.connected, spawnargs: child.spawnargs })) });
const save = (value: object) => fs.writeFileSync(spec.output, JSON.stringify({ stage: spec.stage, pid: process.pid, binding, settlementPath, ...value }, null, 2));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, ms = 6000) { const start = Date.now(); while (!check()) { if (Date.now() - start > ms) throw new Error('bounded SETTLEMENT observation timeout'); await sleep(20); } }
const provider = createBotmuxAttemptLeaseProvider();
const observedProvider: AttemptLeaseProvider = { ...provider, drainExternallyOwned(exact) {
  const result = provider.drainExternallyOwned(exact);
  if (result.status !== 'closed') return result;
  // A stable cross-runtime prefix: the pending artifact has already completed
  // its file+parent fsync, while SQL release and provider finalization have not.
  if (spec.stage === 'seed-prefix' && spec.prefix === 'pending' && intent()?.status === 'pending') {
    save({ prefix: 'pending', ...facts() }); process.exit(0);
  }
  return { status: 'closed', finalizeAfterProof() {
    if (spec.stage === 'seed-prefix' && spec.prefix === 'release') { save({ prefix: 'release', ...facts() }); process.exit(0); }
    result.finalizeAfterProof();
    if (spec.stage === 'seed-prefix' && spec.prefix === 'finalize') { save({ prefix: 'finalize', ...facts() }); process.exit(0); }
  } };
} };
function pool(hold = false) {
  return createEphemeralPool({ quiesceMs: 1, manifestPollMs: 10, manifestSettleMs: 1, resolveLarkAppSecret: () => 'private', factory: { spawn(options) {
    const child = trackChild(spawnTsScript(join(process.cwd(), 'test/execution-capacity-settlement-worker.ts'), [], { cwd: process.cwd(), env: { ...options.env, PROBE_NATIVE_TRACE_PATH: spec.trace, SETTLEMENT_VERDICT: spec.verdict ?? 'success', ...(hold ? { PROBE_CRASH_ON_ATTEMPT: 'work#001' } : {}) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })); child.stdout?.on('data', () => {}); child.stderr?.on('data', data => process.stderr.write(data));
    return { send: (message: unknown) => {
      if ((message as { type?: string }).type === 'init' && !fs.existsSync(grantObservationPath)) {
        const row = rows().find(record => record.subject?.runId === dag.runId && record.token);
        if (!row?.token || !row.ownerEpoch || !row.inFlight[0]) throw new Error('native init lacks the original quota grant');
        fs.writeFileSync(grantObservationPath, JSON.stringify({ receiverBot: APP, subjectId: row.sessionId,
          requestId: row.inFlight[0].id, token: row.token, ownerEpoch: row.ownerEpoch }), { mode: 0o600 });
      }
      return child.send(message as never);
    }, on: (event: string, callback: (...args: any[]) => void) => child.on(event, callback), kill: (signal?: NodeJS.Signals) => child.kill(signal), get pid() { return child.pid; }, stdout: child.stdout, stderr: child.stderr } as any;
  } } });
}
const validate = async (path: string, dir: string) => ({ ok: true, manifest: await readAndValidateManifest(path, dir) });
const sqlFault = () => { const db = new DatabaseSync(join(store.sessionStoreSqliteDir(APP), 'sessions.db')); db.exec("CREATE TRIGGER settlement_release_fault BEFORE UPDATE ON execution_capacity_records BEGIN SELECT RAISE(ABORT,'settlement-release-fault'); END"); return db; };
const dropFault = (db?: DatabaseSync) => { db?.exec('DROP TRIGGER settlement_release_fault'); db?.close(); };
const safety = setTimeout(() => { for (const child of children) if (child.connected) child.send({ type: 'close' }); setTimeout(() => { save({ safetyExpired: true, ...facts() }); process.exit(1); }, 300); }, 15000);

if (spec.stage.startsWith('seed')) {
  let blocker: DatabaseSync | undefined;
  const capacity = spec.stage === 'seed-prefix' ? createBotmuxExecutionCapacityPort(APP, { leaseProvider: observedProvider }) : undefined;
  const cancel = new AbortController(); const nativePool = pool(spec.verdict === 'cancelled');
  const running = runWorkflow(dag, { runNode: nativePool.runNode, resolveBotSnapshot: snapshot, attemptLeaseProvider: spec.stage === 'seed-prefix' ? observedProvider : provider, ...(capacity ? { executionCapacity: capacity } : {}), validateManifest: async (path, dir) => {
    const result = await validate(path, dir);
    if (spec.stage === 'seed-sql') blocker = sqlFault();
    if (spec.stage === 'seed-write-fault') fs.chmodSync(dirname(dir), 0o500);
    return result;
  } }, { baseDir, cancelSignal: cancel.signal });
  if (spec.verdict === 'cancelled') {
    await until(() => native().some(event => event.type === 'native_input'));
    blocker = sqlFault(); cancel.abort('private native cancellation');
  }
  const outcome = await running;
  await settleChildren();
  const faulted = facts();
  if (spec.stage === 'seed-write-fault') fs.chmodSync(binding.attemptDir, 0o700);
  dropFault(blocker); clearTimeout(safety); save({ outcome, faulted, ...facts() }); process.exit(0);
}
if (spec.stage === 'recover-unknown') {
  const fencePath = join(binding.attemptDir, '.worker-fence.json');
  const original = fs.readFileSync(fencePath);
  fs.writeFileSync(fencePath, '{invalid worker fence');
  let settled = false, originalCalls = 0;
  void runWorkflow(dag, { runNode: async () => { originalCalls++; throw new Error('forbidden replay'); }, resolveBotSnapshot: snapshot, validateManifest: validate }, { baseDir }).then(() => { settled = true; });
  await sleep(350); await settleChildren(); const observed = facts(); fs.writeFileSync(fencePath, original);
  clearTimeout(safety); save({ settled, originalCalls, held: heldOriginal(), observed }); process.exit(0);
}
if (spec.stage === 'recover-corrupt') {
  const original = fs.readFileSync(settlementPath), altered = JSON.parse(original.toString('utf8'));
  if (spec.corrupt === 'token') altered.grant.token = 'foreign-token';
  if (spec.corrupt === 'owner') altered.grant.ownerEpoch = 'foreign-owner';
  if (spec.corrupt === 'digest') altered.terminalProof = '0'.repeat(64);
  if (spec.corrupt === 'binding') altered.binding.runId = 'foreign-run';
  const oldToken = rows().find(row => row.subject?.runId === dag.runId)?.token;
  fs.writeFileSync(settlementPath, JSON.stringify(altered)); let originalCalls = 0, error = '';
  try { await runWorkflow(dag, { runNode: async () => { originalCalls++; throw new Error('forbidden original replay'); }, resolveBotSnapshot: snapshot, validateManifest: validate }, { baseDir }); }
  catch (caught) { error = String(caught); }
  await settleChildren();
  const observed = facts(), held = heldOriginal(), tokenAfter = rows().find(row => row.subject?.runId === dag.runId)?.token;
  fs.writeFileSync(settlementPath, original); clearTimeout(safety); save({ corrupt: spec.corrupt, oldToken, tokenAfter, held, originalCalls, error, observed }); process.exit(0);
}
if (spec.stage === 'recover' || spec.stage === 'recover-fault') {
  const before = facts(); let blocker: DatabaseSync | undefined;
  const next = validateDag({ runId: 'settlement-successor', nodes: [{ id: 'work', type: 'goal', goal: 'queued independent successor' }] });
  const abort = new AbortController(); let nextRun: ReturnType<typeof runWorkflow> | undefined, secondRun: ReturnType<typeof runWorkflow> | undefined;
  let queuedBefore: ReturnType<typeof facts> | undefined;
  if (spec.late) {
    const nativePool = pool(true);
    nextRun = runWorkflow(next, { runNode: nativePool.runNode, resolveBotSnapshot: snapshot, validateManifest: validate }, { baseDir, cancelSignal: abort.signal });
    await until(() => rows().some(row => row.subject?.runId === next.runId && row.phase === 'waiting_for_capacity'));
    const second = validateDag({ runId: 'settlement-successor-two', nodes: [{ id: 'next', type: 'goal', goal: 'second FIFO waiter' }] }), secondPool = pool();
    secondRun = runWorkflow(second, { runNode: secondPool.runNode, resolveBotSnapshot: snapshot, validateManifest: validate }, { baseDir });
    await until(() => rows().filter(row => row.phase === 'waiting_for_capacity').length === 2);
    queuedBefore = facts();
  }
  if (spec.stage === 'recover-fault') blocker = sqlFault();
  let originalCalls = 0;
  const outcome = await runWorkflow(dag, { runNode: async () => { originalCalls++; throw new Error('forbidden original replay'); }, resolveBotSnapshot: snapshot, validateManifest: validate }, { baseDir });
  if (spec.stage === 'recover-fault') { await settleChildren(); const faulted = facts(); dropFault(blocker); clearTimeout(safety); save({ before, outcome, originalCalls, held: heldOriginal(), faulted, ...facts() }); process.exit(0); }
  if (spec.policy === 'off' && heldOriginal()) {
    await sleep(350); await settleChildren(); clearTimeout(safety); save({ before, outcome, originalCalls, held: heldOriginal(), ...facts() }); process.exit(0);
  }
  await until(() => heldOriginal() === 0 && intent()?.status === 'finalized');
  // Zero remains a deny-new-work policy; off remains legacy. Neither excuses a
  // previous exact settlement obligation. Re-enable only for the waiter control.
  register('on');
  let late: object | undefined;
  if (spec.late) {
    await until(() => native().filter(event => event.type === 'native_input').length === 2);
    const successor = rows().find(row => row.subject?.runId === next.runId)!;
    const previous = Object.values(before.state!.records).find(row => row.subject?.runId === dag.runId)!;
    const oldGrant = { receiverBot: APP, subjectId: previous.sessionId, requestId: previous.history[0]?.id ?? previous.inFlight[0]?.id, token: before.intent?.grant.token ?? previous.token!, ownerEpoch: previous.ownerEpoch! };
    const capacity = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
    const proof = createHash('sha256').update(fs.readFileSync(journal)).digest('hex');
    let finalized = 0;
    capacity.complete(oldGrant, proof, () => finalized++); capacity.complete(oldGrant, proof, () => finalized++);
    capacity.recoverClosed!(binding, proof, () => finalized++);
    await sleep(1100);
    late = { queuedBefore, successorToken: successor.token, tokenAfterLate: rows().find(row => row.subject?.runId === next.runId)?.token, heldAfterLate: rows().filter(row => row.token).length, waitingAfterLate: rows().filter(row => row.phase === 'waiting_for_capacity').length, originalHistory: rows().find(row => row.subject?.runId === dag.runId)?.history.length, finalized };
    abort.abort('private successor cleanup'); await nextRun; await secondRun;
  } else {
    const next = validateDag({ runId: 'settlement-successor', nodes: [{ id: 'next', type: 'goal', goal: 'one independent waiter' }] });
    const nativePool = pool(); await runWorkflow(next, { runNode: nativePool.runNode, resolveBotSnapshot: snapshot, validateManifest: validate }, { baseDir });
  }
  await settleChildren();
  clearTimeout(safety); save({ before, outcome, originalCalls, held: heldOriginal(), late, ...facts() }); process.exit(0);
}
throw new Error('unknown SETTLEMENT process stage');
