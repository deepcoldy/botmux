import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let dataDir: string;
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
import { registerBot } from '../src/bot-registry.js';
import * as store from '../src/services/session-store.js';
import { admitExecutionCapacity, dequeueExecutionCapacity, releaseExecutionCapacityAfterTeardown } from '../src/services/execution-capacity.js';
import { resolveExecutionConcurrencyPolicy } from '../src/core/execution-capacity-policy.js';
import { runWorkflow } from '../src/workflows/v3/shared-node-runtime.js';
import { validateDag } from '../src/workflows/v3/dag.js';
const APP = 'subject_capacity';
const p = resolveExecutionConcurrencyPolicy({ enabled: true, totalPerBot: 1, defaultPerInitiator: 10 });
const request = (id: string) => ({ id, kind: 'v3_attempt', payload: { content: 'exact goal input', codexAppInput: { text: 'attachment', localImages: [{ path: '/fixture/input.png' }] } },
  turnId: id, state: 'prepared', admittedAt: Date.now(), snapshot: { botSnapshot: { larkAppId: APP, cliId: 'codex' }, inputRef: '/fixture/inputs.json' } });
function subject(id: string) { return { kind: 'v3_attempt', receiverBot: APP, subjectId: `v3:${id}`, runId: 'native-run', attemptId: `${id}/attempts/001`, attemptDir: join(dataDir, id) }; }
function admit(id: string) { const sub = subject(id); return admitExecutionCapacity({ botId: APP, sessionId: sub.subjectId, subject: sub, request: request(id), policy: p, bootId: 'native' } as any); }
beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'subject-capacity-')); registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: true, cliId: 'codex' }); store.init(APP); });
afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });
describe('approved execution-subject adapter on the ordinary native SQLite ledger', () => {
  it('persists a v3 attempt descriptor and exact snapshot without fabricating a Session row', () => {
    expect(admit('one').kind).toBe('dispatch');
    const state = store.readExecutionCapacityState(APP)!;
    expect(state.records['v3:one'].subject).toEqual(subject('one'));
    expect((state.records['v3:one'].inFlight[0] as any).snapshot.inputRef).toBe('/fixture/inputs.json');
    expect(store.getOwnedSession('v3:one')).toBeUndefined();
  });
  it('ordinary and v3 attempts compete for the very same total and FIFO, retaining queued input across reopen', () => {
    const row = store.createSession('oc_ordinary', 'om_ordinary', 'ordinary', 'group');
    const grant = admitExecutionCapacity({ botId: APP, sessionId: row.sessionId, policy: p, bootId: 'native',
      request: { id: 'ordinary', kind: 'input', payload: { content: 'ordinary' }, turnId: 'ordinary', state: 'prepared', admittedAt: Date.now() } });
    if (grant.kind !== 'dispatch') throw new Error('fixture');
    expect(admit('one').kind).toBe('waiting'); expect(admit('two').kind).toBe('waiting');
    store.init(APP);
    expect((store.readExecutionCapacityState(APP)!.records['v3:one'].pending[0] as any).snapshot.inputRef).toBe('/fixture/inputs.json');
    releaseExecutionCapacityAfterTeardown(APP, row.sessionId, undefined, grant.token);
    const selected = dequeueExecutionCapacity({ botId: APP, policy: p, bootId: 'native', now: Date.now(), allowed: () => true,
      allowedSubject: () => true, registered: () => true, canSendFollowup: () => false } as any);
    expect(selected?.sessionId).toBe('v3:one');
    expect(Object.values(store.readExecutionCapacityState(APP)!.records).filter(x => x.token)).toHaveLength(1);
  });
  it('refuses a foreign receiver descriptor before allocating any slot', () => {
    const sub = { ...subject('foreign'), receiverBot: 'another-bot' };
    expect(admitExecutionCapacity({ botId: APP, sessionId: sub.subjectId, subject: sub, request: request('foreign'), policy: p, bootId: 'native' } as any).kind).toBe('rejected');
  });
});
describe('host-neutral runtime admission before its external attempt lease', () => {
  it('does not acquire a lease or call the executor while capacity reserve is still waiting', async () => {
    const calls: string[] = [];
    let resolve!: (receipt: any) => void;
    const reserved = new Promise<any>(done => { resolve = done; });
    const capacity = { enabled: () => true, reserve: () => { calls.push('reserve'); return reserved; }, createIntent: () => { calls.push('create'); },
      bind: () => { calls.push('bind'); }, beforeDispatch: () => {}, mainTerminal: () => {}, outerClosed: () => {}, complete: () => {}, failUnexecuted: () => {} };
    const dag = validateDag({ runId: 'pre-acquire-capacity', nodes: [{ id: 'work', type: 'goal', goal: 'goal', depends: [], inputs: [] }] });
    const running = runWorkflow(dag, { executionCapacity: capacity, runNode: async () => { calls.push('run'); return { status: 'fail', manifestPath: '/not-executed' }; },
      validateManifest: async () => ({ ok: false, problems: ['fixture result'] }), resolveBotSnapshot: () => ({ larkAppId: APP, cliId: 'codex', workingDir: dataDir }),
      attemptLeaseProvider: { acquire: () => { calls.push('acquire'); return { auditKind: 'attemptLease' }; }, closeBeforeExecution: () => {}, drainExternallyOwned: () => ({ status: 'closed', finalizeAfterProof() {} }), cleanupSettled: () => {} },
    } as any, { baseDir: dataDir });
    await new Promise(done => setTimeout(done, 20));
    try { expect(calls).toEqual(['reserve']); }
    finally { resolve({ subjectId: 'planned-work', token: 'fixture-token', requestId: 'fixture-id', ownerEpoch: 'fixture-epoch' }); await running; }
    expect(calls.indexOf('bind')).toBeLessThan(calls.indexOf('run'));
  });
});
