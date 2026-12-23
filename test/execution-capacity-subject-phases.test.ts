import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => { const actual = await original<typeof import('../src/config.js')>(); return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } }; });
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { createBotmuxExecutionCapacityPort } from '../src/workflows/v3/botmux-execution-capacity.js';
import { prepareExecutionCapacityRequest } from '../src/workflows/v3/execution-capacity-preparation.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { AttemptLeaseProvider } from '../src/workflows/v3/runtime-host-contract.js';
const APP = 'capacity_phase_receiver';
function prepared(id: string) { return prepareExecutionCapacityRequest({ receiverBot: APP, runId: 'phase-run', attemptId: `${id}/attempts/001`, attemptDir: join(dataDir, id), input: `original-${id}`, snapshot: { exact: id, attachmentRef: '/fixture/attachment.png' } }); }
function externalProvider() {
  let lookup: 'absent' | 'unknown' | 'present' = 'unknown'; let closed = false;
  const finalized = vi.fn(); const acq = { auditKind: 'attemptLease' as const, hostToken: { providerOwnedId: 'external-lease' } };
  const provider: AttemptLeaseProvider = { acquire: () => acq, lookup: () => lookup === 'present' ? { status: 'present', acquisition: acq } : { status: lookup },
    closeBeforeExecution() {}, drainExternallyOwned: () => closed ? { status: 'closed', finalizeAfterProof: finalized } : { status: 'pending' }, cleanupSettled() {} };
  return { provider, acq, finalized, setLookup: (value: typeof lookup) => { lookup = value; }, setClosed: () => { closed = true; } };
}
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'capacity-phases-')); store.init(APP); registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex', executionConcurrency: { enabled: true, defaultPerInitiator: 10, totalPerBot: 1 } }); });
afterEach(() => { vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true }); });
const record = (id: string) => store.readExecutionCapacityState(APP)!.records[id];
describe('native SQLite subject phase/error controls with external lease ports', () => {
  it('requires unchanged lease binding before spawn; duplicate/generation callbacks cannot spawn again', async () => {
    const external = externalProvider(); const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const grant = await port.reserve(prepared('first'));
    expect(() => port.beforeDispatch(grant, 'spawn')).toThrow(/binding/);
    port.createIntent(grant); port.bind(grant, external.acq); port.beforeDispatch(grant, 'spawn');
    expect(() => port.beforeDispatch(grant, 'spawn')).toThrow(/twice/);
    expect(() => port.bind({ ...grant, ownerEpoch: 'stale-generation' }, external.acq)).toThrow(/changed/);
    expect(record(grant.subjectId).token).toBe(grant.token);
  });
  it('main terminal and provider pending keep the slot; exact closed plus durable terminal releases once and wakes one', async () => {
    vi.useFakeTimers(); const external = externalProvider(); const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const grant = await port.reserve(prepared('first')); port.createIntent(grant); port.bind(grant, external.acq); port.beforeDispatch(grant, 'spawn'); port.beforeDispatch(grant, 'input');
    port.mainTerminal(grant); const waiting = port.reserve(prepared('second'));
    const cleanup = vi.fn(); expect(port.complete(grant, 'durable-workflow-terminal', cleanup)).toBe(false);
    expect(record(grant.subjectId).token).toBe(grant.token); expect(cleanup).not.toHaveBeenCalled();
    external.setClosed(); await vi.advanceTimersByTimeAsync(1000);
    const next = await waiting; expect(next.token).not.toBe(grant.token); expect(cleanup).toHaveBeenCalledOnce(); expect(external.finalized).toHaveBeenCalledOnce();
    expect(Object.values(store.readExecutionCapacityState(APP)!.records).filter(x => x.token)).toHaveLength(1);
    port.complete(grant, 'durable-workflow-terminal', cleanup); expect(cleanup).toHaveBeenCalledOnce(); port.failUnexecuted(next, 'fixture-cleanup');
  });
  it.each(['unknown', 'absent', 'present'] as const)('planned-orphan exact lookup %s never treats uncertainty as absence or loses the original input', async lookup => {
    const external = externalProvider(); const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const input = prepared('orphan'); const grant = await port.reserve(input); external.setLookup(lookup);
    if (lookup === 'present') {
      const restored = await port.reserve(input); expect(restored.token).toBe(grant.token); expect(restored.restoredLease).toEqual(external.acq); expect(record(grant.subjectId).launchStage).toBe('bound');
    } else {
      await expect(port.reserve(input)).rejects.toThrow(lookup === 'absent' ? /cancelled/ : /reconciliation/);
      expect(record(grant.subjectId).token).toBe(lookup === 'absent' ? undefined : grant.token);
    }
    const row = record(grant.subjectId); expect([...row.pending, ...row.inFlight, ...row.history].map(x => x.payload.content)).toContain(input.input);
  });
  it('cancelled planned token rejects late bind and keeps original input explicitly not-started', async () => {
    const external = externalProvider(); const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const input = prepared('late'); const old = await port.reserve(input);
    external.setLookup('absent'); // exact no-start rollback now requires the provider's real absence result
    await port.failUnexecuted(old, 'cancelled-before-acquire');
    const newer = await port.reserve(input); expect(newer.token).not.toBe(old.token);
    expect(() => port.bind(old, external.acq)).toThrow(/changed/);
    expect(record(old.subjectId).token).toBe(newer.token); port.failUnexecuted(newer, 'fixture-cleanup');
  });
  it('real SQLite write-lock failure retains ordered stop/terminal retry responsibility and defers cleanup', async () => {
    vi.useFakeTimers(); const external = externalProvider(); external.setClosed(); const port = createBotmuxExecutionCapacityPort(APP, { leaseProvider: external.provider });
    const grant = await port.reserve(prepared('write-failure')); port.createIntent(grant); port.bind(grant, external.acq); port.beforeDispatch(grant, 'spawn');
    const blocker = openDatabaseSyncOrThrow(join(store.sessionStoreSqliteDir(APP), 'sessions.db')); blocker.exec('BEGIN IMMEDIATE');
    const cleanup = vi.fn();
    try { port.outerClosed(grant); expect(port.complete(grant, 'durable-terminal-after-close', cleanup)).toBe(false); expect(cleanup).not.toHaveBeenCalled(); }
    finally { blocker.exec('COMMIT'); blocker.close(); }
    expect(record(grant.subjectId).token).toBe(grant.token); await vi.advanceTimersByTimeAsync(1000);
    expect(record(grant.subjectId).token).toBeUndefined(); expect(cleanup).toHaveBeenCalledOnce();
  }, 15_000);
});
