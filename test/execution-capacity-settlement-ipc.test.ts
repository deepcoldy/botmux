import './helpers/require-fenced-data-dir.js';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, it, expect, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { createExecutionCapacityIpcHandler, createRemoteExecutionCapacityPort } from '../src/workflows/v3/execution-capacity-ipc.js';
import { createBotmuxAttemptLeaseProvider } from '../src/workflows/v3/botmux-attempt-lease.js';
import { generateWorkflowDaemonBootInstanceId } from '../src/workflows/v3/daemon-ipc-auth.js';
import { createEphemeralPool } from '../src/workflows/v3/ephemeral-pool.js';
import { runWorkflow } from '../src/workflows/v3/runtime.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { readAndValidateManifest } from '../src/workflows/v3/manifest.js';
import { makeManualCliRunEnvelope, artifactRef, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { serializeFrozenBotSnapshots } from '../src/workflows/v3/bot-resolve.js';
import { spawnTsScript } from './helpers/ts-runner.js';
const APP = 'settlement_receiver_finalize', SECRET = 'private-settlement-loopback-only-secret';

describe('receiver exact release/finalize acknowledgement', () => {
  it('fresh authenticated receiver recovery cannot ACK an SQL-released receipt before durable finalization', async () => {
    dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'settlement-receiver-finalize-')));
    registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 10 } }); store.init(APP);
    const dag = validateDag({ runId: 'settlement-receiver-old', nodes: [{ id: 'work', type: 'goal', goal: 'one native original input' }] });
    const baseDir = join(dataDir, 'runs'), runDir = join(baseDir, dag.runId), trace = join(dataDir, 'native.ndjson'); mkdirSync(runDir, { recursive: true });
    const snapshots = new Map([['', { larkAppId: APP, cliId: 'claude-code' as const, workingDir: dataDir }]]);
    writeFileSync(join(runDir, 'dag.json'), JSON.stringify(dag)); writeFileSync(join(runDir, 'bots.snapshot.json'), JSON.stringify(serializeFrozenBotSnapshots(snapshots)));
    publishRunEnvelopeOnce(runDir, makeManualCliRunEnvelope({ runId: dag.runId, createdAt: new Date().toISOString(), authorizedAt: new Date().toISOString(), chatBinding: { larkAppId: APP, chatId: 'private-settlement-chat' }, artifacts: { dag: artifactRef(runDir, 'dag.json'), botSnapshots: artifactRef(runDir, 'bots.snapshot.json') } }));
    const provider = createBotmuxAttemptLeaseProvider(), capacity = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
    // External finalization acknowledgement fails after the real SQL release.
    // Any old timer retry continues to fail; it cannot hide a receiver ACK bug.
    const failingCapacity = { ...capacity, complete: (grant: Parameters<typeof capacity.complete>[0], proof: string) => capacity.complete(grant, proof, () => { throw new Error('private finalize acknowledgement lost'); }) };
    const children: any[] = [];
    const pool = createEphemeralPool({ executionCapacity: failingCapacity, resolveLarkAppSecret: () => 'private', quiesceMs: 1, manifestPollMs: 10, manifestSettleMs: 1, factory: { spawn(options) {
      const child = spawnTsScript(join(process.cwd(), 'test/execution-capacity-settlement-worker.ts'), [], { cwd: process.cwd(), env: { ...options.env, PROBE_NATIVE_TRACE_PATH: trace }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }); children.push(child); child.stdout?.on('data', () => {}); child.stderr?.on('data', () => {});
      return { send: (message: unknown) => child.send(message as never), on: (event: string, callback: (...args: any[]) => void) => child.on(event, callback), kill: (signal?: NodeJS.Signals) => child.kill(signal), get pid() { return child.pid; }, stdout: child.stdout, stderr: child.stderr } as any;
    } } });
    const outcome = await runWorkflow(dag, { executionCapacity: failingCapacity, attemptLeaseProvider: provider, runNode: pool.runNode, resolveBotSnapshot: () => snapshots.get('')!, validateManifest: async (path, dir) => ({ ok: true, manifest: await readAndValidateManifest(path, dir) }) }, { baseDir, authorizedArtifacts: true, frozenBotSnapshots: snapshots });
    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'succeeded' });
    const binding = { runId: dag.runId, attemptId: 'work#001/attempts/001', attemptDir: join(runDir, 'work#001/attempts/001') };
    const path = join(binding.attemptDir, 'execution-capacity-settlement.json');
    const before = JSON.parse(readFileSync(path, 'utf8')); expect(before.status).toBe('pending');
    const row = store.readExecutionCapacityState(APP)!.records[before.grant.subjectId]; expect(row.token).toBeUndefined(); expect(row.terminalProof).toBe(before.terminalProof);
    for (const child of children) { expect(child.exitCode).toBe(0); expect(child.signalCode).toBeNull(); }
    const bootInstanceId = generateWorkflowDaemonBootInstanceId();
    const handler = createExecutionCapacityIpcHandler({ receiverBot: APP, bootInstanceId, baseDir, secret: () => SECRET, leaseProvider: createBotmuxAttemptLeaseProvider() });
    const server = createServer((req, res) => { void handler(req, res); });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const daemon = { larkAppId: APP, ipcPort: (server.address() as { port: number }).port, bootInstanceId, executionCapacityIpcProtocol: 'v1' };
      const fresh = createRemoteExecutionCapacityPort({ daemon, secret: SECRET }); let finalized = 0;
      const proof = createHash('sha256').update(readFileSync(join(runDir, 'journal.ndjson'))).digest('hex');
      fresh.recoverClosed!(binding, proof, () => finalized++);
      await vi.waitFor(() => expect(finalized).toBe(1), { timeout: 5000 });
      const after = JSON.parse(readFileSync(path, 'utf8'));
      const evidence = { dataDir, before, after, finalized, row: store.readExecutionCapacityState(APP)!.records[before.grant.subjectId], children: children.map(child => ({ pid: child.pid, exitCode: child.exitCode, signalCode: child.signalCode })), native: readFileSync(trace, 'utf8') };
      writeFileSync(join(process.env.CAPACITY_SETTLEMENT_EVIDENCE ?? dataDir, 'receiver-finalization.json'), JSON.stringify(evidence, null, 2));
      expect(after.status, 'authenticated ACK must acknowledge durable release AND finalization, not only missing token').toBe('finalized');
      expect(after.grant).toEqual(before.grant); expect(evidence.row.history).toHaveLength(1);
      expect(evidence.native.trim().split('\n').map(line => JSON.parse(line)).filter(event => event.type === 'native_input')).toHaveLength(1);
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  }, 12000);
});
