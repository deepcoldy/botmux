import './helpers/require-fenced-data-dir.js';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { runWorkflow } from '../src/workflows/v3/shared-node-runtime.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { appendEvent, readJournal } from '../src/workflows/v3/journal.js';
import type { AttemptLeaseBinding, AttemptLeaseProvider } from '../src/workflows/v3/runtime-host-contract.js';
import type { BotSnapshot, Manifest, RunNodeRequest } from '../src/workflows/v3/contract.js';
const APP = 'capacity_runtime_closure';
const snapshot = (): BotSnapshot => ({ larkAppId: APP, cliId: 'claude-code', workingDir: dataDir });
const dag = (id: string) => validateDag({ runId: id, nodes: [{ id: 'work', type: 'goal', goal: 'exact original work' }] });
const options = () => ({ baseDir: dataDir, globalConcurrency: 4, perBotConcurrency: 4, perCliConcurrency: 4 });
function externalLease(options: { throws?: boolean; lookup?: 'present' | 'absent' | 'unknown' | 'error' } = {}) {
  let closed = false;
  const finalized = vi.fn();
  const acquisition = { auditKind: 'attemptLease' as const, hostToken: { exactExecutor: 'fixture-provider' } };
  const file = (binding: AttemptLeaseBinding) => join(binding.attemptDir, 'external-provider-lease.json');
  const acquire = vi.fn((binding: AttemptLeaseBinding) => {
    mkdirSync(binding.attemptDir, { recursive: true });
    if (options.lookup !== 'absent') writeFileSync(file(binding), JSON.stringify({ binding, acquisition }));
    if (options.throws) throw new Error('external acquire response lost after durable lease');
    return acquisition;
  });
  const provider: AttemptLeaseProvider = {
    acquire,
    lookup(binding) {
      if (options.lookup === 'error') throw new Error('external exact lookup failed');
      if (options.lookup === 'unknown') return { status: 'unknown' };
      if (!existsSync(file(binding))) return { status: 'absent' };
      const stored = JSON.parse(readFileSync(file(binding), 'utf8'));
      if (JSON.stringify(stored.binding) !== JSON.stringify(binding)) return { status: 'unknown' };
      return { status: 'present', acquisition: stored.acquisition };
    },
    closeBeforeExecution() { closed = true; },
    drainExternallyOwned: () => closed ? { status: 'closed', finalizeAfterProof: finalized } : { status: 'pending' },
    cleanupSettled() {},
  };
  return { provider, acquire, acquisition, finalized, close: () => { closed = true; } };
}
const rows = () => Object.values(store.readExecutionCapacityState(APP)?.records ?? {});
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'capacity-runtime-closure-'));
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code', executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 10 } });
  store.init(APP);
});
afterEach(() => { vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });
describe('capacity shared production runtime recovery on native SQLite', () => {
  it('post-acquire pre-bind response loss restores the exact lease and drains before one release without a second acquire', async () => {
    const external = externalLease({ throws: true, lookup: 'present' });
    const capacity = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const execute = vi.fn(async () => { throw new Error('must not send native input after lost acquire'); });
    const outcome = await runWorkflow(dag('acquire-written'), { runNode: execute, resolveBotSnapshot: snapshot, attemptLeaseProvider: external.provider, executionCapacity: capacity, validateManifest: async () => ({ ok: false }) }, options());
    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'failed' });
    expect(external.acquire).toHaveBeenCalledOnce(); expect(execute).not.toHaveBeenCalled();
    const row = rows()[0]; expect(row.token).toBeDefined(); expect(row.leaseIdentity).toBeDefined();
    const history = readJournal(join(dataDir, 'acquire-written', 'journal.ndjson'));
    expect(history.some(event => event.type === 'nodeFailed')).toBe(true);
    external.close();
    await vi.waitFor(() => expect(rows()[0].token).toBeUndefined(), { timeout: 2500 });
    expect(rows()[0].terminalProof).toBeTruthy(); expect(external.acquire).toHaveBeenCalledOnce();
    expect(external.finalized).toHaveBeenCalledOnce();
    expect(rows()[0].history[0].payload.content).toContain('exact original work');
  });
  it('post-acquire lookup proven absent rolls back only the prepared input, retaining an explicit not-started disposition', async () => {
    const external = externalLease({ throws: true, lookup: 'absent' });
    const capacity = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const execute = vi.fn(async () => { throw new Error('must not execute'); });
    await runWorkflow(dag('acquire-absent'), { runNode: execute, resolveBotSnapshot: snapshot, attemptLeaseProvider: external.provider, executionCapacity: capacity, validateManifest: async () => ({ ok: false }) }, options());
    expect(execute).not.toHaveBeenCalled(); expect(external.acquire).toHaveBeenCalledOnce();
    expect(rows()[0].token).toBeUndefined(); expect(rows()[0].history[0].outcome).toBe('not_started');
  });
  it.each(['unknown', 'error'] as const)('post-acquire lookup %s retains observable quota and original input rather than assuming no executor', async lookup => {
    const external = externalLease({ throws: true, lookup });
    const capacity = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const execute = vi.fn(async () => { throw new Error('must not execute'); });
    await runWorkflow(dag(`acquire-${lookup}`), { runNode: execute, resolveBotSnapshot: snapshot, attemptLeaseProvider: external.provider, executionCapacity: capacity, validateManifest: async () => ({ ok: false }) }, options());
    expect(execute).not.toHaveBeenCalled(); expect(external.acquire).toHaveBeenCalledOnce();
    expect(rows()[0].token).toBeDefined(); expect(rows()[0].inFlight[0].payload.content).toContain('exact original work');
    expect(rows()[0].history).toEqual([]);
  });
  it('a real durable journal write error after acquired lease cannot roll back an unproven executor', async () => {
    const workflow = dag('acquire-journal-error'); const journal = join(dataDir, workflow.runId, 'journal.ndjson');
    const external = externalLease({ throws: true, lookup: 'present' }); const originalAcquire = external.provider.acquire;
    external.provider.acquire = binding => { try { return originalAcquire(binding); } finally { chmodSync(journal, 0o400); } };
    // External teardown is deliberately pending; no production guard is mocked.
    external.provider.closeBeforeExecution = () => {};
    const capacity = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider }); const execute = vi.fn(async () => { throw new Error('no native replay'); });
    const running = runWorkflow(workflow, { runNode: execute, resolveBotSnapshot: snapshot, attemptLeaseProvider: external.provider, executionCapacity: capacity, validateManifest: async () => ({ ok: false }) }, options());
    const terminal = running.catch(error => ({ error: String(error) }));
    try {
      await vi.waitFor(() => expect(external.acquire).toHaveBeenCalledOnce()); await new Promise(resolve => setTimeout(resolve, 150));
      expect(rows()[0].token, 'EACCES after acquisition is not exact proof of no executor').toBeDefined(); expect(rows()[0].history).toEqual([]);
      expect(execute).not.toHaveBeenCalled();
    } finally { chmodSync(journal, 0o600); external.close(); await terminal; }
  });
  it('ambiguous delivered-before-ACK recovery never recreates the original attempt even after exact provider close', async () => {
    const external = externalLease(); const capacity = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const workflow = dag('ambiguous-recovery'); const attemptId = 'work#001/attempts/001'; const attemptDir = join(dataDir, workflow.runId, attemptId);
    const prepared = prepareExecutionCapacityRequest({ receiverBot: APP, runId: workflow.runId, attemptId, attemptDir, input: 'original possibly-delivered input', snapshot: { attachment: '/fixture/original.png' } });
    const grant = await capacity.reserve(prepared); capacity.createIntent(grant); capacity.bind(grant, external.provider.acquire({ runId: workflow.runId, attemptId, attemptDir })); capacity.beforeDispatch(grant, 'spawn'); capacity.beforeDispatch(grant, 'input');
    const path = join(dataDir, workflow.runId, 'journal.ndjson'); appendEvent(path, { type: 'runStarted', runId: workflow.runId }); appendEvent(path, { type: 'nodeDispatched', nodeId: 'work', instanceId: 'work#001', attemptId });
    external.close(); const execute = vi.fn(async (req: RunNodeRequest) => {
      const manifestPath = req.env.BOTMUX_GOAL_MANIFEST_PATH!; writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'fixture complete', files: [{ name: 'out', path: 'out.md', kind: 'markdown', bytes: 1, sha256: 'a'.repeat(64), mime: 'text/markdown' }] } satisfies Manifest));
      return { status: 'ok' as const, manifestPath };
    });
    const outcome = await runWorkflow(workflow, { runNode: execute, resolveBotSnapshot: snapshot, attemptLeaseProvider: external.provider, executionCapacity: capacity, validateManifest: async path => ({ ok: true, manifest: JSON.parse(readFileSync(path, 'utf8')) }) }, options());
    expect(outcome).toMatchObject({ reason: 'terminal', runStatus: 'blocked' }); expect(execute).not.toHaveBeenCalled(); expect(external.acquire).toHaveBeenCalledOnce();
    expect(readJournal(path).filter(event => event.type === 'nodeDispatched').map(event => event.attemptId)).toEqual([attemptId]);
    expect(readJournal(path)).toContainEqual(expect.objectContaining({ type: 'nodeBlocked', errorCode: 'EXECUTION_CAPACITY_OUTCOME_UNKNOWN', attemptId }));
    expect(rows()[0].history[0].payload.content).toBe(prepared.input);
    expect(rows()[0].history[0].snapshot).toEqual(prepared.snapshot);
  });
});
