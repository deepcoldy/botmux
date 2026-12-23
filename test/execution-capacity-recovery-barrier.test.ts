import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { ...actual.config.session, get dataDir() { return dataDir; } } } };
});

import { registerBot } from '../src/bot-registry.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import * as store from '../src/services/session-store.js';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../src/services/sqlite-compat.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { prepareExecutionCapacityRequest, readExecutionCapacityPreparation } from '../src/workflows/v3/execution-capacity-preparation.js';
import { validateDag } from '../src/workflows/v3/dag.js';
import { appendEventDurable } from '../src/workflows/v3/journal.js';
import { runWorkflow } from '../src/workflows/v3/shared-node-runtime.js';
import type { AttemptLeaseProvider, ExecutionCapacityPort } from '../src/workflows/v3/runtime-host-contract.js';

const APP = 'capacity_recovery_barrier';
const acquisition = { auditKind: 'attemptLease' as const, hostToken: { fixture: 'recovery-backend' } };
const provider: AttemptLeaseProvider = {
  acquire: () => acquisition,
  lookup: () => ({ status: 'absent' }),
  closeBeforeExecution() {},
  drainExternallyOwned: () => ({ status: 'closed', finalizeAfterProof() {} }),
  cleanupSettled() {},
};
let oldGlobalConfig: string | undefined;
let blocker: DatabaseSyncLike | undefined;

function prepared(runId = 'recovery-barrier', attemptId = 'work#001/attempts/001') {
  return prepareExecutionCapacityRequest({ receiverBot: APP, runId, attemptId,
    attemptDir: join(dataDir, runId, attemptId), input: 'original durable input',
    snapshot: { node: { id: 'work' }, original: true } });
}

beforeEach(() => {
  vi.useRealTimers();
  dataDir = mkdtempSync(join(tmpdir(), 'capacity-recovery-barrier-'));
  oldGlobalConfig = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = join(dataDir, 'global.json');
  writeFileSync(process.env.BOTMUX_GLOBAL_CONFIG_FILE, '{}');
  invalidateGlobalConfigCache();
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'claude-code',
    executionConcurrency: { enabled: true, totalPerBot: 2, defaultPerInitiator: 10 } });
  store.init(APP);
  blocker = undefined;
});

afterEach(async () => {
  if (blocker) {
    try { blocker.exec('ROLLBACK'); } catch { /* already committed */ }
    blocker.close();
    blocker = undefined;
  }
  vi.useRealTimers();
  if (oldGlobalConfig === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  else process.env.BOTMUX_GLOBAL_CONFIG_FILE = oldGlobalConfig;
  invalidateGlobalConfigCache();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('durable recovery barriers', () => {
  it('does not cancel or acknowledge a tokenless subject whose attempted input still needs reconciliation', async () => {
    const input = prepared('tokenless-reconciliation');
    const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
    const grant = await port.reserve(input);
    await port.createIntent(grant);
    await port.bind(grant, acquisition);
    await port.beforeDispatch(grant, 'spawn');
    await port.beforeDispatch(grant, 'input');
    store.mutateExecutionCapacity(APP, state => {
      const row = state.records[grant.subjectId];
      // Simulate a recovered legacy/partially-written receipt: the input was
      // attempted, so neither token absence nor cancellation proves no execution.
      row.token = undefined;
      row.phase = 'reconciliation_required';
      row.reason = 'recovered_submission_outcome_unknown';
    });
    const before = store.readExecutionCapacityState(APP)!.records[grant.subjectId];
    expect(before.inFlight).toMatchObject([{ id: grant.requestId, state: 'attempted' }]);

    expect(await port.recoverUnexecuted!(input)).toBe(false);
    expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId]).toEqual(before);
  });

  it('publishes cancellation without re-admitting work while exact rollback recovery remains unsettled', async () => {
    vi.useFakeTimers();
    const runId = 'recovery-return-barrier';
    const attemptId = 'work#001/attempts/001';
    const input = prepared(runId, attemptId);
    const journal = join(dataDir, runId, 'journal.ndjson');
    appendEventDurable(journal, { type: 'runStarted', runId });
    appendEventDurable(journal, { type: 'runCancelRequested', cancelRequestId: 'cancel-recovery-barrier', by: 'fixture-controller' });
    appendEventDurable(journal, { type: 'nodeCapacityAdmissionWithdrawn', nodeId: 'work', attemptId });
    let recovered = false;
    let finished = false;
    const recoverUnexecuted = vi.fn(() => recovered);
    const capacity: ExecutionCapacityPort = {
      enabled: () => true,
      reserve: async () => { throw new Error('cancelled preparation must not reserve again'); },
      createIntent() {}, bind() {}, beforeDispatch() {}, nativeAccepted() {}, mainTerminal() {}, outerClosed() {},
      complete: () => false,
      failUnexecuted: () => { throw new Error('fake receiver has no grant'); },
      recoverUnexecuted,
    };
    const dag = validateDag({ runId, nodes: [{ id: 'work', type: 'goal', goal: 'original work', depends: [], inputs: [] }] });
    const running = runWorkflow(dag, {
      executionCapacity: capacity,
      attemptLeaseProvider: provider,
      resolveBotSnapshot: () => ({ larkAppId: APP, cliId: 'claude-code', workingDir: dataDir }),
      runNode: async () => { throw new Error('cancelled preparation must not spawn'); },
      validateManifest: async () => ({ ok: false, problems: ['not reached'] }),
    }, { baseDir: dataDir });
    void running.then(() => { finished = true; }, () => { finished = true; });

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(recoverUnexecuted).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(running).resolves.toMatchObject({ reason: 'terminal', runStatus: 'cancelled' });
      expect(finished, 'cancellation must not be trapped by a retained recovery duty').toBe(true);
      expect(recovered).toBe(false);
      expect(readExecutionCapacityPreparation({ runId, attemptId, attemptDir: input.subject.attemptDir! })).toBeDefined();
    } finally {
      recovered = true;
      await vi.advanceTimersByTimeAsync(1000);
      await running;
    }
  });
});

describe('capacity observation retry timer lifecycle', () => {
  it('does not allocate a retry timer for each quiescent recovery adapter construction', () => {
    vi.useFakeTimers();
    const baseline = vi.getTimerCount();
    for (let index = 0; index < 4; index++) createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it('starts retry timing on a durable write failure and disposes it after the queued observation commits', async () => {
    vi.useFakeTimers();
    const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: provider });
    const input = prepared('retry-timer-lifecycle');
    const grant = await port.reserve(input);
    await port.createIntent(grant);
    await port.bind(grant, acquisition);
    await port.beforeDispatch(grant, 'spawn');
    await port.beforeDispatch(grant, 'input');
    blocker = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP), 'sessions.db'));
    blocker.exec('BEGIN IMMEDIATE');
    const baseline = vi.getTimerCount();
    try {
      port.nativeAccepted(grant);
      expect(vi.getTimerCount(), 'a failed durable observation needs a retry timer').toBeGreaterThan(baseline);
      expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId].launchStage).toBe('input_intent');
    } finally {
      blocker.exec('COMMIT');
      blocker.close();
      blocker = undefined;
    }

    await vi.runOnlyPendingTimersAsync();
    expect(store.readExecutionCapacityState(APP)!.records[grant.subjectId].launchStage).toBe('native_accepted');
    expect(vi.getTimerCount(), 'an empty retry queue must not retain its interval').toBe(baseline);
  });
});
